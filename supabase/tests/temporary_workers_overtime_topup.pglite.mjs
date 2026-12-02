// Database tests for temporary_workers_overtime_topup.sql (runs on top of stage1, 1b, 1c, 2, 3, overtime): MISSED-OVERTIME TOP-UP. Spec: docs/specs/temporary-workers.md
//
// Runs the REAL payroll_module.sql, production_v3a/v3b and temporary_workers_stage1, 1b, 1c, 2, 3 against an in-process Postgres (pglite).
// Only the Production parent tables (jobs, stages, operations, assignments) are minimal stubs.
//
// Stage 2 model: a temporary worker is engaged for ONE project at an agreed rate; days present are marked on the engagement
// (Full = 1, Half = 0.5) by head of sales / production manager / admin; settlements are built from those days.
//
//   mkdir -p /tmp/pg && cd /tmp/pg && npm init -y && npm i @electric-sql/pglite
//   PGLITE_DIR=/tmp/pg node supabase/tests/temporary_workers_overtime_topup.pglite.mjs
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
await db.exec(mig('temporary_workers_overtime_topup.sql'));
await db.exec(mig('temporary_workers_overtime_topup_rates.sql'));
ok('migrations apply on top of the real payroll and production v3a/v3b migrations', true);
ok('stage 1 shipped with damage deductions ON (the state 1b corrects)', damageBefore1b === true);
ok('stage 1b flips the untouched settings row to OFF', (await val(`SELECT damage_deductions_enabled FROM temporary_worker_settings WHERE id`)) === false);
ok('stage 1b: the column default is now false', (await val(`SELECT column_default FROM information_schema.columns WHERE table_name='temporary_worker_settings' AND column_name='damage_deductions_enabled'`)) === 'false');
const runAll = async () => { for (const f of ['temporary_workers_stage1.sql', 'temporary_workers_stage1b.sql', 'temporary_workers_stage1c.sql', 'temporary_workers_stage2.sql', 'temporary_workers_stage3.sql', 'temporary_workers_overtime.sql', 'temporary_workers_overtime_topup.sql', 'temporary_workers_overtime_topup_rates.sql']) await db.exec(mig(f)); };
ok('migrations are idempotent when re-run in order', await runAll().then(() => true, e => { console.log(e.message); return false; }));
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


const matchSheet = (sh, actor = hos1, role = 'head_of_sales') => call('match_payout_sheet', sh, actor, role);
const today = `(now() AT TIME ZONE 'Africa/Nairobi')::date`;
let txn = 5000;
const tx = async (o = {}) => (await one(
  `INSERT INTO chatpesa_transactions (chatpesa_id, tx_type, match_status, account_number, description, confirm_code, amount, transaction_date)
   VALUES ($1,'debit','unmatched',$2,$3,$4,$5, ${today}) RETURNING id`, [++txn, o.phone ?? null, o.desc ?? null, `QX${txn}`, o.amount])).id;
const phoneOf = emp => val(`SELECT phone FROM employees WHERE id=$1`, [emp]);
const sNum = id => val(`SELECT settlement_num FROM temporary_worker_settlements WHERE id=$1`, [id]);
const sRow = id => one(`SELECT * FROM temporary_worker_settlements WHERE id=$1`, [id]);
const addOt = (sid, ids, reason = 'Overtime was worked but not flagged', actor = admin, role = 'admin') => call('add_verified_missed_overtime', sid, arr(ids), reason, actor, role);
const opts = (sid, role = 'admin') => call('missed_overtime_options', sid, role);
const payFully = async id => {
  const sheet = await sheetFor([id]);
  await call('approve_payout_sheet', sheet, admin2, 'admin').catch(() => {});
  await exportSheet(sheet, admin, 'admin');
  const net = Number(await val(`SELECT net_amount FROM temporary_worker_settlements WHERE id=$1`, [id]));
  await tx({ amount: net, phone: await phoneOf(await val(`SELECT employee_id FROM temporary_worker_settlements WHERE id=$1`, [id])), desc: await sNum(id) });
  await matchSheet(sheet);
  return sheet;
};

await resetSettings();
const evidence = (day, rate = 200, ref = 'Fixture: dated Nov payroll rate card') =>
  call('record_temporary_overtime_rate_evidence', day, rate, ref, admin);
