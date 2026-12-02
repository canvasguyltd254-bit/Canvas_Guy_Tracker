-- Run after temporary_workers_overtime_topup.sql. Do not infer a historical
-- rate from the current setting or from the date an attendance row was marked.
BEGIN;

CREATE TABLE IF NOT EXISTS public.temporary_worker_overtime_rate_history (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  work_date date UNIQUE,
  rate_kes numeric(10,2) NOT NULL CHECK (rate_kes >= 0 AND rate_kes < 'Infinity'::numeric),
  evidence_ref text,
  recorded_by uuid,
  CHECK (
    (work_date IS NULL AND evidence_ref IS NULL)
    OR (work_date IS NOT NULL AND rate_kes > 0 AND recorded_by IS NOT NULL
        AND evidence_ref IS NOT NULL AND length(btrim(evidence_ref)) BETWEEN 1 AND 500)
  )
);
CREATE INDEX IF NOT EXISTS idx_tw_overtime_rate_timeline
  ON public.temporary_worker_overtime_rate_history(recorded_at DESC, id DESC) WHERE work_date IS NULL;
ALTER TABLE public.temporary_worker_overtime_rate_history ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.temporary_worker_overtime_rate_history FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.tw_overtime_rate_history_immutable() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'Overtime rate records are immutable';
END $$;
DROP TRIGGER IF EXISTS trg_tw_overtime_rate_history_immutable ON public.temporary_worker_overtime_rate_history;
CREATE TRIGGER trg_tw_overtime_rate_history_immutable BEFORE UPDATE OR DELETE
  ON public.temporary_worker_overtime_rate_history FOR EACH ROW EXECUTE FUNCTION public.tw_overtime_rate_history_immutable();

-- A fresh observation starts coverage at install time, not at the previous
-- settings updated_at (which can reflect an unrelated setting).
LOCK TABLE public.temporary_worker_settings IN SHARE ROW EXCLUSIVE MODE;
INSERT INTO public.temporary_worker_overtime_rate_history (rate_kes)
SELECT s.overtime_rate_kes FROM public.temporary_worker_settings s
WHERE s.id = true AND NOT EXISTS (
  SELECT 1 FROM public.temporary_worker_overtime_rate_history WHERE work_date IS NULL
);

CREATE OR REPLACE FUNCTION public.tw_capture_overtime_rate() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    INSERT INTO temporary_worker_overtime_rate_history(rate_kes) VALUES (0);
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' OR NEW.overtime_rate_kes IS DISTINCT FROM OLD.overtime_rate_kes THEN
    INSERT INTO temporary_worker_overtime_rate_history(rate_kes, recorded_by)
    VALUES (NEW.overtime_rate_kes, NEW.updated_by);
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_tw_capture_overtime_rate ON public.temporary_worker_settings;
CREATE TRIGGER trg_tw_capture_overtime_rate AFTER INSERT OR UPDATE OF overtime_rate_kes OR DELETE
  ON public.temporary_worker_settings FOR EACH ROW EXECUTE FUNCTION public.tw_capture_overtime_rate();

-- Track only completed Nairobi dates. If settings changed within a date there
-- is no single provable work-date rate, so that date fails closed.
CREATE OR REPLACE FUNCTION public.tw_overtime_rate_for_date(p_date date)
RETURNS TABLE (rate_id bigint, rate_kes numeric)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  WITH day AS (
    SELECT p_date::timestamp AT TIME ZONE 'Africa/Nairobi' AS starts,
           (p_date + 1)::timestamp AT TIME ZONE 'Africa/Nairobi' AS ends
    WHERE p_date < (now() AT TIME ZONE 'Africa/Nairobi')::date
  ), at_start AS (
    SELECT h.id, h.rate_kes FROM temporary_worker_overtime_rate_history h, day d
    WHERE h.work_date IS NULL AND h.recorded_at <= d.starts
    ORDER BY h.recorded_at DESC, h.id DESC LIMIT 1
  )
  SELECT h.id, h.rate_kes FROM temporary_worker_overtime_rate_history h, day
  WHERE h.work_date = p_date AND NOT EXISTS (SELECT 1 FROM at_start)
  UNION ALL
  SELECT h.id, h.rate_kes FROM at_start h, day d
  WHERE h.rate_kes > 0 AND NOT EXISTS (
    SELECT 1 FROM temporary_worker_overtime_rate_history change
    WHERE change.work_date IS NULL AND change.recorded_at > d.starts AND change.recorded_at < d.ends
      AND change.rate_kes IS DISTINCT FROM h.rate_kes
  )
