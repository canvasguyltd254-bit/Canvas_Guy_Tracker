import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAccountStatement, statementToCsv, nairobiDay, scopeText, STATEMENT_CSV_HEADER } from '../reports/accountStatement.js';

const KNP = { id: 'c-knp', name: 'KNP Tower Limited' };
const JW = { id: 'c-jw', name: 'JW Marriot Apartments' };
const AS_AT = '2026-11-28';

const ord = (id, customer_id, invoice_number, order_num, total, issued, due, extra = {}) => ({
  id, customer_id, invoice_number, order_num, total_value: total, status: 'Delivered',
  invoice_issued_at: `${issued}T09:00:00+03:00`, payment_due_date: due, payment_terms: '30_day', created_at: `${issued}T08:00:00+03:00`, ...extra,
});
const pay = (id, order_id, amount, payment_date, description, extra = {}) => ({ id, order_id, amount, payment_date, description, payment_method: 'Cash', reversed_at: null, ...extra });

// The KNP sample statement (one account, two billed companies)
const sample = () => ({
  customers: [KNP, JW],
  orders: [
    ord('o64', KNP.id, 'INV-2026-0064', 'ORD-132', 2098080, '2026-11-02', '2026-12-02'),
    ord('o66', KNP.id, 'INV-2026-0066', 'ORD-134', 90000, '2026-11-05', null, { payment_terms: 'cash_before' }),
    ord('o76', JW.id, 'INV-2026-0076', 'ORD-144', 112790, '2026-11-23', '2027-01-22', { payment_terms: '60_day' }),
    ord('o80', KNP.id, 'INV-2026-0080', 'ORD-148', 1573560, '2026-11-28', '2026-12-28'),
  ],
  payments: [
    pay('p1', 'o64', 1000000, '2026-11-02', 'Deposit'),
    pay('p2', 'o66', 90000, '2026-11-05', 'M-Pesa, full payment', { payment_method: 'M-Pesa' }),
    pay('p3', 'o64', 500000, '2026-11-20', 'Cash payment'),
    pay('p4', 'o64', 500000, '2026-11-28', 'Wood pick-up, 3,125 BF', { payment_method: 'Other' }),
  ],
  items: [{ order_id: 'o64', category: 'Mirrors', quantity: 372 }],
  asAt: AS_AT, today: AS_AT, scope: 'all',
});

test('KNP sample reproduces: billed 3,874,430 / settled 2,090,000 / outstanding 1,784,430', () => {
  const s = buildAccountStatement(sample());
  assert.equal(s.totals.billed, 3874430);
  assert.equal(s.totals.settled, 2090000);
  assert.equal(s.totals.outstanding, 1784430);
  assert.equal(s.totals.invoiceCount, 4);
  assert.equal(s.totals.credit, 0);
});

test('company subtotals add up to the combined total, per figure', () => {
  const s = buildAccountStatement(sample());
  const by = Object.fromEntries(s.companies.map(c => [c.name, c]));
  assert.equal(by['KNP Tower Limited'].billed, 2098080 + 90000 + 1573560);
  assert.equal(by['KNP Tower Limited'].outstanding, 98080 + 1573560);
  assert.equal(by['JW Marriot Apartments'].outstanding, 112790);
  for (const f of ['billed', 'settled', 'outstanding']) {
    assert.equal(Math.round(s.companies.reduce((t, c) => t + c[f] * 100, 0)), Math.round(s.totals[f] * 100), f);
  }
});

test('drill: settled lists the four payment records with company, date, reference and invoice, summing to the figure', () => {
  const s = buildAccountStatement(sample());
  const d = s.drill.settled;
  assert.equal(d.count, 4);
  assert.equal(d.total, 2090000);
  assert.deepEqual(d.rows.map(r => r.amount).sort((a, b) => a - b), [90000, 500000, 500000, 1000000]);
  const wood = d.rows.find(r => /Wood/.test(r.reference));
  assert.equal(wood.company, 'KNP Tower Limited');
  assert.equal(wood.invoice_number, 'INV-2026-0064');
  assert.equal(wood.date, '2026-11-28');
  assert.ok(d.rows.every(r => r.company && r.date && r.invoice_number && r.orderId));
});