ok('migration does not backfill past work dates from the current setting',
  Number(await val(`SELECT count(*) FROM tw_overtime_rate_for_date($1)`, [W[0]])) === 0);
for (const day of W.slice(0, 5)) await evidence(day);
const rowsOf = id => q(`SELECT * FROM temporary_worker_settlement_lines WHERE settlement_id=$1 AND active ORDER BY work_date, line_type`, [id]).then(r => r.rows);

// ── DRAFT: fold into the draft ──────────────────────────────────────────────
{
  const emp = await worker(550); const eng = await engage(emp);
  const ids = await book(eng, W.slice(0, 5));
  const p = await prep(eng, '2026-11-30', 'close_out'.replace('close_out', 'threshold'));
  ok('baseline draft: 5 days x 550 = 2750', Number(p.gross) === 2750 && Number(p.overtime) === 0);
  const o = await opts(p.id);
  ok('options: draft -> fold, five dated rates, no common-rate fallback', o.mode === 'fold' && !('rate' in o) && o.days.length === 5 && o.days.every(d => Number(d.rate_kes) === 200), JSON.stringify(o));
  await throws('only an admin can add missed overtime', () => addOt(p.id, [ids[0]], 'x', hos1, 'head_of_sales'), /Only an admin/);
  await throws('production manager cannot either', () => addOt(p.id, [ids[0]], 'x', pmApp, 'production_manager'), /Only an admin/);
  await throws('a reason is required', () => addOt(p.id, [ids[0]], '  '), /reason is required/);
  await throws('at least one day', () => addOt(p.id, []), /at least one day/);
  await throws('a day outside the settlement is refused', () => addOt(p.id, ['00000000-0000-0000-0000-000000000000']), /Every chosen day/);
  const r = await addOt(p.id, [ids[3], ids[4]]);
  const s = await sRow(p.id);
  ok('fold: draft gross 2750 + 2 x 200 = 3150, overtime 400, base unchanged, net follows',
    r.mode === 'fold' && Number(s.gross_amount) === 3150 && Number(s.overtime_amount) === 400 && Number(s.base_amount) === 2750 && Number(s.net_amount) === 3150 && s.status === 'draft' && Number(s.units_included) === 5, JSON.stringify(s));
  const ls = await rowsOf(p.id);
  ok('fold: 5 base lines unchanged + 2 overtime lines of exactly 200, with added_by and reason',
    ls.filter(l => l.line_type === 'base').length === 5 && ls.filter(l => l.line_type === 'base').every(l => Number(l.overtime_amount) === 0)
    && ls.filter(l => l.line_type === 'overtime_topup').length === 2 && ls.filter(l => l.line_type === 'overtime_topup').every(l => Number(l.line_amount) === 200 && l.overtime_rate_id != null && l.added_by === admin && /not flagged/.test(l.topup_reason)));
  ok('the engagement was not reopened and attendance is untouched', (await val(`SELECT count(*) FROM temporary_worker_attendance WHERE engagement_id=$1 AND active AND overtime_amount=0`, [eng])) == 5);
  await throws('the same day cannot be topped up twice (draft)', () => addOt(p.id, [ids[3]]), /Every chosen day/);
  await throws('DB-level: a second active top-up line for the same day is refused even by direct insert',
    () => q(`INSERT INTO temporary_worker_settlement_lines (settlement_id, attendance_id, work_date, attendance_units, base_amount, overtime_amount, sunday_amount, line_amount, line_type, added_by, topup_reason, overtime_rate_id)
             SELECT settlement_id, attendance_id, work_date, attendance_units, base_amount, overtime_amount, sunday_amount, line_amount, line_type, added_by, topup_reason, overtime_rate_id
             FROM temporary_worker_settlement_lines WHERE settlement_id=$1 AND attendance_id=$2 AND line_type='overtime_topup'`, [p.id, ids[3]]), /duplicate key|uq_twl_attendance_topup_active/);
  ok('options now list only the 3 remaining days', (await opts(p.id)).days.length === 3);
  await throws('direct UPDATE of settlement figures is still refused', () => q(`UPDATE temporary_worker_settlements SET gross_amount=gross_amount+1, net_amount=net_amount+1 WHERE id=$1`, [p.id]), /cannot be edited/);
  await throws('direct UPDATE of overtime to a value not matching the lines is refused even with a stale flag',
    () => q(`UPDATE temporary_worker_settlements SET overtime_amount=overtime_amount+1000, gross_amount=gross_amount+1000, net_amount=net_amount+1000 WHERE id=$1`, [p.id]), /cannot be edited/);
  await throws('a hand-inserted top-up line for a half-day-less/unsettled attendance is refused', async () => {
    const e2 = await engage(await worker(500)); const [a2] = await book(e2, [W[0]]);
    await q(`INSERT INTO temporary_worker_settlement_lines (settlement_id, attendance_id, work_date, attendance_units, base_amount, overtime_amount, sunday_amount, line_amount, line_type, added_by, topup_reason, overtime_rate_id)
             SELECT $1,$2,$3,1,0,200,0,200,'overtime_topup',$4,'x',rate_id
             FROM tw_overtime_rate_for_date($3)`, [p.id, a2, W[0], admin]);
  }, /already in a settlement/);
  // approval rules
  await throws('the admin who added the overtime cannot approve it, even as admin with an override reason', () => approve(p.id, admin, 'admin', 'my own'), /added this overtime/);
  const ok2 = await approve(p.id, hos2, 'head_of_sales').catch(e => e.message);
  ok('another person approves the corrected total through normal approval (3150 is under the 10000 limit)', (await st(p.id)) === 'approved', String(ok2));
  await throws('once approved, overtime cannot be added under the approval', () => addOt(p.id, [ids[0]]), /approved\. Overtime cannot be added/);
}

