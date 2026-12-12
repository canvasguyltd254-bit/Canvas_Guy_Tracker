import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRecordReceipt, parseGroupReceipt, mapReceiptDbError } from '../payments/receipts.js';

const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222';
const ok = (o = {}) => ({ received_on: '2026-12-03', method: 'cash', banked_date: '2026-12-04', reference: 'Cash pick up', allocations: [{ order_id: A, amount: 120800 }, { order_id: B, amount: '379200' }], ...o });

test('record: a valid receipt is cleaned and totalled from its lines', () => {
  const r = parseRecordReceipt(ok({ reference: '  Cash pick up ', total: 500000 }));
  assert.equal(r.value.total, 500000); assert.equal(r.value.reference, 'Cash pick up');
  assert.deepEqual(r.value.allocations, [{ order_id: A, amount: 120800 }, { order_id: B, amount: 379200 }]);
});
test('record: rejects bad input before any database call', () => {
  for (const [o, re] of [
    [{ received_on: '3/12/2026' }, /date/], [{ received_on: '2026-02-30' }, /date/], [{ method: 'barter' }, /how it was paid/], [{ banked_date: 'x' }, /banked date/],
    [{ reference: ' ' }, /reference/], [{ allocations: [] }, /at least one/], [{ allocations: undefined }, /at least one/],
    [{ allocations: [{ order_id: 'nope', amount: 5 }] }, /valid order/], [{ allocations: [{ order_id: A, amount: 0 }] }, /positive/],
    [{ allocations: [{ order_id: A, amount: -1 }] }, /positive/], [{ allocations: [{ order_id: A, amount: 10.555 }] }, /2 decimals/],
    [{ allocations: [{ order_id: A, amount: 5 }, { order_id: A, amount: 6 }] }, /only once/],
    [{ total: 499999 }, /add up/],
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
  assert.equal(mapReceiptDbError({ code: 'P0001', message: 'Payments in one receipt must have the same date received' }).error, 'Payments in one receipt must have the same date received');
  assert.equal(mapReceiptDbError({ code: 'PGRST202', message: 'function not found' }).status, 503);
  const x = mapReceiptDbError({ code: 'XX000', message: 'secret internals' });
  assert.equal(x.status, 500); assert.doesNotMatch(JSON.stringify(x), /secret/);
});
