// Database tests for temporary_workers_overtime.sql (runs on top of stage1, 1b, 1c, 2, 3): OVERTIME FLAG PER DAY. Spec: docs/specs/temporary-workers.md
//
// Runs the REAL payroll_module.sql, production_v3a/v3b and temporary_workers_stage1, 1b, 1c, 2, 3 against an in-process Postgres (pglite).
// Only the Production parent tables (jobs, stages, operations, assignments) are minimal stubs.
//
// Stage 2 model: a temporary worker is engaged for ONE project at an agreed rate; days present are marked on the engagement
// (Full = 1, Half = 0.5) by head of sales / production manager / admin; settlements are built from those days.
//
//   mkdir -p /tmp/pg && cd /tmp/pg && npm init -y && npm i @electric-sql/pglite
//   PGLITE_DIR=/tmp/pg node supabase/tests/temporary_workers_overtime.pglite.mjs
//
// NOT covered here: true concurrency (pglite is single-connection). See supabase/tests/temporary_workers_concurrency.mjs.


import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const require = createRequire((process.env.PGLITE_DIR || '/tmp/pg') + '/');
const { PGlite } = require('@electric-sql/pglite');
const here = dirname(fileURLToPath(import.meta.url));
const mig = f => readFileSync(join(here, '../migrations', f), 'utf8');

const db = new PGlite();
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { cond ? pass++ : fail++; console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : '  ' + extra}`); };
const throws = async (name, fn, re) => {
  try { await fn(); ok(name, false, 'did not throw'); }
  catch (e) { ok(name, re.test(e.message), e.message); }
};
const q = (sql, p) => db.query(sql, p);
const one = async (sql, p) => (await q(sql, p)).rows[0];
const val = async (sql, p) => { const r = await one(sql, p); return r ? Object.values(r)[0] : null; };
const call = async (name, ...args) => (await one(`SELECT ${name}(${args.map((_, i) => '$' + (i + 1)).join(',')}) AS r`, args)).r;
const arr = ids => '{' + ids.join(',') + '}';

// ── schema ──────────────────────────────────────────────────────────────────
await db.exec(`
  CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
  CREATE SCHEMA auth; CREATE TABLE auth.users (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
  CREATE TABLE orders (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
  CREATE TABLE chatpesa_transactions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), chatpesa_id bigint NOT NULL UNIQUE, tx_type text NOT NULL CHECK (tx_type IN ('debit','credit','refund')), match_status text NOT NULL DEFAULT 'unmatched' CHECK (match_status IN ('unmatched','partial','matched','ignored','credit','refund')), account_number text, description text, confirm_code text, amount numeric(12,2) NOT NULL DEFAULT 0, transaction_date date NOT NULL, ignored_at timestamptz, ignored_by uuid REFERENCES auth.users(id));
  CREATE TABLE production_jobs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), status text NOT NULL DEFAULT 'Planned', order_id uuid NOT NULL REFERENCES orders(id));
  CREATE TABLE production_job_stages (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), job_id uuid REFERENCES production_jobs(id), stage_key text, stage_label text, is_enabled boolean NOT NULL DEFAULT true);
  CREATE TABLE production_operations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), stage_key text, is_active boolean DEFAULT true);
  CREATE TABLE production_job_assignments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), job_id uuid REFERENCES production_jobs(id), stage_id uuid REFERENCES production_job_stages(id), operation_id uuid REFERENCES production_operations(id), employee_id uuid, status text NOT NULL DEFAULT 'Assigned');