test('drill: outstanding lists unpaid balances with subtotals by company', () => {
  const s = buildAccountStatement(sample());
  const d = s.drill.outstanding;
  assert.equal(d.total, 1784430);
  assert.deepEqual(d.rows.map(r => [r.invoice_number, r.amount]).sort(), [['INV-2026-0064', 98080], ['INV-2026-0076', 112790], ['INV-2026-0080', 1573560]]);
  const g = Object.fromEntries(d.groups.map(x => [x.label, x.total]));
  assert.deepEqual(g, { 'KNP Tower Limited': 1671640, 'JW Marriot Apartments': 112790 });
  assert.ok(d.rows.every(r => r.orderId), 'every row links to an invoice');
});

test('every figure has a drill entry whose records add up exactly (company and ageing figures too)', () => {
  const s = buildAccountStatement(sample());
  const ids = ['billed', 'settled', 'outstanding', 'credit', 'opening', 'allTime:billed', 'allTime:settled', 'allTime:outstanding',
    ...s.companies.flatMap(c => [c.drill.billed, c.drill.settled, c.drill.outstanding]), ...s.ageing.map(a => a.drill)];
  for (const id of ids) {
    assert.ok(s.drill[id], id);
    const cents = Math.round(s.drill[id].rows.reduce((t, r) => t + Math.round(r.amount * 100), 0));
    assert.equal(cents, Math.round(s.drill[id].total * 100), id);
  }
  assert.equal(s.drill.billed.total, s.totals.billed);
  assert.equal(s.drill['company:c-jw:outstanding'].total, 112790);
});

test('scope "outstanding only" hides settled invoices from the register but the all-time line still shows them', () => {
  const s = buildAccountStatement({ ...sample(), scope: 'outstanding' });
  assert.equal(s.invoices.length, 3);
  assert.ok(!s.invoices.some(i => i.invoice_number === 'INV-2026-0066'));
  assert.equal(s.totals.billed, 3874430 - 90000);
  assert.equal(s.totals.outstanding, 1784430);
  assert.equal(s.settledEarlier.count, 1);
  assert.equal(s.settledEarlier.billed, 90000);
  assert.equal(s.allTime.billed, 3874430);
  assert.equal(s.allTime.settled, 2090000);
  assert.equal(s.drill.settledEarlier.total, 90000);
  assert.equal(s.payments.length, 3, 'payments table follows the scope');
});

test('ageing buckets reconcile to outstanding and put undated invoices in their own bucket', () => {
  const o = sample();
  o.orders[0] = ord('o64', KNP.id, 'INV-2026-0064', 'ORD-132', 2098080, '2026-11-02', null);   // no due date
  const s = buildAccountStatement(o);
  const total = s.ageing.reduce((t, a) => t + Math.round(a.amount * 100), 0);
  assert.equal(total, Math.round(s.totals.outstanding * 100));
  assert.equal(s.ageing.find(a => a.key === 'nodate').amount, 98080);
  assert.equal(s.ageing.find(a => a.key === 'nodate').label, 'Undated');
  assert.equal(s.ageing.find(a => a.key === 'current').amount, 112790 + 1573560);
});

test('overdue invoices land in the right bucket relative to the cutoff', () => {
  const o = sample();
  o.orders[0] = ord('o64', KNP.id, 'INV-2026-0064', 'ORD-132', 2098080, '2026-09-01', '2026-10-15');   // 44 days overdue at 28 Nov
  const s = buildAccountStatement(o);
  assert.equal(s.ageing.find(a => a.key === 'd31_60').amount, 98080);
});