// ── Days that already carried overtime / half days are not eligible ────────
{
  const emp = await worker(1000); const eng = await engage(emp);
  await markDays(eng, [{ date: W[0], units: 1, overtime: true }, { date: W[1], units: 0.5 }, { date: W[2], units: 1 }, { date: W[3], units: 1 }]);
  const p = await prep(eng, '2026-11-30');
  const o = await opts(p.id);
  ok('only plain Full days are eligible (not flagged, not half)', o.days.length === 2 && o.days.every(d => [W[2], W[3]].includes(String(d.work_date).slice(0, 10)) || [W[2], W[3]].includes(new Date(d.work_date).toISOString().slice(0, 10))), JSON.stringify(o));
  const [flagged, half] = (await q(`SELECT id FROM temporary_worker_attendance WHERE engagement_id=$1 AND active AND work_date = ANY($2::date[]) ORDER BY work_date`, [eng, arr([W[0], W[1]])])).rows.map(r => r.id);
  await throws('a day that already carried overtime cannot be topped up', () => addOt(p.id, [flagged]), /Every chosen day/);
  await throws('a half day cannot receive overtime', () => addOt(p.id, [half]), /Every chosen day/);
}

// ── APPROVED: refused with guidance; resolve the sheet, void, re-prepare, add to the new draft ──
{
  const { emp, eng, id, a } = await approved(3, 550);
  const ids = (await q(`SELECT attendance_id FROM temporary_worker_settlement_lines WHERE settlement_id=$1 ORDER BY work_date`, [id])).rows.map(r => r.attendance_id);
  const o = await opts(id);
  ok('options: approved -> blocked, no days offered', o.mode === 'blocked' && o.days.length === 0);
  await throws('approved settlement: refused with guidance about the payout sheet', () => addOt(id, [ids[0]]), /cancel the sheet; then void this settlement/);
  const sheet = await sheetFor([id]);
  await throws('on a payout sheet: still refused', () => addOt(id, [ids[0]]), /approved\. Overtime cannot be added/);
  await call('cancel_payout_sheet', sheet, 'no cash handed over', admin, 'admin').catch(async () => { await call('cancel_payout_sheet', sheet, admin, 'admin'); });
  await call('void_temporary_settlement', id, 'Overtime was missed — re-preparing', admin, 'admin');
  ok('the base days are unsettled again after the void', (await st(id)) === 'voided');
  const p2 = await prep(eng, '2026-11-30');
  const r = await addOt(p2.id, [(await opts(p2.id)).days[0].attendance_id], 'Worked late 02 Nov');
  ok('re-prepared draft + overtime = 3 x 550 + 200 = 1850', Number((await sRow(p2.id)).gross_amount) === 1850 && r.mode === 'fold');
  ok('the corrected total is a normal draft that needs approval', (await st(p2.id)) === 'draft');
}

