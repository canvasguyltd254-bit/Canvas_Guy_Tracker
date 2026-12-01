-- ════════════════════════════════════════════════════════════════════════════
-- Temporary workers — OVERTIME. Run AFTER stage1, 1b, 1c, 2 and 3. Idempotent.
--
-- Decision (2026-12): overtime is a FLAG on a Full day, not a free-typed amount.
--   • Marking a day present can also tick "overtime". The day then carries a fixed overtime amount
--     (setting `overtime_rate_kes`, default KES 200 per overtime day, the same as permanent payroll),
--     SNAPSHOTTED on the attendance row when it is marked, so a later settings change never alters recorded days.
--   • A settlement line = base (units × agreed rate) + overtime. Gross, deduction limits and approval limits
--     therefore include overtime, and the settlement shows overtime separately.
--   • Overtime is marked by the same people as days present (admin / production manager / head of sales), and the marker is
--     the day's marker: the existing separation-of-duties rule (approver ≠ preparer ≠ anyone who marked a day) covers it.
--   • Attendance rows stay immutable. Adding/removing overtime on a day voids the old row and writes a new one (history kept),
--     which is blocked while the day is in an active settlement — void the draft settlement, correct the day, prepare again.
--   • Half days cannot carry overtime. No Sunday rate (still flat).
-- ════════════════════════════════════════════════════════════════════════════
BEGIN;

ALTER TABLE public.temporary_worker_settings
  ADD COLUMN IF NOT EXISTS overtime_rate_kes numeric(10,2) NOT NULL DEFAULT 200 CHECK (overtime_rate_kes >= 0);

ALTER TABLE public.temporary_worker_attendance
  ADD COLUMN IF NOT EXISTS overtime_amount numeric(12,2) NOT NULL DEFAULT 0 CHECK (overtime_amount >= 0);
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'twa_overtime_full_day') THEN
    ALTER TABLE public.temporary_worker_attendance ADD CONSTRAINT twa_overtime_full_day CHECK (overtime_amount = 0 OR units = 1);
  END IF;
END $$;

