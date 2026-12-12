// Database tests for payment_receipts.sql (one receipt applied across several orders). Minimal stubs for auth.users, orders, order_payments.
//   PGLITE_DIR=/tmp/pg node supabase/tests/payment_receipts.pglite.mjs
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
const require = createRequire((process.env.PGLITE_DIR || '/tmp/pg') + '/');
const { PGlite } = require('@electric-sql/pglite');
const here = dirname(fileURLToPath(import.meta.url));
const db = new PGlite();
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { c ? pass++ : fail++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${c ? '' : '  ' + x}`); };
const throws = async (n, fn, re) => { try { await fn(); ok(n, false, 'did not throw'); } catch (e) { ok(n, re.test(e.message), e.message); } };
const q = (s, p) => db.query(s, p); const one = async (s, p) => (await q(s, p)).rows[0];
const call = async (name, ...a) => (await one(`SELECT ${name}(${a.map((_, i) => '$' + (i + 1)).join(',')}) AS r`, a)).r;
const mig = () => readFileSync(join(here, '../migrations/payment_receipts.sql'), 'utf8');

await db.exec(`
  CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
  CREATE SCHEMA auth; CREATE TABLE auth.users (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
  CREATE TABLE orders (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), suspended_at timestamptz, status text DEFAULT 'Delivered',
    invoice_number text DEFAULT 'INV-TEST', total_value numeric(12,2) NOT NULL DEFAULT 1000000,
    invoice_issued_at timestamptz, created_at timestamptz DEFAULT now());
  CREATE TABLE order_payments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), order_id uuid REFERENCES orders(id) ON DELETE CASCADE, amount numeric(12,2) NOT NULL, description text NOT NULL,
    payment_date date NOT NULL DEFAULT current_date, created_at timestamptz DEFAULT now(), created_by uuid, payment_method text, banked_date date, reversed_at timestamptz);