// ── PAID: original untouched; separate overtime-only top-up ─────────────────
{
  const emp = await worker(550); const eng = await engage(emp);
  const ids = await book(eng, W.slice(0, 5));
  const p = await prep(eng, '2026-11-30');
  await approve(p.id, hos2, 'head_of_sales');
  await payFully(p.id);
  ok('original is paid', (await st(p.id)) === 'paid');
  const before = JSON.stringify(await sRow(p.id));
  const linesBefore = JSON.stringify(await rowsOf(p.id));
  const o = await opts(p.id);
  ok('options: paid -> top-up with 5 eligible days', o.mode === 'topup' && o.days.length === 5);
  await throws('only admin can create the top-up', () => addOt(p.id, [ids[0]], 'x', hos1, 'head_of_sales'), /Only an admin/);
  const r = await addOt(p.id, [ids[0], ids[1], ids[2], ids[3], ids[4]], 'Overtime missed on the five full days');
  const t = await sRow(r.settlement_id);
  ok('top-up: separate draft, kind overtime_topup, linked to the original, 5 x 200 = 1000, base 0',
    r.mode === 'topup' && t.kind === 'overtime_topup' && t.topup_of === p.id && t.status === 'draft' && Number(t.gross_amount) === 1000 && Number(t.base_amount) === 0 && Number(t.overtime_amount) === 1000 && Number(t.units_included) === 5 && t.settlement_num !== (await sNum(p.id)), JSON.stringify(t));
  ok('original settlement and its lines are byte-for-byte untouched', JSON.stringify(await sRow(p.id)) === before && JSON.stringify(await rowsOf(p.id)) === linesBefore);
  ok('the five base days did not become payable again', (await val(`SELECT count(*) FROM temporary_worker_settlement_lines WHERE attendance_id = ANY($1::uuid[]) AND line_type='base' AND active`, [ids])) == 5
     && await prep(eng, '2026-11-30').then(() => false, e => /no marked, unsettled days/.test(e.message)));
  await throws('the same days cannot be topped up twice (separate top-up exists)', () => addOt(p.id, [ids[0]]), /Every chosen day/);
  await throws('a top-up cannot itself be topped up', () => addOt(r.settlement_id, [ids[0]]), /already an overtime top-up/);
  await throws('the admin who prepared the top-up cannot approve it, even with an override', () => approve(r.settlement_id, admin, 'admin', 'mine'), /added this overtime/);
  await throws('nor can the person who marked the days (pmRec) approve as PM', () => approve(r.settlement_id, pmRec, 'production_manager'), /cannot approve a settlement you prepared or whose days you marked/);
  await approve(r.settlement_id, hos2, 'head_of_sales');
  const sheet = await sheetFor([r.settlement_id]);
  await call('approve_payout_sheet', sheet, admin2, 'admin').catch(() => {});
  await exportSheet(sheet, admin2, 'admin');
  await tx({ amount: 1000, phone: await phoneOf(emp), desc: await sNum(r.settlement_id) });
  await matchSheet(sheet);
  ok('top-up goes through approval, sheet, export and match to paid', (await st(r.settlement_id)) === 'paid');
  await throws('a paid top-up is final: its lines cannot be released or changed', () => q(`UPDATE temporary_worker_settlement_lines SET active=false WHERE settlement_id=$1`, [r.settlement_id]), /Paid work is final/);
  await throws('and the days still cannot be topped up again', () => addOt(p.id, [ids[0]]), /Every chosen day/);
}