test('cutoff date: payments after it are not counted; invoices issued after it are left out and noted', () => {
  const s = buildAccountStatement({ ...sample(), asAt: '2026-11-10', today: '2026-11-28' });
  assert.equal(s.totals.invoiceCount, 2, 'only INV-0064 and INV-0066 existed on 10 Nov');
  assert.equal(s.totals.settled, 1000000 + 90000);
  const after = s.notes.find(n => n.code === 'payment_after');
  assert.equal(after.count, 2);
  assert.equal(s.notes.find(n => n.code === 'issued_after').count, 2);
  assert.ok(s.notes.find(n => n.code === 'historical'));
  assert.equal(s.historical, true);
});

test('a payment reversed AFTER the cutoff still counts (and is flagged); one reversed before it does not', () => {
  const o = sample();
  o.payments.push(pay('p5', 'o64', 250000, '2026-11-12', 'Cheque', { reversed_at: '2026-11-25T10:00:00+03:00' }));
  o.payments.push(pay('p6', 'o64', 77000, '2026-11-12', 'Bounced', { reversed_at: '2026-11-13T10:00:00+03:00' }));
  const s = buildAccountStatement({ ...o, asAt: '2026-11-20', today: '2026-11-28' });
  const ids = s.payments.map(p => p.id);
  assert.ok(ids.includes('p5'), 'reversed later → still counted');
  assert.ok(!ids.includes('p6'), 'reversed before the cutoff → not counted');
  assert.equal(s.payments.find(p => p.id === 'p5').reversedAfterCutoff, true);
  assert.equal(s.notes.find(n => n.code === 'reversed_later').count, 1);
  // today's view: both reversed payments are out
  const now = buildAccountStatement({ ...o, asAt: AS_AT, today: AS_AT });
  assert.ok(!now.payments.some(p => p.id === 'p5' || p.id === 'p6'));
});

test('a correction recorded after the cutoff is reversed out of the invoice amount', () => {
  const o = sample();
  o.orders[0].total_value = 2098080 - 22000;                     // corrected 20 → 19 on 26 Nov
  o.corrections = [{ order_id: 'o64', gross_delta: -22000, created_at: '2026-11-26T11:00:00+03:00' }];
  const before = buildAccountStatement({ ...o, asAt: '2026-11-25', today: AS_AT });
  assert.equal(before.invoices.find(i => i.order_num === 'ORD-132').billed, 2098080);
  assert.equal(before.notes.find(n => n.code === 'adjusted_after').count, 1);
  const after = buildAccountStatement({ ...o, asAt: '2026-11-27', today: AS_AT });
  assert.equal(after.invoices.find(i => i.order_num === 'ORD-132').billed, 2098080 - 22000);
  assert.ok(!after.notes.find(n => n.code === 'adjusted_after'));
});

test('overpayment shows as unapplied credit and is never netted against another invoice or company', () => {
  const o = sample();
  o.payments.push(pay('p9', 'o76', 150000, '2026-11-27', 'Overpaid'));          // JW invoice 112,790 paid 150,000
  const s = buildAccountStatement(o);
  assert.equal(s.totals.credit, 37210);
  assert.equal(s.totals.outstanding, 98080 + 1573560, 'KNP balances untouched by JW credit');
  assert.equal(s.drill.credit.total, 37210);
  assert.equal(s.companies.find(c => c.id === 'c-jw').outstanding, 0);
  assert.equal(s.companies.find(c => c.id === 'c-jw').credit, 37210);
  // identity: billed - settled = invoice outstanding - credit
  assert.equal(Math.round((s.totals.billed - s.totals.settled) * 100), Math.round((s.totals.outstanding - s.totals.credit) * 100));
});

test('left out of the statement, each with a drill-down: cancelled, suspended, not invoiced', () => {
  const o = sample();
  o.orders.push(ord('x1', KNP.id, 'INV-X1', 'ORD-X1', 5000, '2026-11-03', null, { status: 'Cancelled / Refunded' }));
  o.orders.push(ord('x2', KNP.id, 'INV-X2', 'ORD-X2', 6000, '2026-11-03', null, { suspended_at: '2026-11-04T00:00:00Z' }));
  o.orders.push({ id: 'x3', customer_id: KNP.id, order_num: 'ORD-X3', total_value: 7000, status: 'Quote Approved', created_at: '2026-11-05T08:00:00+03:00' });
  o.orders.push(ord('x4', 'someone-else', 'INV-X4', 'ORD-X4', 9999, '2026-11-03', null));      // not a selected company
  const s = buildAccountStatement(o);
  assert.equal(s.totals.billed, 3874430);
  assert.equal(s.notes.find(n => n.code === 'cancelled').total, 5000);
  assert.equal(s.notes.find(n => n.code === 'suspended').total, 6000);
  assert.equal(s.notes.find(n => n.code === 'not_invoiced').total, 7000);
  assert.ok(!JSON.stringify(s).includes('ORD-X4'), 'orders of other companies never leak in');
});