$$;

-- Database-operator only. A payroll administrator must independently verify
-- the rate against a dated record. This is NOT exposed to the Tracker API,
-- and it cannot override the tracked timeline.
CREATE OR REPLACE FUNCTION public.record_temporary_overtime_rate_evidence(
  p_work_date date, p_rate_kes numeric, p_evidence_ref text, p_verified_by uuid
) RETURNS bigint LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE v_id bigint; v_start timestamptz; v_end timestamptz;
BEGIN
  IF p_work_date IS NULL OR p_work_date >= (now() AT TIME ZONE 'Africa/Nairobi')::date THEN
    RAISE EXCEPTION 'Overtime evidence needs a completed Nairobi work date';
  END IF;
  IF p_rate_kes IS NULL OR p_rate_kes <= 0 OR p_rate_kes >= 100000000 OR p_rate_kes <> round(p_rate_kes, 2)
      OR NULLIF(btrim(p_evidence_ref), '') IS NULL OR length(btrim(p_evidence_ref)) > 500 OR p_verified_by IS NULL THEN
    RAISE EXCEPTION 'A verified fixed overtime rate, evidence reference and verifier are required';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM auth.users WHERE id = p_verified_by) THEN
    RAISE EXCEPTION 'Use the actual verifier''s Tracker user ID';
  END IF;
  v_start := p_work_date::timestamp AT TIME ZONE 'Africa/Nairobi';
  v_end := (p_work_date + 1)::timestamp AT TIME ZONE 'Africa/Nairobi';
  IF EXISTS (SELECT 1 FROM temporary_worker_overtime_rate_history
      WHERE work_date IS NULL AND (recorded_at <= v_start OR (recorded_at < v_end AND rate_kes <> p_rate_kes))) THEN
    RAISE EXCEPTION 'Historical evidence cannot overwrite or contradict the tracked rate for a work date';
  END IF;
  INSERT INTO temporary_worker_overtime_rate_history(work_date, rate_kes, evidence_ref, recorded_by)
  VALUES (p_work_date, p_rate_kes, btrim(p_evidence_ref), p_verified_by) RETURNING id INTO v_id;
  RETURN v_id;
END $$;

-- The line's overtime_amount IS the rate snapshot, as it pays exactly one
-- fixed overtime allowance. Keep a durable link to the source of the amount.
ALTER TABLE public.temporary_worker_settlement_lines ADD COLUMN IF NOT EXISTS
  overtime_rate_id bigint REFERENCES public.temporary_worker_overtime_rate_history(id);

CREATE OR REPLACE FUNCTION public.tw_check_topup_rate() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_date date; v_id bigint; v_rate numeric;
BEGIN
  IF NEW.line_type <> 'overtime_topup' THEN
    IF NEW.overtime_rate_id IS NOT NULL THEN RAISE EXCEPTION 'Rate evidence belongs on an overtime top-up only'; END IF;
    RETURN NEW;
  END IF;
  SELECT work_date INTO v_date FROM temporary_worker_attendance WHERE id = NEW.attendance_id;
  SELECT rate_id, rate_kes INTO v_id, v_rate FROM tw_overtime_rate_for_date(v_date);
  IF v_id IS NULL OR NEW.work_date IS DISTINCT FROM v_date OR NEW.overtime_rate_id IS DISTINCT FROM v_id
      OR NEW.overtime_amount IS DISTINCT FROM v_rate THEN
    RAISE EXCEPTION 'HISTORICAL_OVERTIME_RATE_UNVERIFIED: The overtime amount must use the verified rate for the attendance date.';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_tw_topup_rate ON public.temporary_worker_settlement_lines;
CREATE TRIGGER trg_tw_topup_rate BEFORE INSERT ON public.temporary_worker_settlement_lines
  FOR EACH ROW EXECUTE FUNCTION public.tw_check_topup_rate();

-- Do not rewrite any older paid or draft rows. Unverified legacy lines may be
-- voided, but cannot advance to approved or paid without being rebuilt.
CREATE OR REPLACE FUNCTION public.tw_block_unverified_topup_payment() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status AND NEW.status IN ('approved','paid') AND EXISTS (
    SELECT 1 FROM temporary_worker_settlement_lines
    WHERE settlement_id = OLD.id AND active AND line_type = 'overtime_topup' AND overtime_rate_id IS NULL
  ) THEN
    RAISE EXCEPTION 'HISTORICAL_OVERTIME_RATE_UNVERIFIED: This settlement contains unverified overtime. Void it and rebuild it after checking the work-date rates.';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_tw_unverified_topup_payment ON public.temporary_worker_settlements;