// ── A voided (unpaid) top-up releases the days so a corrected one can be made ──
{
  const emp = await worker(550); const eng = await engage(emp);
  const ids = await book(eng, W.slice(0, 3));
  const p = await prep(eng, '2026-11-30'); await approve(p.id, hos2, 'head_of_sales'); await payFully(p.id);
  const r = await addOt(p.id, [ids[0]], 'first try');
  await call('void_temporary_settlement', r.settlement_id, 'wrong day', admin, 'admin');
  const r2 = await addOt(p.id, [ids[1]], 'right day');
  ok('after voiding a draft top-up, a corrected one can be created', r2.mode === 'topup' && Number((await sRow(r2.settlement_id)).gross_amount) === 200);
  await q(`UPDATE temporary_worker_settings SET overtime_rate_kes=0`);
  try {
    const r3 = await addOt(p.id, [ids[0]], 'Rechecked the old date');
    ok('setting current rate to zero does not unset a proven historical rate', Number(r3.added) === 200);
  } finally {
    await q(`UPDATE temporary_worker_settings SET overtime_rate_kes=200`);
  }
}

// ── Voided settlements; no leaks of figures ─────────────────────────────────
{
  const { id } = await approved(3, 500);
  await call('void_temporary_settlement', id, 'test', admin, 'admin');
  ok('options: voided -> none', (await opts(id)).mode === 'none');
  await throws('a voided settlement cannot receive overtime', () => addOt(id, ['00000000-0000-0000-0000-000000000000']), /voided settlement cannot receive overtime/);
  await throws('browser roles cannot execute the new functions', async () => { await db.exec(`SET ROLE authenticated`); try { await q(`SELECT add_missed_overtime('00000000-0000-0000-0000-000000000000', '{}', 'x', gen_random_uuid(), 'admin')`); } finally { await db.exec(`RESET ROLE`); } }, /permission denied/);
}

// ── Historical proof and variable rates within one settlement ──
{
  const observed = () => val(`SELECT count(*) FROM temporary_worker_overtime_rate_history WHERE work_date IS NULL`);
  const count = Number(await observed());
  await call('set_temporary_worker_settings', { overtime_rate_kes: 400 }, admin, 'admin');
  await call('set_temporary_worker_settings', { overtime_rate_kes: 400 }, admin, 'admin');
  ok('only a real settings change appends an observation', Number(await observed()) === count + 1);
  await throws('legacy evidence needs a nonblank reference', () => evidence(W[5], 200, ' '), /reference and verifier/);
  await throws('a dated evidence record cannot be added twice', () => evidence(W[0], 500), /duplicate key/);
  await throws('rate evidence is immutable', () => q(`UPDATE temporary_worker_overtime_rate_history SET rate_kes=450 WHERE work_date=$1`, [W[0]]), /immutable/);
  for (const role of ['authenticated','service_role']) {
    await db.exec(`SET ROLE ${role}`);
    try {
      await throws(`${role} cannot invent dated evidence`, () => evidence(W[5], 999), /permission denied/);
    } finally { await db.exec('RESET ROLE'); }
  }
  const eng = await engage(await worker(550));
  const ids = await book(eng, [W[0], W[4], W[5]]);
  const p = await prep(eng, '2026-11-30');
  const before = JSON.stringify(await sRow(p.id));
  const unknown = (await opts(p.id)).days.find(d => d.work_date === W[5]);
  ok('unproved day remains visible and unselectable (null rate)', unknown?.rate_kes === null);
  await throws('one unverified day refuses the whole fold', () => addOt(p.id, [ids[0],ids[2]]), /HISTORICAL_OVERTIME_RATE_UNVERIFIED.*2026-11-07/);
  ok('rejected mixed selection does not change money or add a line', JSON.stringify(await sRow(p.id)) === before && (await rowsOf(p.id)).length === 3);
  await approve(p.id, hos2, 'head_of_sales'); await payFully(p.id);
  const paid = JSON.stringify(await sRow(p.id));
  await throws('one unverified day also refuses the whole paid top-up', () => addOt(p.id, [ids[0],ids[2]]), /HISTORICAL_OVERTIME_RATE_UNVERIFIED/);
  ok('no separate draft was created by the failed paid request', Number(await val(`SELECT count(*) FROM temporary_worker_settlements WHERE topup_of=$1`, [p.id])) === 0);
  const evidenceId = await evidence(W[5], 275, 'Fixture: revised dated overtime rate card');
  const t = await addOt(p.id, [ids[0], ids[2]]);
  const lines = await rowsOf(t.settlement_id);
  ok('paid: 200 + 275, not 2 × current 400, original row unchanged',
    Number(t.added) === 475 && lines.map(l => Number(l.overtime_amount)).join() === '200,275' &&
    String(lines[1].overtime_rate_id) === String(evidenceId) && JSON.stringify(await sRow(p.id)) === paid);
  await throws('direct top-up cannot insert a guessed rate despite valid evidence id',
    () => q(`INSERT INTO temporary_worker_settlement_lines (settlement_id,attendance_id,work_date,attendance_units,base_amount,overtime_amount,sunday_amount,line_amount,line_type,added_by,topup_reason,overtime_rate_id)
      SELECT $1,l.attendance_id,l.work_date,1,0,999,0,999,'overtime_topup',$3,'guess',h.id
      FROM temporary_worker_settlement_lines l JOIN temporary_worker_overtime_rate_history h USING (work_date)
      WHERE l.settlement_id=$2 AND l.attendance_id=$4`, [t.settlement_id,p.id,admin,ids[1]]), /HISTORICAL_OVERTIME_RATE_UNVERIFIED/);
  await call('set_temporary_worker_settings', { overtime_rate_kes: 600 }, admin, 'admin');
  ok('saved line amounts do not move with settings', (await rowsOf(t.settlement_id)).map(l => Number(l.line_amount)).join() === '200,275');
  const foldedEng = await engage(await worker(550));
  const foldedIds = await book(foldedEng, [W[0], W[4], W[5]]);
  const folded = await prep(foldedEng, '2026-11-30');
  ok('draft also sums the work-date rates rather than using the current rate', Number((await addOt(folded.id,[foldedIds[0],foldedIds[2]])).added) === 475);
}