test('opening balance counts when dated on/before the cutoff, sits in the Undated bucket, and has its own drill', () => {
  const o = sample();
  o.customers = [{ ...KNP, opening_balance: 50000, opening_balance_date: '2026-01-01' }, { ...JW, opening_balance: 30000, opening_balance_date: '2027-01-01' }];
  const s = buildAccountStatement(o);
  assert.equal(s.totals.outstanding, 1784430 + 50000, 'JW opening is dated after the cutoff');
  assert.equal(s.totals.opening, 50000);
  assert.equal(s.ageing.find(a => a.key === 'nodate').amount, 50000);
  assert.equal(s.drill.opening.total, 50000);
  assert.equal(s.companies.find(c => c.id === 'c-knp').opening, 50000);
});

test('timestamps are placed on the right Nairobi day (late-evening invoice is the next day)', () => {
  assert.equal(nairobiDay('2026-11-28T22:30:00Z'), '2026-11-29');
  assert.equal(nairobiDay('2026-11-28T20:59:00Z'), '2026-11-28');
  assert.equal(nairobiDay('2026-11-28'), '2026-11-28');
  const o = sample();
  o.orders[3].invoice_issued_at = '2026-11-28T22:30:00Z';           // 29 Nov 01:30 Nairobi
  const s = buildAccountStatement(o);
  assert.equal(s.totals.invoiceCount, 3);
  assert.equal(s.notes.find(n => n.code === 'issued_after').count, 1);
});

test('an invoice with no recorded issue date falls back to its created date and is flagged', () => {
  const o = sample();
  o.orders[0].invoice_issued_at = null;
  const s = buildAccountStatement(o);
  assert.equal(s.invoices.find(i => i.order_num === 'ORD-132').issued, '2026-11-02');
  assert.equal(s.invoices.find(i => i.order_num === 'ORD-132').flags.legacyIssueDate, true);
  assert.equal(s.notes.find(n => n.code === 'legacy_date').count, 1);
});

test('cents arithmetic: awkward decimals reconcile exactly, preview totals equal CSV to the cent', () => {
  const o = {
    customers: [KNP, JW], asAt: AS_AT, today: AS_AT, scope: 'all',
    orders: [
      ord('a', KNP.id, 'I-1', 'O-1', 0.1, '2026-11-01', '2026-12-01'),
      ord('b', KNP.id, 'I-2', 'O-2', 0.2, '2026-11-01', '2026-12-01'),
      ord('c', JW.id, 'I-3', 'O-3', 1234.56, '2026-11-01', '2026-12-01'),
      ord('d', JW.id, 'I-4', 'O-4', 99.99, '2026-11-01', '2026-12-01'),
    ],
    payments: [pay('p1', 'a', 0.1, '2026-11-02', 'x'), pay('p2', 'c', 200.33, '2026-11-02', 'y'), pay('p3', 'c', 0.01, '2026-11-02', 'z')],
  };
  const s = buildAccountStatement(o);
  assert.equal(s.totals.billed, 1334.85);
  assert.equal(s.totals.settled, 200.44);
  assert.equal(s.totals.outstanding, 1134.41);
  const csv = statementToCsv(s);
  const lines = csv.split('\r\n').slice(2);                       // skip title + header
  const cents = v => Math.round(parseFloat(v) * 100);
  const col = name => STATEMENT_CSV_HEADER.indexOf(name);
  const cells = l => l.split(',');
  const inv = lines.filter(l => l.startsWith('Invoice,'));
  const pays = lines.filter(l => l.startsWith('Payment,'));
  assert.equal(inv.reduce((t, l) => t + cents(cells(l)[col('Billed')]), 0), cents(s.totals.billed));
  assert.equal(inv.reduce((t, l) => t + cents(cells(l)[col('Balance')]), 0), cents(s.totals.outstanding));
  assert.equal(pays.reduce((t, l) => t + cents(cells(l)[col('Settled')]), 0), cents(s.totals.settled));
  const totalLine = cells(lines.find(l => l.startsWith('TOTAL,')));
  assert.equal(cents(totalLine[col('Billed')]), cents(s.totals.billed));
  assert.equal(cents(totalLine[col('Balance')]), cents(s.totals.outstanding));
});