-- Settings: admin only, now including the overtime amount.
CREATE OR REPLACE FUNCTION public.set_temporary_worker_settings(p_changes jsonb, p_actor uuid, p_role text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF p_role IS DISTINCT FROM 'admin' THEN RAISE EXCEPTION 'Only an admin can change temporary-worker settings'; END IF;
  INSERT INTO temporary_worker_settings (id) VALUES (true) ON CONFLICT (id) DO NOTHING;
  UPDATE temporary_worker_settings SET
    settlement_threshold_units = COALESCE(NULLIF(p_changes->>'settlement_threshold_units','')::numeric, settlement_threshold_units),
    admin_approval_limit_kes   = CASE WHEN p_changes ? 'admin_approval_limit_kes' THEN NULLIF(p_changes->>'admin_approval_limit_kes','')::numeric ELSE admin_approval_limit_kes END,
    rolling_window_days        = COALESCE(NULLIF(p_changes->>'rolling_window_days','')::integer, rolling_window_days),
    deduction_single_limit_kes = COALESCE(NULLIF(p_changes->>'deduction_single_limit_kes','')::numeric, deduction_single_limit_kes),
    deduction_total_pct        = COALESCE(NULLIF(p_changes->>'deduction_total_pct','')::numeric, deduction_total_pct),
    damage_deductions_enabled  = COALESCE(NULLIF(p_changes->>'damage_deductions_enabled','')::boolean, damage_deductions_enabled),
    overtime_rate_kes          = COALESCE(NULLIF(p_changes->>'overtime_rate_kes','')::numeric, overtime_rate_kes),
    updated_by = p_actor, updated_at = now()
  WHERE id = true;
  PERFORM tw_log('temp_settings', gen_random_uuid(), 'settings_changed', 'Temporary-worker settings changed: ' || p_changes::text, p_actor);
  RETURN (SELECT to_jsonb(t) FROM temporary_worker_settings t WHERE id = true);
END $$;

-- Mark days: [{ "date": "2026-11-10", "units": 1 | 0.5 | 0, "overtime": true | false (optional) }]
--   units 0 clears the day. "overtime" omitted = keep the day's current overtime (only possible while it stays a Full day).
--   Any change of units or overtime voids the old row and writes a new one (history kept).
CREATE OR REPLACE FUNCTION public.mark_temporary_attendance(p_engagement uuid, p_days jsonb, p_actor uuid, p_role text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_emp uuid; e record; x jsonb; v_date date; v_units numeric; v_old record; v_ot boolean; v_ot_amt numeric; v_rate numeric;
  v_seen date[] := '{}'; n_new integer := 0; n_chg integer := 0; n_clr integer := 0; v_min date; v_max date;
  v_from text; v_to text;
BEGIN
  IF NOT tw_is_run_role(p_role) THEN RAISE EXCEPTION 'Not allowed'; END IF;
  IF p_days IS NULL OR jsonb_typeof(p_days) <> 'array' OR jsonb_array_length(p_days) = 0 THEN RAISE EXCEPTION 'Choose at least one day'; END IF;
  IF jsonb_array_length(p_days) > 62 THEN RAISE EXCEPTION 'Mark at most 62 days at a time'; END IF;
  SELECT employee_id INTO v_emp FROM temporary_worker_engagements WHERE id = p_engagement;
  IF NOT FOUND THEN RAISE EXCEPTION 'Engagement not found'; END IF;
  PERFORM tw_lock_employee(v_emp);
  SELECT * INTO e FROM temporary_worker_engagements WHERE id = p_engagement FOR SHARE;
  IF e.status <> 'active' THEN RAISE EXCEPTION 'Engagement % is %, so days can no longer be marked', e.engagement_num, e.status; END IF;
  SELECT overtime_rate_kes INTO v_rate FROM temporary_worker_settings WHERE id = true;

  FOR x IN SELECT value FROM jsonb_array_elements(p_days) LOOP
    IF (x->>'date') IS NULL OR (x->>'date') !~ '^\d{4}-\d{2}-\d{2}$' THEN RAISE EXCEPTION 'Every day needs a valid date'; END IF;
    BEGIN v_date := (x->>'date')::date;
    EXCEPTION WHEN others THEN RAISE EXCEPTION 'Every day needs a valid date'; END;
    IF (x->>'units') IS NULL OR (x->>'units') !~ '^\d+(\.\d+)?$' THEN RAISE EXCEPTION 'Each day must be Full (1), Half (0.5) or cleared (0)'; END IF;
    v_units := (x->>'units')::numeric;
    IF v_units NOT IN (0, 0.5, 1) THEN RAISE EXCEPTION 'Each day must be Full (1), Half (0.5) or cleared (0)'; END IF;
    IF x ? 'overtime' AND jsonb_typeof(x->'overtime') NOT IN ('boolean','null') THEN RAISE EXCEPTION 'Overtime must be true or false'; END IF;
    IF v_date = ANY (v_seen) THEN RAISE EXCEPTION 'The same day was listed twice (%)', v_date; END IF;
    v_seen := v_seen || v_date;
    v_min := LEAST(COALESCE(v_min, v_date), v_date); v_max := GREATEST(COALESCE(v_max, v_date), v_date);

    SELECT * INTO v_old FROM temporary_worker_attendance WHERE employee_id = v_emp AND work_date = v_date AND active FOR UPDATE;
    IF FOUND AND v_old.engagement_id <> p_engagement THEN
      RAISE EXCEPTION '% is already marked under another version of this engagement', v_date;
    END IF;

    IF v_units = 0 THEN
      IF FOUND THEN
        UPDATE temporary_worker_attendance SET active = false, voided_by = p_actor, voided_at = now(), void_reason = 'Cleared by ' || p_role WHERE id = v_old.id;
        n_clr := n_clr + 1;
      END IF;
    ELSE
      -- Resolve the overtime flag: explicit value wins; omitted keeps the existing day's overtime while it is still a Full day.
      IF x ? 'overtime' AND jsonb_typeof(x->'overtime') = 'boolean' THEN v_ot := (x->>'overtime')::boolean;
      ELSIF FOUND THEN v_ot := v_old.overtime_amount > 0 AND v_units = 1;
      ELSE v_ot := false; END IF;
      IF v_ot AND v_units <> 1 THEN RAISE EXCEPTION 'Overtime can only be added to a Full day (%)', v_date; END IF;
      IF v_ot AND COALESCE(v_rate, 0) <= 0 THEN RAISE EXCEPTION 'The overtime amount is not set. An admin must set it in Settings first.'; END IF;
      v_ot_amt := CASE WHEN v_ot THEN v_rate ELSE 0 END;

      IF FOUND THEN
        IF v_old.units = v_units AND (v_old.overtime_amount > 0) = v_ot THEN CONTINUE; END IF;
        v_from := CASE WHEN v_old.units = 1 THEN 'Full' ELSE 'Half' END || CASE WHEN v_old.overtime_amount > 0 THEN ' + overtime' ELSE '' END;
        v_to   := CASE WHEN v_units = 1 THEN 'Full' ELSE 'Half' END || CASE WHEN v_ot THEN ' + overtime' ELSE '' END;
        UPDATE temporary_worker_attendance SET active = false, voided_by = p_actor, voided_at = now(),
               void_reason = 'Changed from ' || v_from || ' to ' || v_to WHERE id = v_old.id;
        n_chg := n_chg + 1;
      ELSE
        n_new := n_new + 1;
      END IF;
      INSERT INTO temporary_worker_attendance (engagement_id, employee_id, work_date, units, marked_by, overtime_amount)
      VALUES (p_engagement, v_emp, v_date, v_units, p_actor, v_ot_amt);
    END IF;
  END LOOP;
  IF n_new + n_chg + n_clr > 0 THEN
    PERFORM tw_log('temp_engagement', p_engagement, 'attendance_marked',
      n_new || ' marked, ' || n_chg || ' changed, ' || n_clr || ' cleared (' || v_min || ' to ' || v_max || ')', p_actor);
  END IF;
  RETURN jsonb_build_object('marked', n_new, 'changed', n_chg, 'cleared', n_clr);
END $$;

-- Amount due now includes overtime.
CREATE OR REPLACE FUNCTION public.temporary_engagement_due(p_engagement uuid, p_cutoff date DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_units numeric; v_gross numeric; v_ot numeric; v_thr numeric; v_status text; v_total numeric; v_max numeric; v_emp uuid; v_order uuid; v_rate numeric;
BEGIN
  SELECT status, max_days, employee_id, order_id, agreed_daily_rate INTO v_status, v_max, v_emp, v_order, v_rate
    FROM temporary_worker_engagements WHERE id = p_engagement;
  SELECT settlement_threshold_units INTO v_thr FROM temporary_worker_settings WHERE id = true;
  SELECT COALESCE(sum(a.units), 0), COALESCE(sum(round(a.units * v_rate, 2) + a.overtime_amount), 0), COALESCE(sum(a.overtime_amount), 0)
    INTO v_units, v_gross, v_ot
    FROM temporary_worker_attendance a
   WHERE a.engagement_id = p_engagement AND a.active AND (p_cutoff IS NULL OR a.work_date <= p_cutoff)
     AND NOT EXISTS (SELECT 1 FROM temporary_worker_settlement_lines l WHERE l.attendance_id = a.id AND l.active);
  SELECT COALESCE(sum(a.units), 0) INTO v_total
    FROM temporary_worker_attendance a JOIN temporary_worker_engagements s ON s.id = a.engagement_id
   WHERE s.employee_id = v_emp AND s.order_id = v_order AND a.active;
  RETURN jsonb_build_object('eligible_units', v_units, 'eligible_gross', v_gross, 'eligible_overtime', v_ot, 'threshold_units', v_thr,
    'due', v_units >= COALESCE(v_thr, 3), 'close_out_due', v_status IN ('completed','cancelled') AND v_units > 0,
    'total_units', v_total, 'max_days', v_max, 'max_days_reached', v_max IS NOT NULL AND v_total >= v_max);
END $$;

CREATE OR REPLACE FUNCTION public.temporary_engagements_due(p_ids uuid[]) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  WITH thr AS (SELECT COALESCE((SELECT settlement_threshold_units FROM temporary_worker_settings WHERE id = true), 3) AS t),
  elig AS (
    SELECT a.engagement_id AS eid, sum(a.units) AS u, sum(round(a.units * g.agreed_daily_rate, 2) + a.overtime_amount) AS gr, sum(a.overtime_amount) AS ot
      FROM temporary_worker_attendance a JOIN temporary_worker_engagements g ON g.id = a.engagement_id
     WHERE a.engagement_id = ANY (p_ids) AND a.active
       AND NOT EXISTS (SELECT 1 FROM temporary_worker_settlement_lines l WHERE l.attendance_id = a.id AND l.active)
     GROUP BY a.engagement_id),
  tot AS (
    SELECT g.id AS eid, sum(a.units) AS u
      FROM temporary_worker_engagements g
      JOIN temporary_worker_engagements s ON s.employee_id = g.employee_id AND s.order_id = g.order_id
      JOIN temporary_worker_attendance a ON a.engagement_id = s.id AND a.active
     WHERE g.id = ANY (p_ids)
     GROUP BY g.id)
  SELECT COALESCE(jsonb_object_agg(g.id::text, jsonb_build_object(
           'eligible_units', COALESCE(el.u, 0), 'eligible_gross', COALESCE(el.gr, 0), 'eligible_overtime', COALESCE(el.ot, 0), 'threshold_units', (SELECT t FROM thr),
           'due', COALESCE(el.u, 0) >= (SELECT t FROM thr),
           'close_out_due', g.status IN ('completed','cancelled') AND COALESCE(el.u, 0) > 0,
           'total_units', COALESCE(tt.u, 0), 'max_days', g.max_days,
           'max_days_reached', g.max_days IS NOT NULL AND COALESCE(tt.u, 0) >= g.max_days)), '{}'::jsonb)
    FROM temporary_worker_engagements g
    LEFT JOIN elig el ON el.eid = g.id
    LEFT JOIN tot tt ON tt.eid = g.id
   WHERE g.id = ANY (p_ids)
$$;

-- Prepare a settlement: each line = base + that day's overtime; the settlement stores base and overtime separately.
CREATE OR REPLACE FUNCTION public.prepare_temporary_settlement(
  p_engagement uuid, p_cutoff date, p_kind text, p_reason text, p_actor uuid, p_role text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  eng record; st record; r record;
  v_lines jsonb := '[]'::jsonb; v_units numeric := 0; v_base numeric := 0; v_ot numeric := 0; v_amt numeric;
  v_min date; v_max date; v_id uuid;
BEGIN
  IF NOT tw_is_run_role(p_role) THEN RAISE EXCEPTION 'Not allowed'; END IF;
  IF p_kind IS NULL OR p_kind NOT IN ('threshold','close_out','early') THEN RAISE EXCEPTION 'Unknown settlement kind'; END IF;
  IF p_cutoff IS NULL THEN RAISE EXCEPTION 'A cutoff date is required'; END IF;
  IF p_kind = 'early' AND tw_blank(p_reason) THEN RAISE EXCEPTION 'An early settlement needs a reason'; END IF;

  PERFORM pg_advisory_xact_lock(hashtext('tw_engagement:' || p_engagement::text));
  SELECT * INTO eng FROM temporary_worker_engagements WHERE id = p_engagement FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Engagement not found'; END IF;
  IF eng.status = 'planned' THEN RAISE EXCEPTION 'Activate the engagement first'; END IF;
  IF p_kind = 'close_out' AND eng.status = 'active' THEN RAISE EXCEPTION 'A close-out settlement needs a completed or cancelled engagement'; END IF;
  SELECT * INTO st FROM temporary_worker_settings WHERE id = true;

  FOR r IN
    SELECT a.* FROM temporary_worker_attendance a
     WHERE a.engagement_id = p_engagement AND a.active AND a.work_date <= p_cutoff
       AND NOT EXISTS (SELECT 1 FROM temporary_worker_settlement_lines l WHERE l.attendance_id = a.id AND l.active)
     ORDER BY a.work_date, a.id
       FOR UPDATE OF a
  LOOP
    v_amt := round(r.units * eng.agreed_daily_rate, 2);
    v_units := v_units + r.units; v_base := v_base + v_amt; v_ot := v_ot + r.overtime_amount;
    v_min := LEAST(COALESCE(v_min, r.work_date), r.work_date); v_max := GREATEST(COALESCE(v_max, r.work_date), r.work_date);
    v_lines := v_lines || jsonb_build_object('attendance_id', r.id, 'work_date', r.work_date, 'units', r.units, 'amount', v_amt, 'overtime', r.overtime_amount);
  END LOOP;

  IF v_units = 0 THEN RAISE EXCEPTION 'There are no marked, unsettled days to settle up to %', p_cutoff; END IF;
  IF p_kind = 'threshold' AND v_units < st.settlement_threshold_units THEN
    RAISE EXCEPTION 'Only % days are marked — the settlement threshold is %. Use an early settlement with a reason, or wait.', v_units, st.settlement_threshold_units;
  END IF;

  INSERT INTO temporary_worker_settlements
    (engagement_id, employee_id, period_start, period_end, cutoff_date, units_included, base_amount, overtime_amount, sunday_amount,
     gross_amount, net_amount, kind, reason, prepared_by)
  VALUES (p_engagement, eng.employee_id, v_min, v_max, p_cutoff, v_units, v_base, v_ot, 0, v_base + v_ot, v_base + v_ot, p_kind,
          NULLIF(btrim(COALESCE(p_reason,'')), ''), p_actor)
  RETURNING id INTO v_id;
  INSERT INTO temporary_worker_settlement_lines
    (settlement_id, attendance_id, work_date, attendance_units, base_amount, overtime_amount, sunday_amount, line_amount)
  SELECT v_id, (x->>'attendance_id')::uuid, (x->>'work_date')::date, (x->>'units')::numeric,
         (x->>'amount')::numeric, (x->>'overtime')::numeric, 0, (x->>'amount')::numeric + (x->>'overtime')::numeric
    FROM jsonb_array_elements(v_lines) x;
  PERFORM tw_log('temp_settlement', v_id, 'created',
    'Settlement prepared (' || p_kind || '): ' || v_units || ' days, base ' || v_base || CASE WHEN v_ot > 0 THEN ', overtime ' || v_ot ELSE '' END || ', gross ' || (v_base + v_ot), p_actor);
  RETURN jsonb_build_object('id', v_id, 'units', v_units, 'gross', v_base + v_ot, 'overtime', v_ot, 'lines', jsonb_array_length(v_lines));
END $$;

COMMIT;
NOTIFY pgrst, 'reload schema';