{
  // Model a legacy draft line already present when the new insert guard was installed.
  const eng = await engage(await worker(550));
  const [first] = await book(eng, W.slice(0, 3));
  const p = await prep(eng, '2026-11-30');
  await db.exec('ALTER TABLE temporary_worker_settlement_lines DISABLE TRIGGER trg_tw_topup_rate');
  try {
    await q(`INSERT INTO temporary_worker_settlement_lines (settlement_id,attendance_id,work_date,attendance_units,base_amount,overtime_amount,sunday_amount,line_amount,line_type,added_by,topup_reason)
      VALUES ($1,$2,$3,1,0,600,0,600,'overtime_topup',$4,'Legacy line')`, [p.id,first,W[0],admin]);
  } finally { await db.exec('ALTER TABLE temporary_worker_settlement_lines ENABLE TRIGGER trg_tw_topup_rate'); }
  await throws('a legacy unverified draft is blocked from approval', () => approve(p.id), /HISTORICAL_OVERTIME_RATE_UNVERIFIED/);
  await call('void_temporary_settlement', p.id, 'Rebuild with verified rates', admin, 'admin');
  ok('an unverified draft can still be voided and rebuilt', await st(p.id) === 'voided');
}

// Simulated history for the automatic path. Nairobi midnight is 21:00 UTC.
await q(`INSERT INTO temporary_worker_overtime_rate_history(recorded_at,rate_kes) VALUES
  ('2026-11-08T21:00:00Z',215), ('2026-11-09T21:00:00Z',240),
  ('2026-11-11T08:00:00Z',260), ('2026-11-11T21:00:00Z',0)`);
const checkRate = day => val(`SELECT rate_kes FROM tw_overtime_rate_for_date($1)`,[day]);
ok('rate observations respect Nairobi midnight', Number(await checkRate(W[6])) === 215 && Number(await checkRate(W[7])) === 240);
ok('a mid-day change cannot be certified as a single daily rate', await checkRate(W[8]) === null);
ok('disabled-rate days have no payable overtime rate', await checkRate(W[9]) === null);
await throws('manual evidence cannot override a tracked work date', () => evidence(W[8], 240), /cannot overwrite or contradict/);
const beforeRerun = Number(await val(`SELECT count(*) FROM temporary_worker_overtime_rate_history`));
ok('verified-rate migration re-runs without changing data', await db.exec(mig('temporary_workers_overtime_topup_rates.sql')).then(async () =>
  Number(await val(`SELECT count(*) FROM temporary_worker_overtime_rate_history`)) === beforeRerun, e => { console.log(e.message); return false; }));
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