CREATE TRIGGER trg_tw_unverified_topup_payment BEFORE UPDATE OF status ON public.temporary_worker_settlements
  FOR EACH ROW EXECUTE FUNCTION public.tw_block_unverified_topup_payment();

REVOKE ALL ON FUNCTION public.tw_overtime_rate_history_immutable(), public.tw_capture_overtime_rate(), public.tw_overtime_rate_for_date(date),
  public.record_temporary_overtime_rate_evidence(date,numeric,text,uuid), public.tw_check_topup_rate(),
  public.tw_block_unverified_topup_payment() FROM PUBLIC, anon, authenticated, service_role;

-- Eligible dates include a nullable verified rate, never the current setting.
CREATE OR REPLACE FUNCTION public.missed_overtime_options(p_settlement uuid, p_role text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE s record; v_mode text; v_days jsonb;
BEGIN
  IF NOT tw_is_run_role(p_role) THEN RAISE EXCEPTION 'Not allowed'; END IF;
  SELECT * INTO s FROM temporary_worker_settlements WHERE id = p_settlement;
  IF NOT FOUND THEN RAISE EXCEPTION 'Settlement not found'; END IF;
  v_mode := CASE WHEN s.kind = 'overtime_topup' THEN 'none' WHEN s.status = 'draft' THEN 'fold' WHEN s.status = 'paid' THEN 'topup'
                 WHEN s.status = 'approved' THEN 'blocked' ELSE 'none' END;
  IF v_mode IN ('fold','topup') THEN
    SELECT COALESCE(jsonb_agg(jsonb_build_object('attendance_id', d.attendance_id, 'work_date', d.work_date,
          'rate_kes', r.rate_kes) ORDER BY d.work_date, d.attendance_id), '[]'::jsonb)
      INTO v_days FROM tw_missed_overtime_days(p_settlement) d
      LEFT JOIN LATERAL tw_overtime_rate_for_date(d.work_date) r ON true;
  END IF;
  RETURN jsonb_build_object('mode', v_mode, 'days', COALESCE(v_days, '[]'::jsonb));
END $$;

-- ── Add missed overtime ─────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.add_missed_overtime(p_settlement uuid, p_attendance_ids uuid[], p_reason text, p_actor uuid, p_role text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  s record; v_ids uuid[]; v_n integer; v_ok integer; v_add numeric; v_lines jsonb;
  v_new uuid; v_min date; v_max date; v_unverified date;
BEGIN
  IF NOT tw_is_run_role(p_role) OR p_role <> 'admin' THEN RAISE EXCEPTION 'Only an admin can add missed overtime'; END IF;
  IF tw_blank(p_reason) THEN RAISE EXCEPTION 'A reason is required to add missed overtime'; END IF;
  SELECT array_agg(DISTINCT x) INTO v_ids FROM unnest(p_attendance_ids) x;
  v_n := COALESCE(array_length(v_ids, 1), 0);
  IF v_n = 0 THEN RAISE EXCEPTION 'Choose at least one day'; END IF;
  IF v_n > 31 THEN RAISE EXCEPTION 'At most 31 days at a time'; END IF;

  SELECT engagement_id INTO v_new FROM temporary_worker_settlements WHERE id = p_settlement;
  IF NOT FOUND THEN RAISE EXCEPTION 'Settlement not found'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('tw_engagement:' || v_new::text));
  SELECT * INTO s FROM temporary_worker_settlements WHERE id = p_settlement FOR UPDATE;

  IF s.kind = 'overtime_topup' THEN RAISE EXCEPTION 'This is already an overtime top-up'; END IF;
  IF s.status = 'voided' THEN RAISE EXCEPTION 'A voided settlement cannot receive overtime'; END IF;
  IF s.status = 'approved' THEN
    RAISE EXCEPTION 'This settlement is approved. Overtime cannot be added under an approval or a payout sheet. If it is on a payout sheet, confirm no cash was handed over and cancel the sheet; then void this settlement, prepare it again and add the overtime to the new draft.';
  END IF;
  SELECT count(*), min(d.work_date), max(d.work_date), min(d.work_date) FILTER (WHERE r.rate_id IS NULL), sum(r.rate_kes),
         jsonb_agg(jsonb_build_object('id', d.attendance_id, 'work_date', d.work_date,
                                      'rate_id', r.rate_id, 'rate_kes', r.rate_kes))
    INTO v_ok, v_min, v_max, v_unverified, v_add, v_lines
    FROM tw_missed_overtime_days(p_settlement) d
    LEFT JOIN LATERAL tw_overtime_rate_for_date(d.work_date) r ON true
    WHERE d.attendance_id = ANY (v_ids);
  IF v_ok <> v_n THEN RAISE EXCEPTION 'Every chosen day must be a Full day in this settlement that has no overtime yet'; END IF;
  IF v_unverified IS NOT NULL THEN
    RAISE EXCEPTION 'HISTORICAL_OVERTIME_RATE_UNVERIFIED: No verified overtime rate for %. Check the historical payroll rate before retrying.', v_unverified;
  END IF;

  IF s.status = 'draft' THEN
    PERFORM set_config('tw.topup_fold', s.id::text, true);
    INSERT INTO temporary_worker_settlement_lines
      (settlement_id, attendance_id, work_date, attendance_units, base_amount, overtime_amount, sunday_amount, line_amount, line_type, added_by, topup_reason, overtime_rate_id)
    SELECT s.id, a.id, a.work_date, 1, 0, a.rate_kes, 0, a.rate_kes, 'overtime_topup', p_actor, btrim(p_reason), a.rate_id
      FROM jsonb_to_recordset(v_lines) AS a(id uuid, work_date date, rate_id bigint, rate_kes numeric);
    UPDATE temporary_worker_settlements
       SET overtime_amount = overtime_amount + v_add, gross_amount = gross_amount + v_add, net_amount = net_amount + v_add
     WHERE id = s.id;
    PERFORM set_config('tw.topup_fold', '', true);
    PERFORM tw_log('temp_settlement', s.id, 'overtime_added',
      'Missed overtime added to draft ' || s.settlement_num || ': ' || v_n || ' day(s) at verified work-date rates = ' || v_add || '. Reason: ' || btrim(p_reason), p_actor);
    RETURN jsonb_build_object('mode', 'fold', 'settlement_id', s.id, 'added', v_add, 'days', v_n, 'gross', s.gross_amount + v_add);
  END IF;

  -- Paid: original untouched; separate overtime-only draft linked to it.
  INSERT INTO temporary_worker_settlements
    (engagement_id, employee_id, period_start, period_end, cutoff_date, units_included, base_amount, overtime_amount, sunday_amount,
     gross_amount, net_amount, kind, reason, prepared_by, topup_of)
  VALUES (s.engagement_id, s.employee_id, v_min, v_max, s.cutoff_date, v_n, 0, v_add, 0, v_add, v_add, 'overtime_topup', btrim(p_reason), p_actor, s.id)
  RETURNING id INTO v_new;
  INSERT INTO temporary_worker_settlement_lines
    (settlement_id, attendance_id, work_date, attendance_units, base_amount, overtime_amount, sunday_amount, line_amount, line_type, added_by, topup_reason, overtime_rate_id)
  SELECT v_new, a.id, a.work_date, 1, 0, a.rate_kes, 0, a.rate_kes, 'overtime_topup', p_actor, btrim(p_reason), a.rate_id
    FROM jsonb_to_recordset(v_lines) AS a(id uuid, work_date date, rate_id bigint, rate_kes numeric);
  PERFORM tw_log('temp_settlement', v_new, 'created',
    'Overtime top-up of ' || s.settlement_num || ': ' || v_n || ' day(s) at verified work-date rates = ' || v_add || '. Reason: ' || btrim(p_reason), p_actor);
  RETURN jsonb_build_object('mode', 'topup', 'settlement_id', v_new, 'topup_of', s.id, 'added', v_add, 'days', v_n, 'gross', v_add);
END $$;

-- The new app calls a new entry point so an old database cannot accept an
-- unverified request. Older callers on a migrated database also get the guard.
CREATE OR REPLACE FUNCTION public.add_verified_missed_overtime(
  p_settlement uuid, p_attendance_ids uuid[], p_reason text, p_actor uuid, p_role text
) RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path = public, pg_temp AS $$
  SELECT public.add_missed_overtime(p_settlement, p_attendance_ids, p_reason, p_actor, p_role)
$$;
REVOKE ALL ON FUNCTION public.add_verified_missed_overtime(uuid,uuid[],text,uuid,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.add_verified_missed_overtime(uuid,uuid[],text,uuid,text) TO service_role;

COMMIT;
NOTIFY pgrst, 'reload schema';
