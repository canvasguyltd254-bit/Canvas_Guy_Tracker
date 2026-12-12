// Route-level test: account statement preview/CSV/PDF + saved groups. Bundles the REAL routes with esbuild,
// fake in-memory service client. Ad-hoc harness, not part of `npm test`.
//   mkdir -p /tmp/rt && cd /tmp/rt && npm init -y && npm i esbuild
//   REPO=/path/to/canvas-guy-tracker node supabase/tests/account_statement_routes.harness.mjs
import { createRequire } from 'node:module';
import { writeFileSync, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
const REPO = process.env.REPO || process.cwd();
const require = createRequire('/tmp/rt/');
const esbuild = require('esbuild');
mkdirSync('/tmp/rt/out', { recursive: true });
writeFileSync('/tmp/rt/nextStub.js', `export class NextResponse extends Response { static json(body, init = {}) { return new Response(JSON.stringify(body), { status: init.status || 200, headers: { 'content-type': 'application/json' } }); } }`);
writeFileSync('/tmp/rt/apiAuthStub.js', `
export const getAuthContext = async () => globalThis.__ctx;
export const requireRole = (user, role, roles) => (roles.includes(role) ? null : new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 }));
export const serviceClient = new Proxy({}, { get: (_, k) => globalThis.__svc[k] });
`);
const routes = {
  preview: 'app/api/reports/account-statement/route.js',
  csv: 'app/api/reports/account-statement/csv/route.js',
  pdf: 'app/api/reports/account-statement/pdf/route.js',
  receipts: 'app/api/receipts/route.js',
  groups: 'app/api/reports/statement-groups/route.js',
  groupOne: 'app/api/reports/statement-groups/[id]/route.js',
};
for (const [name, rel] of Object.entries(routes)) {
  await esbuild.build({
    entryPoints: [path.join(REPO, rel)], bundle: true, platform: 'node', format: 'cjs', outfile: `/tmp/rt/out/s_${name}.cjs`,
    logLevel: 'error', nodePaths: [path.join(REPO, 'node_modules')],
    plugins: [{ name: 'alias', setup(b) {
      b.onResolve({ filter: /^next\/server$/ }, () => ({ path: '/tmp/rt/nextStub.js' }));
      b.onResolve({ filter: /^@\/shared\/lib\/api-auth$/ }, () => ({ path: '/tmp/rt/apiAuthStub.js' }));
      b.onResolve({ filter: /^@\// }, a => { const base = path.join(REPO, a.path.slice(2)); for (const ext of ['', '.js', '/index.js']) { try { if (statSync(base + ext).isFile()) return { path: base + ext }; } catch {} } });
    } }],
  });
}
const R = Object.fromEntries(Object.keys(routes).map(n => [n, require(`/tmp/rt/out/s_${n}.cjs`)]));

let pass = 0, fail = 0;
const ok = (n, c, x = '') => { c ? pass++ : fail++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${c ? '' : '  ' + x}`); };

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', X = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const today = new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10);
const tables = {
  customers: [{ id: A, name: 'KNP A', opening_balance: 0, opening_balance_date: null }, { id: B, name: 'KNP B', opening_balance: 0, opening_balance_date: null }],
  orders: [
    { id: 'o1', customer_id: A, order_num: 'ORD-1', status: 'Delivered', suspended_at: null, invoice_number: 'INV-1', invoice_issued_at: '2026-01-10T08:00:00Z', payment_terms: 'net_30', payment_due_date: '2026-02-09', total_value: 1000, created_at: '2026-01-05T08:00:00Z' },
    { id: 'o2', customer_id: B, order_num: 'ORD-2', status: 'Delivered', suspended_at: null, invoice_number: 'INV-2', invoice_issued_at: '2026-01-12T08:00:00Z', payment_terms: 'net_30', payment_due_date: '2026-02-11', total_value: 500, created_at: '2026-01-06T08:00:00Z' },
  ],
  order_payments: [{ id: 'p1', order_id: 'o1', amount: 400, description: 'M-Pesa ABC', payment_date: '2026-01-20', payment_method: 'M-Pesa', banked_date: null, reversed_at: null }],
  order_invoice_corrections: [], order_items: [], order_lifecycle_audit: [],
};
let failTable = null;
let readError = { message: 'boom' };
const fakeFrom = t => {
  const q = { rows: null, filt: [], _from: 0, _to: 1e9 };
  const api = {
    select() { return api; }, order() { return api; },
    in(col, vals) { q.filt.push(r => vals.includes(r[col])); return api; },
    range(a, b) { q._from = a; q._to = b; return api; },
    then(res, rej) {
      if (failTable === t) return Promise.resolve({ data: null, error: readError }).then(res, rej);
      const rows = (tables[t] || []).filter(r => q.filt.every(f => f(r))).slice(q._from, q._to + 1);
      return Promise.resolve({ data: rows, error: null }).then(res, rej);
    },
  };
  return api;
};
const groupRows = [];
globalThis.__svc = {
  from: t => (t === 'statement_groups' ? {
    select() { return { order: async () => ({ data: [{ id: 'g1', name: 'KNP', created_by_name: 'A', updated_at: 'x', statement_group_members: [{ customer_id: B, customers: { id: B, name: 'KNP B' } }, { customer_id: A, customers: { id: A, name: 'KNP A' } }] }], error: null }) }; },
    delete() { return { eq: async (c, v) => { groupRows.push(['del', v]); return { error: null }; } }; },
  } : fakeFrom(t)),
  rpc: async (fn, args) => { groupRows.push([fn, args]); return args.p_name === 'dup' ? { data: null, error: { message: 'duplicate key value violates unique constraint "uq_statement_groups_name"' } } : { data: 'g-new', error: null }; },
};
const req = (url, init) => new Request('http://x' + url, init);
const ctx = role => { globalThis.__ctx = { user: { id: 'u1' }, role, displayName: 'Tester' }; };
const j = async r => ({ s: r.status, b: await r.json().catch(() => ({})) });

// roles
for (const role of ['production_manager', 'sales_rep', 'payroll_employee', 'accountant']) {
  ctx(role);
  ok(`${role}: preview 403`, (await R.preview.GET(req(`/api/reports/account-statement?customerIds=${A}`))).status === 403);
  ok(`${role}: csv 403`, (await R.csv.GET(req(`/api/reports/account-statement/csv?customerIds=${A}`))).status === 403);
  ok(`${role}: pdf 403`, (await R.pdf.GET(req(`/api/reports/account-statement/pdf?customerIds=${A}`))).status === 403);
  ok(`${role}: groups 403`, (await R.groups.GET()).status === 403);
}
// happy path, both finance roles
for (const role of ['admin', 'head_of_sales']) {
  ctx(role);
  const { s, b } = await j(await R.preview.GET(req(`/api/reports/account-statement?customerIds=${A},${B}&scope=outstanding`)));
  ok(`${role}: preview 200`, s === 200 && b.success);
  ok(`${role}: totals 1500 billed, 400 settled, 1100 outstanding`, b.data.totals.billed === 1500 && b.data.totals.settled === 400 && b.data.totals.outstanding === 1100, JSON.stringify(b.data?.totals));
  ok(`${role}: company subtotals add to combined`, b.data.companies.reduce((a, c) => a + c.outstanding, 0) === b.data.totals.outstanding);
  ok(`${role}: drill total equals figure`, b.data.drill.outstanding.total === b.data.totals.outstanding && b.data.drill.settled.total === 400 && b.data.drill.billed.count === 2);
}
ctx('admin');
{
  const q = `customerIds=${A},${B}`;
  const { b } = await j(await R.preview.GET(req(`/api/reports/account-statement?${q}`)));
  const download = kind => R[kind].GET(req(`/api/reports/account-statement/${kind}?${q}&version=${b.data.version}`));
  const csv = await (await download('csv')).text();
  ok('csv includes both invoices and the combined figures', csv.includes('INV-1') && csv.includes('INV-2') && csv.includes('1100.00'), csv.slice(0, 300));
  const pdf = await download('pdf');
  ok('PDF route runs the actual renderer', pdf.status === 200 && (await pdf.text()).startsWith('%PDF-'));
  tables.order_payments[0].amount += 100;
  ok('changed value rejects the old CSV and PDF preview', (await download('csv')).status === 409 && (await download('pdf')).status === 409);
  tables.order_payments[0].amount -= 100;
  ok('export without reviewing a preview rejects', (await R.csv.GET(req(`/api/reports/account-statement/csv?${q}`))).status === 409);
}
// validation
ok('missing companies 400', (await R.preview.GET(req('/api/reports/account-statement'))).status === 400);
ok('bad id 400', (await R.preview.GET(req('/api/reports/account-statement?customerIds=nope'))).status === 400);
ok('future cutoff 400', (await R.preview.GET(req(`/api/reports/account-statement?customerIds=${A}&asAt=2999-01-01`))).status === 400);
ok('bad scope 400', (await R.preview.GET(req(`/api/reports/account-statement?customerIds=${A}&scope=x`))).status === 400);
ok('unknown company 404', (await R.preview.GET(req(`/api/reports/account-statement?customerIds=${X}`))).status === 404);
// fail closed
for (const t of ['orders', 'order_payments', 'customers']) {
  failTable = t;
  const r = await R.preview.GET(req(`/api/reports/account-statement?customerIds=${A}`));
  const c = await R.csv.GET(req(`/api/reports/account-statement/csv?customerIds=${A}`));
  failTable = null;
  ok(`failed ${t} read => 500, no statement`, r.status === 500 && c.status === 500 && !(await r.clone().json()).data);
}
{
  const q = `customerIds=${A}&asAt=2026-02-01`;
  failTable = 'order_invoice_corrections';
  readError = { code: '42501', message: 'permission denied for table order_invoice_corrections' };
  ok('permission failure on corrections fails closed', (await R.preview.GET(req(`/api/reports/account-statement?${q}`))).status === 500);
  readError = { code: '42P01', message: 'relation public.order_invoice_corrections does not exist' };
  const { b } = await j(await R.preview.GET(req(`/api/reports/account-statement?${q}`)));
  ok('missing corrections table permits only a provisional preview', b.data?.provisional && b.data.notes.some(n => n.code === 'corrections_unavailable'));
  ok('provisional preview cannot export CSV or PDF',
    (await R.csv.GET(req(`/api/reports/account-statement/csv?${q}&version=${b.data.version}`))).status === 409
    && (await R.pdf.GET(req(`/api/reports/account-statement/pdf?${q}&version=${b.data.version}`))).status === 409);
  failTable = null;
  readError = { message: 'boom' };
}
{
  const { suspended_at } = tables.orders[0];
  tables.orders[0].suspended_at = '2026-02-10T08:00:00Z';
  tables.order_lifecycle_audit.push({ id: 'event1', entity_type: 'order', entity_id: 'o1', action: 'suspended', created_at: tables.orders[0].suspended_at });
  const before = await j(await R.preview.GET(req(`/api/reports/account-statement?customerIds=${A}&asAt=2026-02-01`)));
  const after = await j(await R.preview.GET(req(`/api/reports/account-statement?customerIds=${A}&asAt=2026-02-11`)));
  ok('historical route loads dated suspension evidence', before.b.data?.totals.outstanding === 600 && after.b.data?.totals.outstanding === 0);
  tables.orders[0].suspended_at = suspended_at;
  tables.order_lifecycle_audit.pop();
}
// Historical receipt totals and the displayed portions have the same Nairobi cutoff.
{
  const first = tables.order_payments[0], receiptId = 'r1';
  first.receipt_id = receiptId;
  tables.payment_receipts = [{ id: receiptId, received_on: '2026-01-20', reference: 'Grouped receipt' }];
  tables.order_payments.push(
    { ...first, id: 'other-company', order_id: 'o2', amount: 80, reversed_at: '2026-02-04T21:00:00Z' },
    { ...first, id: 'earlier-reversal', amount: 5, reversed_at: '2026-02-04T20:59:59Z' },
    { ...first, id: 'future-payment', amount: 2, payment_date: '2026-02-06' },
  );
  try {
    // Query both companies, then just the first: excluded-company payments
    // still count toward the original receipt if not reversed at the cutoff.
    const allBefore = await j(await R.preview.GET(req(`/api/reports/account-statement?customerIds=${A},${B}&asAt=2026-02-04&scope=all`)));
    const scoped = await j(await R.preview.GET(req(`/api/reports/account-statement?customerIds=${A}&asAt=2026-02-04&scope=all`)));
    const allAfter = await j(await R.preview.GET(req(`/api/reports/account-statement?customerIds=${A},${B}&asAt=2026-02-05&scope=all`)));
    const before = allBefore.b.data?.receipts[0], partial = scoped.b.data?.receipts[0], after = allAfter.b.data?.receipts[0];
    ok('receipt as at 4 Feb: includes a later reversal, excludes reversal before cutoff and future payments',
      before?.total === 480 && before.amount === 480 && before.partial === false && before.reversedAfterCutoff, JSON.stringify(before));
    ok('receipt total includes allocations on the other company at the same cutoff',
      partial?.amount === 400 && partial.total === 480 && partial.partial === true, JSON.stringify(partial));
    ok('receipt as at 5 Feb: the midnight Nairobi reversal now reduces both totals',
      after?.amount === 400 && after.total === 400 && after.partial === false, JSON.stringify(after));
  } finally {
    delete first.receipt_id;
    delete tables.payment_receipts;
    tables.order_payments.length = 1;
  }
}
// Recording routes preserve the request key and post the same underlying rows on replay.
{
  const calls = [], oldRpc = globalThis.__svc.rpc;
  let replayed = false, refusal = null;
  globalThis.__svc.rpc = async (name, args) => {
    calls.push([name, args]);
    if (name === 'record_payment_receipt') return refusal
      ? { data: null, error: { code: 'P0001', message: refusal + ': Conflict' } }
      : { data: { receipt_id: 'receipt-fixture', payment_ids: ['p1'], replayed }, error: null };
    return { data: 'posted', error: null };
  };
  const body = { request_id: X, received_on: today, method: 'cash', reference: 'Fixture', allocations: [{ order_id: A, amount: 100 }] };
  const post = changes => R.receipts.POST(req('/api/receipts', { method:'POST', body:JSON.stringify({ ...body, ...changes }) }));
  try {
    ok('missing receipt submission key fails before the database', (await post({ request_id: undefined })).status === 400 && calls.length === 0);
    const created = await j(await post({}));
    replayed = true;
    const retry = await j(await post({}));
    ok('receipt returns 201 for creation and 200 for a replay of the same result',
      created.s === 201 && retry.s === 200 && retry.b.data?.replayed && retry.b.data.receipt_id === created.b.data?.receipt_id);
    ok('receipt route forwards the stable key and posts the same payment IDs through the idempotent posting RPC',
      calls.length === 4 && calls[0][1].p_request_id === X && calls[2][1].p_request_id === X &&
      calls[1][0] === 'post_customer_payment' && calls[1][1].p_payment_id === calls[3][1].p_payment_id);
    for (const code of ['RECEIPT_REQUEST_CONFLICT', 'RECEIPT_BALANCE_CHANGED']) {
      refusal = code;
      const result = await j(await post({}));
      ok(`receipt rejects ${code} with 409 and does not post`, result.s === 409 && result.b.code === code && calls.at(-1)[0] === 'record_payment_receipt');
    }
  } finally { globalThis.__svc.rpc = oldRpc; }
}
// groups
{
  const g = await j(await R.groups.GET());
  ok('groups list sorted members', g.s === 200 && g.b.groups[0].customers[0].name === 'KNP A');
  const post = body => R.groups.POST(req('/api/reports/statement-groups', { method: 'POST', body: JSON.stringify(body) }));
  ok('create ok 201', (await post({ name: 'New', customerIds: [A, B] })).status === 201);
  ok('create bad name 400', (await post({ name: 'x', customerIds: [A] })).status === 400);
  ok('create no members 400', (await post({ name: 'Okay', customerIds: [] })).status === 400);
  ok('create bad uuid 400', (await post({ name: 'Okay', customerIds: ['zzz'] })).status === 400);
  ok('create duplicate name 409', (await post({ name: 'dup', customerIds: [A] })).status === 409);
  const put = await R.groupOne.PUT(req('/x', { method: 'PUT', body: JSON.stringify({ name: 'Renamed', customerIds: [A] }) }), { params: Promise.resolve({ id: 'g1' }) });
  ok('update ok', put.status === 200 && groupRows.some(r => r[0] === 'save_statement_group' && r[1].p_group_id === 'g1'));
  ok('delete ok', (await R.groupOne.DELETE(req('/x', { method: 'DELETE' }), { params: Promise.resolve({ id: 'g1' }) })).status === 200);
  ctx('sales_rep');
  ok('delete 403 for other roles', (await R.groupOne.DELETE(req('/x', { method: 'DELETE' }), { params: Promise.resolve({ id: 'g1' }) })).status === 403);
}
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