test('CSV escapes commas and quotes, lists the companies, and carries the notes', () => {
  const o = sample();
  o.customers = [{ ...KNP, name: 'KNP, "Tower" Ltd' }, JW];
  o.payments[0].description = 'Deposit, "first" part';
  const csv = statementToCsv(buildAccountStatement(o));
  assert.ok(csv.includes('"KNP, ""Tower"" Ltd"'));
  assert.ok(csv.includes('"Deposit, ""first"" part"'));
  assert.ok(csv.split('\r\n')[0].includes('Companies:'));
});

test('scope text summarises units and categories', () => {
  assert.equal(scopeText([]), '');
  assert.equal(scopeText([{ category: 'Mirrors', quantity: 20 }]), '20 pcs · Mirrors');
  assert.equal(scopeText([{ category: 'Mirrors', quantity: 1 }]), '1 pc · Mirrors');
  assert.equal(scopeText([{ category: 'A', quantity: 1 }, { category: 'B', quantity: 1 }, { category: 'C', quantity: 1 }]), '3 pcs · A, B…');
});

test('input errors: no cutoff, no companies, bad scope', () => {
  assert.throws(() => buildAccountStatement({ customers: [KNP], asAt: undefined }), /cutoff/);
  assert.throws(() => buildAccountStatement({ customers: [KNP], asAt: '28/11/2026' }), /cutoff/);
  assert.throws(() => buildAccountStatement({ customers: [], asAt: AS_AT }), /at least one company/);
  assert.throws(() => buildAccountStatement({ customers: [KNP], asAt: AS_AT, scope: 'bogus' }), /scope/);
});

test('an empty account is a valid zero statement, not an error', () => {
  const s = buildAccountStatement({ customers: [KNP], orders: [], payments: [], asAt: AS_AT, today: AS_AT });
  assert.equal(s.totals.billed, 0);
  assert.equal(s.totals.outstanding, 0);
  assert.equal(s.invoices.length, 0);
  assert.equal(s.ageing.reduce((t, a) => t + a.amount, 0), 0);
});

test('historical suspension and resumption respect the cutoff, not current status', () => {
  const o = ord('o', KNP.id, 'INV-1', 'ORD-1', 1000, '2026-11-01', null,
    { suspended_at: null, invoice_journal_entry_id: 'journal' });
  const lifecycle = [
    { id: 'e1', entity_id: 'o', action: 'suspended', created_at: '2026-11-15T10:00:00Z' },
    { id: 'e2', entity_id: 'o', action: 'unsuspended', created_at: '2026-11-20T10:00:00Z' },
  ];
  const forDay = (asAt, order = o) => buildAccountStatement({ customers: [KNP], orders: [order], lifecycle, asAt, today: AS_AT });
  assert.equal(forDay('2026-11-10', { ...o, suspended_at: lifecycle[0].created_at }).totals.outstanding, 1000);
  assert.equal(forDay('2026-11-17').totals.outstanding, 0);
  assert.equal(forDay('2026-11-22').totals.outstanding, 1000);
  assert.equal(forDay('2026-11-10', { ...o, status: 'Cancelled / Refunded' }).provisional, true);
  assert.equal(forDay('2026-11-10', { ...o, invoice_journal_entry_id: null }).provisional, true);
});