`);
await db.exec(mig());
ok('migration applies', true);
ok('migration re-runs cleanly', await db.exec(mig()).then(() => true, e => (console.log(e.message), false)));

const user = (await one(`INSERT INTO auth.users DEFAULT VALUES RETURNING id`)).id;
const order = async (susp = false) => (await one(`INSERT INTO orders (suspended_at) VALUES ($1) RETURNING id`, [susp ? new Date().toISOString() : null])).id;
const o1 = await order(), o2 = await order(), o3 = await order(), oS = await order(true);
const alloc = (...p) => JSON.stringify(p.map(([order_id, amount]) => ({ order_id, amount })));
const rec = (o = {}) => call('record_payment_receipt', o.date ?? '2026-12-03', o.method === undefined ? 'cash' : o.method, o.banked ?? '2026-12-04', o.ref ?? 'Cash pick up', o.note ?? null, o.alloc, o.actor ?? user, o.role ?? 'head_of_sales', o.key === undefined ? randomUUID() : o.key);
const day = d => new Date(d).toISOString().slice(0, 10);

const r = await rec({ alloc: alloc([o1, 120800], [o2, 112790], [o3, 266410]) });
ok('one receipt, three payment rows, total 500,000', r.lines === 3 && Number(r.total) === 500000 && r.payment_ids.length === 3);
const rows = (await q(`SELECT * FROM order_payments WHERE receipt_id=$1 ORDER BY amount`, [r.receipt_id])).rows;
ok('each row keeps its own order, amount, date, method, banked date and reference', rows.length === 3 && rows.every(x => day(x.payment_date) === '2026-12-03' && x.payment_method === 'cash' && day(x.banked_date) === '2026-12-04' && x.description === 'Cash pick up' && x.created_by === user));
ok('the total is the sum of the linked rows', Number((await one(`SELECT sum(amount) s FROM order_payments WHERE receipt_id=$1`, [r.receipt_id])).s) === 500000);
const before = Number((await one(`SELECT count(*) c FROM order_payments`)).c);
await throws('all-or-nothing: one bad line writes nothing', () => rec({ alloc: alloc([o1, 100], [o2, -5]) }), /positive amount/);
await throws('unknown order refused', () => rec({ alloc: alloc([o1, 100], ['00000000-0000-4000-8000-000000000000', 5]) }), /Order not found/);
ok('nothing was written by the refusals', Number((await one(`SELECT count(*) c FROM order_payments`)).c) === before && Number((await one(`SELECT count(*) c FROM payment_receipts`)).c) === 1);
await throws('suspended order refused', () => rec({ alloc: alloc([oS, 100]) }), /ORDER_SUSPENDED/);
await throws('the same order twice refused', () => rec({ alloc: alloc([o1, 100], [o1, 50]) }), /only once/);
await throws('more than 2 decimals refused', () => rec({ alloc: alloc([o1, 10.555]) }), /2 decimals/);
await throws('future date refused', () => rec({ date: '2099-01-01', alloc: alloc([o1, 100]) }), /future/);
await throws('method required', () => rec({ method: null, alloc: alloc([o1, 100]) }), /how it was paid/);
await throws('unknown method refused', () => rec({ method: 'barter', alloc: alloc([o1, 100]) }), /how it was paid/);
await throws('banked before received refused', () => rec({ banked: '2026-12-01', alloc: alloc([o1, 100]) }), /banked date cannot be before/);
await throws('reference required', () => rec({ ref: '  ', alloc: alloc([o1, 100]) }), /reference is required/);
await throws('empty allocation refused', () => rec({ alloc: '[]' }), /at least one order/);
await throws('not a list refused', () => rec({ alloc: '{}' }), /must be a list/);
await throws('production staff cannot record', () => rec({ role: 'production_staff', alloc: alloc([o1, 100]) }), /Not allowed/);
await throws('a submission key is required even at the database boundary', () => rec({ key: null, alloc: alloc([o1, 100]) }), /submission ID/);

await throws('cannot attach a receipt_id by direct insert', () => q(`INSERT INTO order_payments (order_id, amount, description, receipt_id) VALUES ($1, 1, 'x', $2)`, [o1, r.receipt_id]), /RECEIPT_LOCKED/);
await throws('cannot move a payment out of its receipt', () => q(`UPDATE order_payments SET receipt_id=NULL WHERE id=$1`, [r.payment_ids[0]]), /cannot be moved out/);
const lone = (await one(`INSERT INTO order_payments (order_id, amount, description, payment_method) VALUES ($1, 10, 'lone', 'cash') RETURNING id`, [o1])).id;
await throws('cannot attach an existing payment to a receipt by hand', () => q(`UPDATE order_payments SET receipt_id=$1 WHERE id=$2`, [r.receipt_id, lone]), /receipt workflow/);
ok('ordinary updates to a receipt row (e.g. banked date) still work', await q(`UPDATE order_payments SET banked_date='2026-12-05' WHERE id=$1`, [r.payment_ids[0]]).then(() => true, () => false));

const mk = async (o, amt, date = '2026-12-03', method = 'cash') => (await one(`INSERT INTO order_payments (order_id, amount, description, payment_date, payment_method) VALUES ($1,$2,'Cash pick up',$3,$4) RETURNING id`, [o, amt, date, method])).id;
const g1 = await mk(o1, 120800), g2 = await mk(o2, 112790), g3 = await mk(o3, 266410);
const grp = (ids, o = {}) => call('group_payments_as_receipt', `{${ids.join(',')}}`, o.ref ?? 'Cash pick up', null, user, o.role ?? 'admin');
await throws('only admin or head of sales may group', () => grp([g1, g2], { role: 'sales' }), /Not allowed/);
await throws('at least two payments', () => grp([g1]), /at least two/);
const other = await mk(o1, 5, '2026-12-04'); const bank = await mk(o2, 5, '2026-12-03', 'bank');
await throws('different dates refused', () => grp([g1, other]), /same date/);
await throws('different methods refused', () => grp([g1, bank]), /same payment method/);
await throws('payments already in a receipt refused', () => grp([g1, r.payment_ids[0]]), /already belongs/);
await q(`UPDATE order_payments SET reversed_at=now() WHERE id=$1`, [g3]);
await throws('a reversed payment refused', () => grp([g1, g3]), /reversed/);
await q(`UPDATE order_payments SET reversed_at=NULL WHERE id=$1`, [g3]);
await throws('unknown payment refused', () => grp([g1, '00000000-0000-4000-8000-000000000000']), /not found/);
const gr = await grp([g1, g2, g3]);
ok('three existing payments become one receipt of 500,000', Number(gr.total) === 500000 && (await q(`SELECT 1 FROM order_payments WHERE receipt_id=$1`, [gr.receipt_id])).rows.length === 3);
ok('received_on comes from the payments', (await one(`SELECT received_on::text d FROM payment_receipts WHERE id=$1`, [gr.receipt_id])).d === '2026-12-03');
await throws('grouping twice refused', () => grp([g1, g2]), /already belongs/);

ok('browser roles cannot read or write receipts', (await one(`SELECT has_table_privilege('authenticated','payment_receipts','SELECT') a`)).a === false);
await throws('browser roles cannot execute the functions', async () => { await db.exec(`SET ROLE authenticated`); try { await q(`SELECT record_payment_receipt('2026-12-03','cash',NULL,'x',NULL,'[]',gen_random_uuid(),'admin',gen_random_uuid())`); } finally { await db.exec(`RESET ROLE`); } }, /permission denied/);
ok('the unsafe pre-idempotency overload is not callable',
  (await one(`SELECT to_regprocedure('public.record_payment_receipt(date,text,date,text,text,jsonb,uuid,text)') f`)).f === null);

const a = await order(), b = await order(), c = await order(), key = randomUUID();
await q(`UPDATE orders SET total_value=100 WHERE id=ANY($1::uuid[])`, [[a,b,c]]);
const first = await rec({ key, alloc: alloc([a,100],[b,50]) });
const repeat = await rec({ key, alloc: alloc([b,50],[a,100]), ref: '  Cash pick up  ' });
ok('same request (same allocations, reordered) returns original receipt and payment IDs after the invoice is settled',
  !first.replayed && repeat.replayed && repeat.receipt_id === first.receipt_id && JSON.stringify(repeat.payment_ids) === JSON.stringify(first.payment_ids));
ok('retry creates no extra payment rows', Number((await one(`SELECT count(*) n FROM order_payments WHERE order_id=ANY($1::uuid[])`, [[a,b]])).n) === 2);
await throws('reusing a key with edited details is a conflict', () => rec({ key, alloc: alloc([a,99],[b,50]) }), /RECEIPT_REQUEST_CONFLICT/);
await throws('another actor cannot receive the original receipt by reusing its key',
  () => rec({ key, actor: randomUUID(), alloc: alloc([a,100],[b,50]) }), /RECEIPT_REQUEST_CONFLICT/);
const failedKey = randomUUID();
await throws('balance is checked against current unreversed amounts, including receipts not on the preview',
  () => rec({ key: failedKey, alloc: alloc([c,25],[b,50.01]) }), /RECEIPT_BALANCE_CHANGED/);
ok('one insufficient balance rolls back both the request header and all allocations',
  (await one(`SELECT count(*) n FROM payment_receipts WHERE request_id=$1`, [failedKey])).n == 0 &&
  (await one(`SELECT count(*) n FROM order_payments WHERE order_id=$1`, [c])).n == 0);
await q(`UPDATE order_payments SET reversed_at=now() WHERE receipt_id=$1 AND order_id=$2`, [first.receipt_id,b]);
const corrected = await rec({ key: failedKey, alloc: alloc([c,25],[b,50.01]) });
ok('reversed payments do not eat invoice balance and a failed submission can safely retry', Number(corrected.total) === 75.01);
await q(`UPDATE orders SET status='Cancelled' WHERE id=$1`, [c]);
await throws('canceled invoice cannot receive a new receipt', () => rec({alloc:alloc([c,1])}), /RECEIPT_INVOICE_UNAVAILABLE/);
await q(`UPDATE orders SET invoice_number=NULL, status='Delivered' WHERE id=$1`, [c]);
await throws('uninvoiced order cannot receive a statement receipt', () => rec({alloc:alloc([c,1])}), /RECEIPT_INVOICE_UNAVAILABLE/);
await q(`UPDATE orders SET invoice_number='INV-FUTURE', invoice_issued_at=now()+interval '2 days' WHERE id=$1`, [c]);
await throws('future-issued invoice cannot receive a statement receipt', () => rec({alloc:alloc([c,1])}), /RECEIPT_INVOICE_UNAVAILABLE/);

// A database which received the earlier migration must not keep serving the
// unprotected overload after upgrading, and existing receipts must survive.
await db.exec(`CREATE FUNCTION public.record_payment_receipt(date,text,date,text,text,jsonb,uuid,text)
  RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb $$;`);
await db.exec(mig());
ok('applying the updated migration removes a previously installed overload',
  (await one(`SELECT to_regprocedure('public.record_payment_receipt(date,text,date,text,text,jsonb,uuid,text)') f`)).f === null);
ok('reapplying preserves original results and historical group memberships',
  (await rec({ key, alloc: alloc([b,50],[a,100]) })).receipt_id === first.receipt_id &&
  Number((await one(`SELECT count(*) n FROM order_payments WHERE receipt_id=$1`, [gr.receipt_id])).n) === 3);
ok('service role may execute the keyed function',
  (await one(`SELECT has_function_privilege('service_role','public.record_payment_receipt(date,text,date,text,text,jsonb,uuid,text,uuid)','EXECUTE') ok`)).ok);
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
