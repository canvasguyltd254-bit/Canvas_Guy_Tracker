import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRecordReceipt, parseGroupReceipt, mapReceiptDbError } from '../payments/receipts.js';

const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222';
const ok = (o = {}) => ({ request_id: A, received_on: '2026-12-03', method: 'cash', banked_date: '2026-12-04', reference: 'Cash pick up', allocations: [{ order_id: A, amount: 120800 }, { order_id: B, amount: '379200' }], ...o });

test('record: a valid receipt is cleaned and totalled from its lines', () => {
  const r = parseRecordReceipt(ok({ reference: '  Cash pick up ', total: 500000 }));
  assert.equal(r.value.total, 500000); assert.equal(r.value.reference, 'Cash pick up');
  assert.equal(r.value.request_id, A);
  assert.deepEqual(r.value.allocations, [{ order_id: A, amount: 120800 }, { order_id: B, amount: 379200 }]);
});
test('record: rejects bad input before any database call', () => {
  for (const [o, re] of [
    [{ received_on: '3/12/2026' }, /date/], [{ received_on: '2026-02-30' }, /date/], [{ method: 'barter' }, /how it was paid/], [{ banked_date: 'x' }, /banked date/],
    [{ reference: ' ' }, /reference/], [{ allocations: [] }, /at least one/], [{ allocations: undefined }, /at least one/],
    [{ allocations: [{ order_id: 'nope', amount: 5 }] }, /valid order/], [{ allocations: [{ order_id: A, amount: 0 }] }, /positive/],
    [{ allocations: [{ order_id: A, amount: -1 }] }, /positive/], [{ allocations: [{ order_id: A, amount: 10.555 }] }, /2 decimals/],
    [{ allocations: [{ order_id: A, amount: 5 }, { order_id: A, amount: 6 }] }, /only once/],
    [{ total: 499999 }, /add up/], [{ total: 'not an amount' }, /add up/],
    [{ request_id: undefined }, /submission ID/], [{ request_id: 'not-a-guid' }, /submission ID/],
  ]) assert.match(parseRecordReceipt(ok(o)).error, re, JSON.stringify(o));
  assert.match(parseRecordReceipt(null).error, /date/);
  assert.match(parseRecordReceipt(ok({ allocations: Array.from({ length: 31 }, (_, i) => ({ order_id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, amount: 1 })) })).error, /at most 30/);
});
test('group: needs two or more valid payment ids and a reference', () => {
  assert.deepEqual(parseGroupReceipt({ payment_ids: [A, B, A], reference: 'Cash pick up' }).value.payment_ids, [A, B]);
  assert.match(parseGroupReceipt({ payment_ids: [A], reference: 'Cash' }).error, /at least two/);
  assert.match(parseGroupReceipt({ payment_ids: [A, 'x'], reference: 'Cash' }).error, /Invalid/);
  assert.match(parseGroupReceipt({ payment_ids: [A, B], reference: '' }).error, /reference/);
});
test('db errors: rule messages reach the user; internals do not', () => {
  assert.equal(mapReceiptDbError({ code: 'P0001', message: 'Not allowed' }).status, 403);
  assert.equal(mapReceiptDbError({ code: 'P0001', message: 'ORDER_SUSPENDED: a suspended order cannot receive payments' }).status, 409);
  for (const code of ['RECEIPT_BALANCE_CHANGED','RECEIPT_REQUEST_CONFLICT','RECEIPT_INVOICE_UNAVAILABLE']) {
    const r = mapReceiptDbError({ code: 'P0001', message: code + ': original message' });
    assert.equal(r.status, 409); assert.equal(r.code, code);
  }
  assert.equal(mapReceiptDbError({ code: 'P0001', message: 'Payments in one receipt must have the same date received' }).error, 'Payments in one receipt must have the same date received');
  assert.equal(mapReceiptDbError({ code: 'PGRST202', message: 'function not found' }).status, 503);
  const x = mapReceiptDbError({ code: 'XX000', message: 'secret internals' });
  assert.equal(x.status, 500); assert.doesNotMatch(JSON.stringify(x), /secret/);
});

import { apportionOldestFirst } from '../payments/receipts.js';
test('apportion: oldest invoice first, exactly the KNP 3 Dec split (120,800 / 112,790 / 266,410)', () => {
  const inv = [
    { orderId: 'o80', issued: '2026-11-28', invoice_number: 'INV-2026-0080', balance: 1590600 },
    { orderId: 'o64', issued: '2026-11-02', invoice_number: 'INV-2026-0064', balance: 120800 },
    { orderId: 'o76', issued: '2026-11-23', invoice_number: 'INV-2026-0076', balance: 112790 },
    { orderId: 'o66', issued: '2026-11-05', invoice_number: 'INV-2026-0066', balance: 0 },
  ];
  const r = apportionOldestFirst(inv, 500000);
  assert.deepEqual(r.lines, [{ orderId: 'o64', amount: 120800 }, { orderId: 'o76', amount: 112790 }, { orderId: 'o80', amount: 266410 }]);
  assert.equal(r.unapplied, 0);
});
test('apportion: more than owed leaves an unapplied remainder; cents stay exact; junk gives nothing', () => {
  const inv = [{ orderId: 'a', issued: '2026-01-01', invoice_number: 'A', balance: 100.1 }, { orderId: 'b', issued: '2026-01-02', invoice_number: 'B', balance: 0.2 }];
  assert.deepEqual(apportionOldestFirst(inv, 100.2), { lines: [{ orderId: 'a', amount: 100.1 }, { orderId: 'b', amount: 0.1 }], unapplied: 0 });
  assert.deepEqual(apportionOldestFirst(inv, 150), { lines: [{ orderId: 'a', amount: 100.1 }, { orderId: 'b', amount: 0.2 }], unapplied: 49.7 });
  for (const bad of [0, -5, 'x', NaN, null]) assert.deepEqual(apportionOldestFirst(inv, bad), { lines: [], unapplied: 0 });
});