test('pre-invoice receipts have a drill and CSV row and do not inflate settled', () => {
  const o = sample();
  o.orders[0].invoice_issued_at = '2026-11-29T09:00:00+03:00';
  const st = buildAccountStatement(o);
  assert.equal(st.drill.unapplied.total, 2000000);
  assert.equal(st.totals.settled, 90000);
  assert.ok(statementToCsv(st).includes('Receipt awaiting invoice'));
});

test('identical company names stay separate and counts are contributions of one', () => {
  const o = sample();
  o.customers[1] = { ...JW, name: KNP.name };
  const st = buildAccountStatement(o);
  assert.equal(st.drill.billed.groups.length, 2);
  assert.equal(st.drill.invoiceCount.total, 4);
  assert.ok(st.drill.invoiceCount.rows.every(r => r.amount === 1));
});

test('statement CSV neutralises formula-like text without changing signed amounts', () => {
  const o = sample();
  o.payments[0].description = '=example';
  o.customers[0] = { ...KNP, name: '+Company', opening_balance: -12.34 };
  const csv = statementToCsv(buildAccountStatement(o));
  assert.ok(csv.includes("'=example"));
  assert.ok(csv.includes("'+Company"));
  assert.ok(csv.includes(',-12.34,'));
  assert.ok(!csv.includes(",'-12.34,"));
});

// The KNP / JW Marriot statement of 12 Dec 2026: payments must read in date order with a running invoice balance.
const knpDec = () => ({
  customers: [{ id: 'c1', name: 'KNP Tower Limited | JW Marriot Apartments' }],
  orders: [
    ord('o5', 'c1', 'INV-2026-0005', 'ORD-069', 1069440, '2026-08-06', null, { payment_terms: 'custom' }),
    ord('o64', 'c1', 'INV-2026-0064', 'ORD-132', 2120800, '2026-11-02', '2026-12-02'),
    ord('o66', 'c1', 'INV-2026-0066', 'ORD-134', 90000, '2026-11-05', null, { payment_terms: 'cash_before' }),
    ord('o76', 'c1', 'INV-2026-0076', 'ORD-144', 112790, '2026-11-23', '2027-01-22', { payment_terms: '60_day' }),
    ord('o80', 'c1', 'INV-2026-0080', 'ORD-148', 1590600, '2026-11-28', '2026-12-28'),
  ],
  payments: [
    pay('a1', 'o5', 700000, '2026-08-05', 'Cash Deposit'), pay('a2', 'o5', 1420, '2026-08-19', 'Balance Carried forward from Floor 8'),
    pay('a3', 'o5', 200000, '2026-08-21', 'Part Balance'), pay('a4', 'o5', 168020, '2026-09-03', 'Final Payment'),
    pay('b1', 'o64', 1000000, '2026-11-02', 'Deposit', { payment_method: 'bank' }), pay('b2', 'o64', 500000, '2026-11-20', 'Cash Payment', { payment_method: 'bank' }),
    pay('b3', 'o64', 500000, '2026-11-28', 'Wood Pick-up 3125 BF'), pay('b4', 'o64', 120800, '2026-12-03', 'Cash pick up', { banked_date: '2026-12-04' }),
    pay('c1', 'o66', 90000, '2026-11-05', 'UK5EV0TR2X Confirmed', { payment_method: 'mpesa' }),
    pay('d1', 'o76', 112790, '2026-12-03', 'Cash pick up'), pay('e1', 'o80', 266410, '2026-12-03', 'Cash pick up'),
  ],
  items: [], asAt: '2026-12-12', today: '2026-12-12', scope: 'all',
});

