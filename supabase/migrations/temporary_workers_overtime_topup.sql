-- Temporary workers: MISSED-OVERTIME TOP-UP. Runs after temporary_workers_overtime.sql.
--
-- Problem: a Full day was settled without its overtime flag, and attendance is immutable once it is in a settlement.
-- Fix WITHOUT reopening the engagement and WITHOUT making the base days payable again:
--   * settlement is a DRAFT     -> an admin adds overtime lines to that draft (reason required); the corrected total goes
--                                  through normal approval (approver can never be the admin who added the overtime).
--   * settlement is APPROVED    -> refused. Nothing is changed under an approval or a payout sheet. The admin resolves the sheet
--                                  (cancel it only if no cash was handed over), voids the settlement, prepares it again and adds
--                                  the overtime to the new draft.
--   * settlement is PAID        -> the original is never touched. A separate overtime-only settlement (kind 'overtime_topup',
--                                  topup_of = original) is created as a draft and follows the normal approve -> sheet -> match path.
-- The amount is always the fixed overtime rate (no hours, no typed amounts). The database prevents one day's overtime being
-- paid twice (unique active top-up line per day; days that already carried an overtime flag are not eligible).

BEGIN;

-- ── Lines: a line is a base-day line or an overtime top-up line ─────────────
ALTER TABLE public.temporary_worker_settlement_lines ADD COLUMN IF NOT EXISTS line_type    text NOT NULL DEFAULT 'base';
ALTER TABLE public.temporary_worker_settlement_lines ADD COLUMN IF NOT EXISTS added_by     uuid;
ALTER TABLE public.temporary_worker_settlement_lines ADD COLUMN IF NOT EXISTS topup_reason text;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'twl_line_type') THEN
    ALTER TABLE public.temporary_worker_settlement_lines ADD CONSTRAINT twl_line_type CHECK (line_type IN ('base','overtime_topup'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'twl_topup_shape') THEN
    ALTER TABLE public.temporary_worker_settlement_lines ADD CONSTRAINT twl_topup_shape CHECK (
      (line_type = 'base' AND added_by IS NULL AND topup_reason IS NULL)
      OR (line_type = 'overtime_topup' AND added_by IS NOT NULL AND attendance_id IS NOT NULL
          AND NULLIF(btrim(COALESCE(topup_reason, '')), '') IS NOT NULL
          AND base_amount = 0 AND sunday_amount = 0 AND overtime_amount > 0 AND line_amount = overtime_amount));
  END IF;
END $$;

-- A day is settled once as base work, and its overtime can be topped up once.
DROP INDEX IF EXISTS public.uq_twl_attendance_active;
CREATE UNIQUE INDEX IF NOT EXISTS uq_twl_attendance_base_active  ON public.temporary_worker_settlement_lines (attendance_id) WHERE active AND line_type = 'base';
CREATE UNIQUE INDEX IF NOT EXISTS uq_twl_attendance_topup_active ON public.temporary_worker_settlement_lines (attendance_id) WHERE active AND line_type = 'overtime_topup';

-- ── Settlements: new kind + link to the settlement being topped up ──────────
ALTER TABLE public.temporary_worker_settlements ADD COLUMN IF NOT EXISTS topup_of uuid REFERENCES public.temporary_worker_settlements(id);
DO $$
DECLARE c record;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint
            WHERE conrelid = 'public.temporary_worker_settlements'::regclass AND contype = 'c'
              AND pg_get_constraintdef(oid) ILIKE '%threshold%' AND pg_get_constraintdef(oid) ILIKE '%close_out%'
  LOOP EXECUTE format('ALTER TABLE public.temporary_worker_settlements DROP CONSTRAINT %I', c.conname); END LOOP;
END $$;
ALTER TABLE public.temporary_worker_settlements DROP CONSTRAINT IF EXISTS tws_kind;
ALTER TABLE public.temporary_worker_settlements ADD CONSTRAINT tws_kind CHECK (kind IN ('threshold','close_out','early','overtime_topup'));
ALTER TABLE public.temporary_worker_settlements DROP CONSTRAINT IF EXISTS tws_topup_link;
ALTER TABLE public.temporary_worker_settlements ADD CONSTRAINT tws_topup_link CHECK (
  (kind = 'overtime_topup') = (topup_of IS NOT NULL)
  AND (kind <> 'overtime_topup' OR (NULLIF(btrim(COALESCE(reason, '')), '') IS NOT NULL AND base_amount = 0 AND sunday_amount = 0 AND overtime_amount > 0)));
CREATE INDEX IF NOT EXISTS idx_tws_topup_of ON public.temporary_worker_settlements (topup_of);

-- ── Guards ──────────────────────────────────────────────────────────────────
-- Settlement figures stay immutable EXCEPT through add_missed_overtime on a draft, which sets a transaction-local flag naming the
-- settlement. Even then only overtime/gross/net may move, and they must equal the sum of the settlement's active lines.
CREATE OR REPLACE FUNCTION public.tw_settlements_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_sum numeric; v_sheet_status text; v_fold boolean := false; v_lines_ot numeric; v_lines_all numeric;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Settlements cannot be deleted'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' THEN RAISE EXCEPTION 'A settlement must start as a draft'; END IF;
    IF NEW.deductions_total <> 0 THEN RAISE EXCEPTION 'A new settlement has no deductions'; END IF;
    RETURN NEW;
  END IF;

  IF OLD.status IN ('paid','voided') THEN
    RAISE EXCEPTION 'A % settlement is final and cannot be changed', OLD.status;
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
       (OLD.status = 'draft'    AND NEW.status IN ('approved','voided'))
    OR (OLD.status = 'approved' AND NEW.status IN ('paid','voided'))) THEN
    RAISE EXCEPTION 'Illegal settlement status change % -> %', OLD.status, NEW.status;
  END IF;

  v_fold := OLD.status = 'draft' AND NEW.status = 'draft'
            AND COALESCE(current_setting('tw.topup_fold', true), '') = OLD.id::text;
  IF v_fold THEN
    SELECT COALESCE(sum(overtime_amount), 0), COALESCE(sum(line_amount), 0) INTO v_lines_ot, v_lines_all
      FROM temporary_worker_settlement_lines WHERE settlement_id = NEW.id AND active;
    IF NEW.overtime_amount <> v_lines_ot OR NEW.gross_amount <> v_lines_all OR NEW.gross_amount <> NEW.base_amount + NEW.overtime_amount + NEW.sunday_amount THEN
      RAISE EXCEPTION 'Settlement figures must equal the sum of their lines';
    END IF;
  END IF;

  IF NEW.settlement_num IS DISTINCT FROM OLD.settlement_num OR NEW.engagement_id IS DISTINCT FROM OLD.engagement_id
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id OR NEW.period_start IS DISTINCT FROM OLD.period_start
     OR NEW.period_end IS DISTINCT FROM OLD.period_end OR NEW.cutoff_date IS DISTINCT FROM OLD.cutoff_date
     OR NEW.units_included IS DISTINCT FROM OLD.units_included OR NEW.base_amount IS DISTINCT FROM OLD.base_amount
     OR (NOT v_fold AND (NEW.overtime_amount IS DISTINCT FROM OLD.overtime_amount OR NEW.gross_amount IS DISTINCT FROM OLD.gross_amount))
     OR NEW.sunday_amount IS DISTINCT FROM OLD.sunday_amount OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.topup_of IS DISTINCT FROM OLD.topup_of
     OR NEW.reason IS DISTINCT FROM OLD.reason OR NEW.prepared_by IS DISTINCT FROM OLD.prepared_by
     OR NEW.prepared_at IS DISTINCT FROM OLD.prepared_at THEN
    RAISE EXCEPTION 'Settlement figures and identity cannot be edited';
  END IF;
  IF OLD.status <> 'draft' AND (NEW.deductions_total IS DISTINCT FROM OLD.deductions_total OR NEW.net_amount IS DISTINCT FROM OLD.net_amount) THEN
    RAISE EXCEPTION 'Deductions and net pay are fixed once a settlement is approved';
  END IF;

  SELECT COALESCE(sum(amount), 0) INTO v_sum FROM temporary_worker_settlement_deductions WHERE settlement_id = NEW.id AND active;
  IF NEW.deductions_total <> v_sum THEN
    RAISE EXCEPTION 'deductions_total (%) must equal the sum of active deductions (%)', NEW.deductions_total, v_sum;
  END IF;

  IF NEW.payout_sheet_id IS DISTINCT FROM OLD.payout_sheet_id AND NEW.payout_sheet_id IS NOT NULL THEN
    SELECT status INTO v_sheet_status FROM temporary_worker_payout_sheets WHERE id = NEW.payout_sheet_id;
    IF v_sheet_status IS DISTINCT FROM 'open' THEN RAISE EXCEPTION 'Settlements can only be added to an open payout sheet'; END IF;
    IF OLD.status <> 'approved' THEN RAISE EXCEPTION 'Only approved settlements can be put on a payout sheet'; END IF;
  END IF;
  IF NEW.status = 'paid' THEN
    SELECT status INTO v_sheet_status FROM temporary_worker_payout_sheets WHERE id = NEW.payout_sheet_id;
    IF v_sheet_status IS DISTINCT FROM 'exported' THEN RAISE EXCEPTION 'Payment needs an exported payout sheet'; END IF;
  END IF;
  RETURN NEW;