`);
await db.exec(mig('payroll_module.sql'));
await db.exec(`ALTER TABLE production_job_assignments ADD CONSTRAINT fk_emp FOREIGN KEY (employee_id) REFERENCES employees(id);`);
await db.exec(mig('production_v3a_labour_costing.sql'));
await db.exec(mig('production_v3b_time_entry_day_lock.sql'));
await db.exec(mig('temporary_workers_stage1.sql'));
// Stage 1 is already applied in production with the DEFAULT damage setting of true; capture that state before 1b.
const damageBefore1b = await val(`SELECT damage_deductions_enabled FROM temporary_worker_settings WHERE id`);
await db.exec(mig('temporary_workers_stage1b.sql'));
await db.exec(mig('temporary_workers_stage1c.sql'));
await db.exec(mig('temporary_workers_stage2.sql'));
await db.exec(mig('temporary_workers_stage3.sql'));
await db.exec(mig('temporary_workers_overtime.sql'));
ok('migrations apply on top of the real payroll and production v3a/v3b migrations', true);
ok('stage 1 shipped with damage deductions ON (the state 1b corrects)', damageBefore1b === true);
ok('stage 1b flips the untouched settings row to OFF', (await val(`SELECT damage_deductions_enabled FROM temporary_worker_settings WHERE id`)) === false);
ok('stage 1b: the column default is now false', (await val(`SELECT column_default FROM information_schema.columns WHERE table_name='temporary_worker_settings' AND column_name='damage_deductions_enabled'`)) === 'false');
const runAll = async () => { for (const f of ['temporary_workers_stage1.sql', 'temporary_workers_stage1b.sql', 'temporary_workers_stage1c.sql', 'temporary_workers_stage2.sql', 'temporary_workers_stage3.sql', 'temporary_workers_overtime.sql']) await db.exec(mig(f)); };
ok('migrations are idempotent when re-run in order (second run of all five)', await runAll().then(() => true, e => { console.log(e.message); return false; }));
ok('re-running does not re-enable damage deductions', (await val(`SELECT damage_deductions_enabled FROM temporary_worker_settings WHERE id`)) === false);
ok('stage 2 retired the Production link: no link function, no time-entry triggers',
  Number(await val(`SELECT count(*) FROM pg_proc WHERE proname IN ('link_assignment_to_engagement','tw_time_entry_insert_guard','tw_time_entry_void_guard','assign_engagement_worker')`)) === 0
  && Number(await val(`SELECT count(*) FROM pg_trigger WHERE tgname IN ('trg_pte_tw_insert_guard','trg_pte_tw_void_guard')`)) === 0);
ok('tw_today() is the Nairobi calendar day', (await val(`SELECT tw_today() = (now() AT TIME ZONE 'Africa/Nairobi')::date`)) === true);
// The fixtures use fixed November 2026 dates; pin "today" far ahead so they are valid whatever the real date is.
// The "future day" rule is tested below with its own pinned date.
const pinToday = (d) => db.exec(`CREATE OR REPLACE FUNCTION public.tw_today() RETURNS date LANGUAGE sql STABLE AS $$ SELECT '${d}'::date $$;`);
await pinToday('2099-12-31');


// ── actors and fixtures ─────────────────────────────────────────────────────
const user = async () => (await one(`INSERT INTO auth.users DEFAULT VALUES RETURNING id`)).id;
const admin = await user(), admin2 = await user(), pmRec = await user(), pmApp = await user(), hos1 = await user(), hos2 = await user(), pmPay = await user();
const ORDER = (await one(`INSERT INTO orders DEFAULT VALUES RETURNING id`)).id;
const OTHER_ORDER = (await one(`INSERT INTO orders DEFAULT VALUES RETURNING id`)).id;
const JOB = (await one(`INSERT INTO production_jobs (order_id) VALUES ($1) RETURNING id`, [ORDER])).id;
const OTHER_JOB = (await one(`INSERT INTO production_jobs (order_id) VALUES ($1) RETURNING id`, [OTHER_ORDER])).id;
const STAGE = (await one(`INSERT INTO production_job_stages (job_id, stage_key, stage_label) VALUES ($1,'cut','Cut') RETURNING id`, [JOB])).id;
const OTHER_STAGE = (await one(`INSERT INTO production_job_stages (job_id, stage_key, stage_label) VALUES ($1,'cut','Cut') RETURNING id`, [OTHER_JOB])).id;
const OP = (await one(`INSERT INTO production_operations (stage_key) VALUES ('cut') RETURNING id`)).id;

let n = 100;
const rates = new Map();
const worker = async (rate = 1000, active = true) => {
  const id = (await one(
    `INSERT INTO employees (employee_num, name, type, day_rate, is_active, phone) VALUES ($1,$2,'casual',$3,$4,$5) RETURNING id`,
    [`EMP-${++n}`, `Worker ${n}`, rate, active, `07${10000000 + n}`])).id;
  rates.set(id, rate); return id;
};
// The engagement's agreed rate (not the employee's day rate) drives the cost; default it to the worker's rate.
const engage = async (emp, o = {}) => call('create_temporary_engagement', emp, o.order || ORDER, o.rate ?? rates.get(emp) ?? 1000, o.start || '2026-11-02', o.end || null, null, null, true, o.actor || hos1, o.role || 'head_of_sales');

// Attendance is marked on the engagement itself (no Production assignment). `assign` stays as an alias so fixtures read the same.
const assign = async (emp, eng) => eng;
const W = ['2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06', '2026-11-07', '2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13', '2026-11-14'];
const SUNDAY = '2026-11-08';
const markDays = (eng, days, actor = pmRec, role = 'production_manager') => call('mark_temporary_attendance', eng, JSON.stringify(days), actor, role);
// Mark Full days (or o.units) and return the attendance ids. The marker defaults to pmRec.
const book = async (eng, dates, o = {}) => {
  await markDays(eng, dates.map(d => ({ date: d, units: o.units ?? 1 })), o.recorder || pmRec, o.role || 'production_manager');
  return (await q(`SELECT id FROM temporary_worker_attendance WHERE engagement_id=$1 AND active AND work_date = ANY($2::date[]) ORDER BY work_date`, [eng, '{' + dates.join(',') + '}'])).rows.map(r => r.id);
};
const clearDay = (eng, date, actor = admin, role = 'admin') => markDays(eng, [{ date, units: 0 }], actor, role);
const mkRun = async (num, start, end = null) => (await one(
  `INSERT INTO payroll_runs (run_num, period_type, period_start, period_end, run_type) VALUES ($1,'weekly',$2::date,COALESCE($3::date,$2::date + 6),'casual') RETURNING id`, [num, start, end])).id;
const addEntry = (run, emp) => q(`INSERT INTO payroll_entries (run_id, employee_id, snapshot_name, snapshot_type, snapshot_sha, gross_pay, net_pay) VALUES ($1,$2,'x','casual',0,1000,1000)`, [run, emp]);

const prep = (eng, cutoff, kind = 'threshold', reason = null, actor = hos1, role = 'head_of_sales') =>
  call('prepare_temporary_settlement', eng, cutoff, kind, reason, actor, role);
const approve = (id, actor = hos2, role = 'head_of_sales', ov = null) => call('approve_temporary_settlement', id, actor, role, ov);
const sheetFor = (ids, actor = hos1, role = 'head_of_sales') => call('create_payout_sheet', arr(ids), actor, role);
const st = id => val(`SELECT status FROM temporary_worker_settlements WHERE id=$1`, [id]);
const resetSettings = () => q(`UPDATE temporary_worker_settings SET admin_approval_limit_kes=10000, settlement_threshold_units=3, rolling_window_days=7, deduction_single_limit_kes=1000, deduction_total_pct=25, damage_deductions_enabled=true`);
// A ready approved settlement of N days for a fresh worker.
const approved = async (days = 3, rate = 1000) => {
  const emp = await worker(rate); const eng = await engage(emp); const a = await assign(emp, eng);
  await book(a, W.slice(0, days));
  const p = await prep(eng, '2026-11-30');
  await approve(p.id);
  return { emp, eng, a, id: p.id, p };
};


// ════════════════════════════════════════════════════════════════════════════
// Stage 3 — ChatPesa payout
// ════════════════════════════════════════════════════════════════════════════
const exportSheet = (sh, actor = admin, role = 'admin') => call('export_payout_sheet', sh, actor, role);

// ════════════════════════════════════════════════════════════════════════════
// Overtime
// ════════════════════════════════════════════════════════════════════════════
await resetSettings();
ok('default overtime amount is KES 200 per day', Number(await val(`SELECT overtime_rate_kes FROM temporary_worker_settings WHERE id`)) === 200);
await throws('only an admin can change the overtime amount', () => call('set_temporary_worker_settings', JSON.stringify({ overtime_rate_kes: 300 }), hos1, 'head_of_sales'), /Only an admin/);
await throws('a negative overtime amount is rejected', () => call('set_temporary_worker_settings', JSON.stringify({ overtime_rate_kes: -5 }), admin, 'admin'), /overtime_rate_kes|check/i);

const emp = await worker(1000); const eng = await engage(emp);
await markDays(eng, [{ date: W[0], units: 1, overtime: true }, { date: W[1], units: 1 }, { date: W[2], units: 0.5 }]);
const att = async d => one(`SELECT units, overtime_amount, active FROM temporary_worker_attendance WHERE engagement_id=$1 AND work_date=$2 AND active`, [eng, d]);
ok('overtime day stores the snapshot amount (200)', Number((await att(W[0])).overtime_amount) === 200);
ok('plain day has no overtime', Number((await att(W[1])).overtime_amount) === 0);
await throws('overtime on a half day is rejected', () => markDays(eng, [{ date: W[3], units: 0.5, overtime: true }]), /only be added to a Full day/);
await throws('non-boolean overtime is rejected', () => markDays(eng, [{ date: W[3], units: 1, overtime: 'yes' }]), /true or false/);
await throws('overtime cannot be marked by a role that cannot mark days', () => call('mark_temporary_attendance', eng, JSON.stringify([{ date: W[3], units: 1, overtime: true }]), pmRec, 'sales_rep'), /Not allowed/);
await throws('overtime needs an amount to be set', async () => {
  await q(`UPDATE temporary_worker_settings SET overtime_rate_kes=0`);
  try { await markDays(eng, [{ date: W[3], units: 1, overtime: true }]); } finally { await q(`UPDATE temporary_worker_settings SET overtime_rate_kes=200`); }
}, /overtime amount is not set/);

// the snapshot is fixed when marked: a later change of the amount does not alter recorded days
await call('set_temporary_worker_settings', JSON.stringify({ overtime_rate_kes: 350 }), admin, 'admin');
ok('changing the amount later does not change an already-marked day', Number((await att(W[0])).overtime_amount) === 200);
await markDays(eng, [{ date: W[3], units: 1, overtime: true }]);
ok('a day marked after the change uses the new amount', Number((await att(W[3])).overtime_amount) === 350);
await call('set_temporary_worker_settings', JSON.stringify({ overtime_rate_kes: 200 }), admin, 'admin');

// toggling history: add / remove / keep
await markDays(eng, [{ date: W[1], units: 1, overtime: true }]);
ok('adding overtime to a Full day voids the old row and writes a new one (history kept)',
  Number((await att(W[1])).overtime_amount) === 200 && Number(await val(`SELECT count(*) FROM temporary_worker_attendance WHERE engagement_id=$1 AND work_date=$2`, [eng, W[1]])) === 2);
ok('the void reason says what changed', /Full to Full \+ overtime/.test(await val(`SELECT void_reason FROM temporary_worker_attendance WHERE engagement_id=$1 AND work_date=$2 AND NOT active`, [eng, W[1]])));
const before = Number(await val(`SELECT count(*) FROM temporary_worker_attendance WHERE engagement_id=$1`, [eng]));
await markDays(eng, [{ date: W[1], units: 1, overtime: true }]);
ok('marking the same thing again changes nothing', Number(await val(`SELECT count(*) FROM temporary_worker_attendance WHERE engagement_id=$1`, [eng])) === before);
await markDays(eng, [{ date: W[1], units: 1 }]);
ok('omitting overtime keeps it (Full stays Full + overtime)', Number((await att(W[1])).overtime_amount) === 200);
await markDays(eng, [{ date: W[1], units: 0.5 }]);
ok('changing to Half drops the overtime', Number((await att(W[1])).overtime_amount) === 0 && Number((await att(W[1])).units) === 0.5);
await markDays(eng, [{ date: W[1], units: 1, overtime: false }, { date: W[0], units: 1, overtime: false }]);
ok('overtime can be switched off', Number((await att(W[0])).overtime_amount) === 0 && Number((await att(W[1])).overtime_amount) === 0);
await throws('a recorded day cannot be edited directly (overtime included)', () => q(`UPDATE temporary_worker_attendance SET overtime_amount = 999 WHERE engagement_id=$1 AND active`, [eng]), /cannot be edited/);

// amounts due include overtime
{
  const emp2 = await worker(1000); const e2 = await engage(emp2);
  await markDays(e2, [{ date: W[0], units: 1, overtime: true }, { date: W[1], units: 1 }, { date: W[2], units: 0.5, }, { date: W[3], units: 1, overtime: true }]);
  const due = await call('temporary_engagement_due', e2, null);
  ok('eligible gross = 1000+200 + 1000 + 500 + 1000+200 = 3900', Number(due.eligible_gross) === 3900 && Number(due.eligible_overtime) === 400 && Number(due.eligible_units) === 3.5, JSON.stringify(due));
  const many = await call('temporary_engagements_due', arr([e2]));
  ok('batch due() agrees with the single one', Number(many[e2].eligible_gross) === 3900 && Number(many[e2].eligible_overtime) === 400);

  const p = await prep(e2, '2026-11-30');
  ok('prepare returns base+overtime gross and the overtime part', Number(p.gross) === 3900 && Number(p.overtime) === 400);
  const s = await one(`SELECT base_amount, overtime_amount, sunday_amount, gross_amount, net_amount, deductions_total FROM temporary_worker_settlements WHERE id=$1`, [p.id]);
  ok('settlement stores base 3500, overtime 400, gross 3900 (components add up)', Number(s.base_amount) === 3500 && Number(s.overtime_amount) === 400 && Number(s.gross_amount) === 3900 && Number(s.net_amount) === 3900, JSON.stringify(s));
  const lines = (await q(`SELECT work_date::text d, base_amount, overtime_amount, line_amount FROM temporary_worker_settlement_lines WHERE settlement_id=$1 ORDER BY work_date`, [p.id])).rows;
  ok('each line = base + that day\'s overtime', lines.length === 4 && lines.every(l => Number(l.line_amount) === Number(l.base_amount) + Number(l.overtime_amount)) && Number(lines[0].overtime_amount) === 200 && Number(lines[1].overtime_amount) === 0);

  // a day in an active settlement cannot be changed: void the draft, correct, prepare again
  await throws('overtime cannot be added to a day already in a settlement', () => markDays(e2, [{ date: W[1], units: 1, overtime: true }]), /in temporary-worker settlement/);
  // deductions are measured against gross INCLUDING overtime
  await call('add_settlement_deduction', p.id, 'cash_advance', 900, 'advance', 'REF1', null, hos1, 'head_of_sales');
  ok('deduction limits use the full gross (overtime included)', Number(await val(`SELECT net_amount FROM temporary_worker_settlements WHERE id=$1`, [p.id])) === 3000);

  // separation of duties covers the person who marked overtime
  await throws('the person who marked the overtime cannot approve the settlement', () => approve(p.id, pmRec, 'production_manager'), /prepared or whose days you marked/);
  await call('void_temporary_settlement', p.id, 'Adding overtime to 12 Nov', admin, 'admin');
  await markDays(e2, [{ date: W[1], units: 1, overtime: true }], pmApp, 'production_manager');
  const p2 = await prep(e2, '2026-11-30', 'threshold', null, hos1, 'head_of_sales');
  ok('after voiding, the corrected day is settled with its overtime', Number(p2.gross) === 4100 && Number(p2.overtime) === 600, JSON.stringify(p2));
  await approve(p2.id, hos2, 'head_of_sales');
  ok('a different person approves; gross includes overtime', (await st(p2.id)) === 'approved');
  const sh = await sheetFor([p2.id]);
  ok('the payout sheet carries the full amount', Number(await val(`SELECT total_gross FROM temporary_worker_payout_sheets WHERE id=$1`, [sh])) === 4100);
}

// approval limit sees overtime: 10 days at 1000 + 10 overtime = 12000 > 10000 limit
{
  const emp3 = await worker(1000); const e3 = await engage(emp3);
  await markDays(e3, W.slice(0, 10).map(d => ({ date: d, units: 1, overtime: true })));
  const p = await prep(e3, '2026-11-30');
  ok('gross 12000 (10 x 1000 + 10 x 200)', Number(p.gross) === 12000);
  await throws('over the limit because of overtime: a non-admin cannot approve', () => approve(p.id, hos2, 'head_of_sales'), /above the approval limit/);
  await approve(p.id, admin2, 'admin');
  ok('an admin can approve it', (await st(p.id)) === 'approved');
}

// idempotent + browser roles locked out of the new column
ok('overtime migration re-runs cleanly', await db.exec(mig('temporary_workers_overtime.sql')).then(() => true, e => { console.log(e.message); return false; }));
ok('browser roles still cannot read attendance', (await val(`SELECT has_table_privilege('authenticated','temporary_worker_attendance','SELECT')`)) === false);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