test('payments are listed in date order (not grouped by invoice), numbered, each with the invoice balance after it', () => {
  const s = buildAccountStatement(knpDec());
  assert.equal(s.totals.settled, 3659440);
  assert.equal(s.payments.length, 11);
  const dates = s.payments.map(p => p.date);
  assert.deepEqual(dates, [...dates].sort(), 'chronological');
  assert.deepEqual(s.payments.map(p => p.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  assert.equal(s.payments[5].invoice_number, 'INV-2026-0066', '5 Nov M-PESA payment sits between 2 Nov and 20 Nov');
  assert.equal(s.payments[5].date, '2026-11-05');
  const after = id => s.payments.find(p => p.id === id).balanceAfter;
  assert.deepEqual(['a1', 'a2', 'a3', 'a4'].map(after), [369440, 368020, 168020, 0]);
  assert.deepEqual(['b1', 'b2', 'b3', 'b4'].map(after), [1120800, 620800, 120800, 0]);
  assert.equal(after('c1'), 0); assert.equal(after('d1'), 0); assert.equal(after('e1'), 1324190);
});

test('the last "invoice balance after" of every invoice equals that invoice\'s balance', () => {
  const s = buildAccountStatement(knpDec());
  for (const i of s.invoices) {
    const last = s.payments.filter(p => p.invoice_number === i.invoice_number).at(-1);
    assert.equal(last.balanceAfter, i.balance, i.invoice_number);
  }
});

// ── receipts: the 3 Dec cash was ONE KES 500,000 pick-up applied oldest invoice first ──
const knpWithReceipt = () => {
  const i = knpDec();
  const RID = 'r-3dec';
  i.payments = i.payments.map(p => (['b4', 'd1', 'e1'].includes(p.id) ? { ...p, receipt_id: RID, payment_method: 'cash', banked_date: '2026-12-04' } : p));
  i.receipts = [{ id: RID, received_on: '2026-12-03', reference: 'Cash pick up', note: null, total: 500000, count: 3 }];
  return i;
};

test('receipts: nine receipts, the 3 Dec cash is one line of 500,000 applied to three invoices; totals unchanged', () => {
  const s = buildAccountStatement(knpWithReceipt());
  assert.equal(s.totals.settled, 3659440);
  assert.equal(s.payments.length, 11);
  assert.equal(s.receipts.length, 9);
  assert.deepEqual(s.receipts.map(r => r.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual(s.receipts.map(r => r.date), [...s.receipts.map(r => r.date)].sort());
  const r9 = s.receipts[8];
  assert.equal(r9.amount, 500000); assert.equal(r9.total, 500000); assert.equal(r9.partial, false); assert.equal(r9.grouped, true);
  assert.equal(r9.invoiceCount, 3); assert.equal(r9.banked_date, '2026-12-04'); assert.equal(r9.reference, 'Cash pick up');
  assert.deepEqual(r9.lines.map(l => [l.invoice_number, l.amount, l.balanceAfter]), [['INV-2026-0064', 120800, 0], ['INV-2026-0076', 112790, 0], ['INV-2026-0080', 266410, 1324190]]);
  assert.deepEqual(r9.lines.map(l => l.invoiceBilled), [2120800, 112790, 1590600]);
  assert.equal(s.receipts[5].invoice_number ?? s.receipts[5].appliedTo, 'INV-2026-0066', 'the 5 Nov M-PESA is receipt 6, in date order');
  assert.equal(s.receipts.reduce((t, r) => t + r.amount, 0), s.totals.settled, 'receipts add up to settled');
  assert.deepEqual(s.payments.filter(p => p.receiptPart).map(p => p.receiptSeq), [9, 9, 9]);
});

test('receipts: without receipt links every payment is its own receipt (nothing is inferred from date or reference)', () => {
  const s = buildAccountStatement(knpDec());
  assert.equal(s.receipts.length, 11);
  assert.ok(s.receipts.every(r => !r.grouped));
});

test('receipts: part of a receipt on invoices outside the statement is flagged, not hidden', () => {
  const i = knpWithReceipt();
  i.receipts = [{ ...i.receipts[0], total: 600000, count: 4 }];       // 100,000 of the lump was applied to an order not on this statement
  const s = buildAccountStatement(i);
  const r = s.receipts.find(x => x.grouped);
  assert.equal(r.amount, 500000); assert.equal(r.total, 600000); assert.equal(r.partial, true);
  assert.equal(s.totals.settled, 3659440, 'only what is applied on this statement counts');
});