END $$;

-- Lines: unchanged rules, plus the checks every overtime top-up line must pass at insert time (so the database, not only the RPC,
-- refuses a top-up for a day that is not a settled Full day, already carried overtime, or has no live base line).
CREATE OR REPLACE FUNCTION public.tw_lines_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_status text; a record;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT status INTO v_status FROM temporary_worker_settlements WHERE id = NEW.settlement_id;
    IF v_status IS DISTINCT FROM 'draft' THEN RAISE EXCEPTION 'Lines can only be added while the settlement is a draft'; END IF;
    IF NEW.line_type = 'overtime_topup' THEN
      SELECT * INTO a FROM temporary_worker_attendance WHERE id = NEW.attendance_id;
      IF NOT FOUND OR NOT a.active OR a.units <> 1 THEN RAISE EXCEPTION 'Overtime can only be added to an active Full day'; END IF;
      IF a.overtime_amount > 0 THEN RAISE EXCEPTION 'That day already carried overtime — it cannot be paid twice'; END IF;
      IF NOT EXISTS (SELECT 1 FROM temporary_worker_settlement_lines l JOIN temporary_worker_settlements s ON s.id = l.settlement_id
                      WHERE l.attendance_id = NEW.attendance_id AND l.line_type = 'base' AND l.active AND s.status <> 'voided') THEN
        RAISE EXCEPTION 'Overtime can only be topped up on a day that is already in a settlement';
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  SELECT status INTO v_status FROM temporary_worker_settlements WHERE id = OLD.settlement_id;
  IF v_status = 'paid' THEN RAISE EXCEPTION 'Paid work is final: lines of a paid settlement cannot change'; END IF;
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Settlement lines are never deleted'; END IF;
  IF (to_jsonb(NEW) - 'active') IS DISTINCT FROM (to_jsonb(OLD) - 'active') THEN RAISE EXCEPTION 'Settlement lines are immutable'; END IF;
  IF NEW.active IS DISTINCT FROM OLD.active AND NOT (OLD.active AND NOT NEW.active AND v_status = 'voided') THEN
    RAISE EXCEPTION 'A line can only be released when its settlement is voided';
  END IF;
  RETURN NEW;
END $$;

-- ── Eligibility: which settled Full days of a settlement can still receive overtime ─────────────
CREATE OR REPLACE FUNCTION public.tw_missed_overtime_days(p_settlement uuid)
RETURNS TABLE (attendance_id uuid, work_date date) LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT a.id, a.work_date
    FROM temporary_worker_settlement_lines l
    JOIN temporary_worker_attendance a ON a.id = l.attendance_id
   WHERE l.settlement_id = p_settlement AND l.active AND l.line_type = 'base'
     AND a.active AND a.units = 1 AND a.overtime_amount = 0
     AND NOT EXISTS (SELECT 1 FROM temporary_worker_settlement_lines t WHERE t.attendance_id = a.id AND t.line_type = 'overtime_topup' AND t.active)
   ORDER BY a.work_date, a.id
$$;

-- Read model for the UI: the rate, the eligible days, and what the settlement's status allows.
CREATE OR REPLACE FUNCTION public.missed_overtime_options(p_settlement uuid, p_role text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE s record; st record; v_mode text; v_days jsonb;
BEGIN
  IF NOT tw_is_run_role(p_role) THEN RAISE EXCEPTION 'Not allowed'; END IF;
  SELECT * INTO s FROM temporary_worker_settlements WHERE id = p_settlement;
  IF NOT FOUND THEN RAISE EXCEPTION 'Settlement not found'; END IF;
  SELECT * INTO st FROM temporary_worker_settings WHERE id = true;
  v_mode := CASE WHEN s.kind = 'overtime_topup' THEN 'none' WHEN s.status = 'draft' THEN 'fold' WHEN s.status = 'paid' THEN 'topup'
                 WHEN s.status = 'approved' THEN 'blocked' ELSE 'none' END;
  SELECT COALESCE(jsonb_agg(jsonb_build_object('attendance_id', d.attendance_id, 'work_date', d.work_date) ORDER BY d.work_date), '[]'::jsonb)
    INTO v_days FROM tw_missed_overtime_days(p_settlement) d;
  RETURN jsonb_build_object('mode', v_mode, 'rate', COALESCE(st.overtime_rate_kes, 0),
                            'days', CASE WHEN v_mode IN ('fold','topup') THEN v_days ELSE '[]'::jsonb END);
END $$;

-- ── Add missed overtime ─────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.add_missed_overtime(p_settlement uuid, p_attendance_ids uuid[], p_reason text, p_actor uuid, p_role text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  s record; st record; v_ids uuid[]; v_n integer; v_ok integer; v_rate numeric; v_add numeric;
  v_new uuid; v_min date; v_max date;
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
  SELECT * INTO st FROM temporary_worker_settings WHERE id = true;

  IF s.kind = 'overtime_topup' THEN RAISE EXCEPTION 'This is already an overtime top-up'; END IF;
  IF s.status = 'voided' THEN RAISE EXCEPTION 'A voided settlement cannot receive overtime'; END IF;
  IF s.status = 'approved' THEN
    RAISE EXCEPTION 'This settlement is approved. Overtime cannot be added under an approval or a payout sheet. If it is on a payout sheet, confirm no cash was handed over and cancel the sheet; then void this settlement, prepare it again and add the overtime to the new draft.';
  END IF;
  v_rate := COALESCE(st.overtime_rate_kes, 0);
  IF v_rate <= 0 THEN RAISE EXCEPTION 'The overtime rate is not set'; END IF;

  SELECT count(*) INTO v_ok FROM tw_missed_overtime_days(p_settlement) d WHERE d.attendance_id = ANY (v_ids);
  IF v_ok <> v_n THEN RAISE EXCEPTION 'Every chosen day must be a Full day in this settlement that has no overtime yet'; END IF;
  v_add := v_n * v_rate;
  SELECT min(a.work_date), max(a.work_date) INTO v_min, v_max FROM temporary_worker_attendance a WHERE a.id = ANY (v_ids);

  IF s.status = 'draft' THEN
    PERFORM set_config('tw.topup_fold', s.id::text, true);
    INSERT INTO temporary_worker_settlement_lines
      (settlement_id, attendance_id, work_date, attendance_units, base_amount, overtime_amount, sunday_amount, line_amount, line_type, added_by, topup_reason)
    SELECT s.id, a.id, a.work_date, a.units, 0, v_rate, 0, v_rate, 'overtime_topup', p_actor, btrim(p_reason)
      FROM temporary_worker_attendance a WHERE a.id = ANY (v_ids);
    UPDATE temporary_worker_settlements
       SET overtime_amount = overtime_amount + v_add, gross_amount = gross_amount + v_add, net_amount = net_amount + v_add
     WHERE id = s.id;
    PERFORM set_config('tw.topup_fold', '', true);
    PERFORM tw_log('temp_settlement', s.id, 'overtime_added',
      'Missed overtime added to draft ' || s.settlement_num || ': ' || v_n || ' day(s) x ' || v_rate || ' = ' || v_add || '. Reason: ' || btrim(p_reason), p_actor);
    RETURN jsonb_build_object('mode', 'fold', 'settlement_id', s.id, 'added', v_add, 'days', v_n, 'gross', s.gross_amount + v_add);
  END IF;

  -- Paid: original untouched; separate overtime-only draft linked to it.
  INSERT INTO temporary_worker_settlements
    (engagement_id, employee_id, period_start, period_end, cutoff_date, units_included, base_amount, overtime_amount, sunday_amount,
     gross_amount, net_amount, kind, reason, prepared_by, topup_of)
  VALUES (s.engagement_id, s.employee_id, v_min, v_max, s.cutoff_date, v_n, 0, v_add, 0, v_add, v_add, 'overtime_topup', btrim(p_reason), p_actor, s.id)
  RETURNING id INTO v_new;
  INSERT INTO temporary_worker_settlement_lines
    (settlement_id, attendance_id, work_date, attendance_units, base_amount, overtime_amount, sunday_amount, line_amount, line_type, added_by, topup_reason)
  SELECT v_new, a.id, a.work_date, a.units, 0, v_rate, 0, v_rate, 'overtime_topup', p_actor, btrim(p_reason)
    FROM temporary_worker_attendance a WHERE a.id = ANY (v_ids);
  PERFORM tw_log('temp_settlement', v_new, 'created',
    'Overtime top-up of ' || s.settlement_num || ': ' || v_n || ' day(s) x ' || v_rate || ' = ' || v_add || '. Reason: ' || btrim(p_reason), p_actor);
  RETURN jsonb_build_object('mode', 'topup', 'settlement_id', v_new, 'topup_of', s.id, 'added', v_add, 'days', v_n, 'gross', v_add);
END $$;

-- ── Approval: the person who added overtime can never approve it (no admin override), nor approve a top-up they prepared ─────────
CREATE OR REPLACE FUNCTION public.approve_temporary_settlement(p_id uuid, p_actor uuid, p_role text, p_override_reason text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  s record; st record; d record;
  v_conflict boolean; v_override boolean := false; v_rolling numeric; v_needs_admin boolean; v_added_by_me boolean;
BEGIN
  IF NOT tw_is_run_role(p_role) THEN RAISE EXCEPTION 'Not allowed'; END IF;
  SELECT * INTO s FROM temporary_worker_settlements WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Settlement not found'; END IF;
  IF s.status <> 'draft' THEN RAISE EXCEPTION 'Only a draft settlement can be approved (this one is %)', s.status; END IF;
  SELECT * INTO st FROM temporary_worker_settings WHERE id = true;

  IF EXISTS (SELECT 1 FROM temporary_worker_settlement_lines l JOIN temporary_worker_attendance a ON a.id = l.attendance_id
              WHERE l.settlement_id = p_id AND l.active AND NOT a.active) THEN
    RAISE EXCEPTION 'An included day was voided — void this settlement and prepare it again';
  END IF;

  -- Overtime added after the fact is a hard rule: whoever added it (or prepared the top-up) cannot approve it, admin or not.
  v_added_by_me := (s.kind = 'overtime_topup' AND s.prepared_by = p_actor)
    OR EXISTS (SELECT 1 FROM temporary_worker_settlement_lines l WHERE l.settlement_id = p_id AND l.active AND l.added_by = p_actor);
  IF v_added_by_me THEN RAISE EXCEPTION 'You added this overtime — someone else must approve it'; END IF;

  v_conflict := s.prepared_by = p_actor OR EXISTS (
    SELECT 1 FROM temporary_worker_settlement_lines l JOIN temporary_worker_attendance a ON a.id = l.attendance_id
     WHERE l.settlement_id = p_id AND l.active AND a.marked_by IS NOT DISTINCT FROM p_actor);
  IF v_conflict THEN
    IF p_role <> 'admin' THEN RAISE EXCEPTION 'You cannot approve a settlement you prepared or whose days you marked'; END IF;
    IF tw_blank(p_override_reason) THEN RAISE EXCEPTION 'An admin approving their own work must give an override reason'; END IF;
    v_override := true;
  END IF;

  v_rolling := COALESCE((SELECT sum(gross_amount) FROM temporary_worker_settlements
                          WHERE employee_id = s.employee_id AND id <> s.id AND status IN ('approved','paid')
                            AND approved_at >= now() - make_interval(days => COALESCE(st.rolling_window_days, 7))), 0);
  v_needs_admin := tw_over_limit(s.gross_amount) OR tw_over_limit(s.gross_amount + v_rolling);
  IF v_needs_admin AND p_role <> 'admin' THEN
    RAISE EXCEPTION 'This settlement (or this worker''s recent settlements together) is above the approval limit, or the limit is not set — an admin must approve it';
  END IF;

  FOR d IN SELECT * FROM temporary_worker_settlement_deductions WHERE settlement_id = p_id AND active LOOP
    IF d.approved_by IS NULL THEN RAISE EXCEPTION 'Every deduction must be approved before the settlement'; END IF;
    IF tw_deduction_needs_admin(d.id) AND d.approved_by_role <> 'admin' THEN
      RAISE EXCEPTION 'A deduction above the limits still needs admin approval';
    END IF;
  END LOOP;

  UPDATE temporary_worker_settlements SET status = 'approved', approved_by = p_actor, approved_at = now(), approved_by_role = p_role,
         approval_override = v_override, override_reason = CASE WHEN v_override THEN btrim(p_override_reason) END
   WHERE id = p_id;
  PERFORM tw_log('temp_settlement', p_id, CASE WHEN v_override THEN 'approved_override' ELSE 'approved' END,
                 'Settlement approved by ' || p_role || CASE WHEN v_override THEN ' (override: ' || btrim(p_override_reason) || ')' ELSE '' END, p_actor);
  RETURN jsonb_build_object('id', p_id, 'status', 'approved', 'override', v_override);
END $$;

-- ── Grants: service_role only ───────────────────────────────────────────────
DO $$
DECLARE f record;
BEGIN
  FOR f IN SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = 'public' AND (p.proname LIKE 'tw\_%' OR p.proname IN (
              'add_missed_overtime','missed_overtime_options','approve_temporary_settlement'))
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f.sig);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f.sig);
  END LOOP;
END $$;

COMMIT;
NOTIFY pgrst, 'reload schema';
