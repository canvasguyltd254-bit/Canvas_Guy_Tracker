/**
 * shared/lib/payments/receipts.js
 * Input validation and error mapping for the receipt routes (one receipt applied across several orders).
 * The database functions record_payment_receipt / group_payments_as_receipt enforce the real rules; this only
 * rejects malformed input early and turns their messages into clean responses.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO = /^\d{4}-\d{2}-\d{2}$/;
export const RECEIPT_METHODS = ['cash', 'mpesa', 'bank', 'cheque'];
export const RECORD_RECEIPT_ROLES = ['admin', 'head_of_sales', 'production_manager', 'sales'];
export const GROUP_RECEIPT_ROLES = ['admin', 'head_of_sales'];

const isDate = d => typeof d === 'string' && ISO.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;
const cents = n => Math.round(Number(n) * 100);

/** @returns {{ value: object } | { error: string }} */
export function parseRecordReceipt(body) {
  const b = body || {};
  if (!isDate(b.received_on)) return { error: 'Enter the date the money was received.' };
  if (typeof b.request_id !== 'string' || !UUID.test(b.request_id)) return { error: 'A valid receipt submission ID is required.' };
  if (!RECEIPT_METHODS.includes(b.method)) return { error: 'Choose how it was paid (cash, mpesa, bank or cheque).' };
  if (b.banked_date != null && b.banked_date !== '' && !isDate(b.banked_date)) return { error: 'The banked date is not a valid date.' };
  const reference = typeof b.reference === 'string' ? b.reference.trim() : '';
  if (reference.length < 2 || reference.length > 300) return { error: 'Give a reference (2 to 300 characters).' };
  const note = typeof b.note === 'string' && b.note.trim() ? b.note.trim().slice(0, 500) : null;
  if (!Array.isArray(b.allocations) || b.allocations.length === 0) return { error: 'Apply the receipt to at least one order.' };
  if (b.allocations.length > 30) return { error: 'A receipt can be applied to at most 30 orders.' };
  const seen = new Set();
  const allocations = [];
  for (const a of b.allocations) {
    if (!a || !UUID.test(String(a.order_id))) return { error: 'Every line needs a valid order.' };
    const n = Number(a.amount);
    if (!Number.isFinite(n) || n <= 0 || n >= 1e10 || Math.abs(cents(n) - n * 100) > 1e-6) return { error: 'Every amount must be positive, in range, with at most 2 decimals.' };
    const orderId = String(a.order_id).toLowerCase();
    if (seen.has(orderId)) return { error: 'An order can appear only once in a receipt.' };
    seen.add(orderId);
    allocations.push({ order_id: orderId, amount: cents(n) / 100 });
  }
  // The total is the sum of the lines; if the form sent a total it must agree (guards a stale or tampered form).
  const total = allocations.reduce((t, a) => t + cents(a.amount), 0) / 100;
  if (b.total != null && (!Number.isFinite(Number(b.total)) || Math.abs(Number(b.total) - total) > 0.004)) return { error: `The lines add up to ${total.toLocaleString('en-KE')}, not the amount entered. Fix the split.` };
  return { value: { request_id: b.request_id.toLowerCase(), received_on: b.received_on, method: b.method, banked_date: b.banked_date || null, reference, note, allocations, total } };
}

/** @returns {{ value: object } | { error: string }} */
export function parseGroupReceipt(body) {
  const b = body || {};
  const ids = Array.isArray(b.payment_ids) ? [...new Set(b.payment_ids.map(String))] : [];
  if (ids.length < 2) return { error: 'Choose at least two payments to group.' };
  if (ids.length > 30) return { error: 'Choose at most 30 payments.' };
  if (ids.some(id => !UUID.test(id))) return { error: 'Invalid payment selection.' };
  const reference = typeof b.reference === 'string' ? b.reference.trim() : '';
  if (reference.length < 2 || reference.length > 300) return { error: 'Give a reference (2 to 300 characters).' };
  const note = typeof b.note === 'string' && b.note.trim() ? b.note.trim().slice(0, 500) : null;
  return { value: { payment_ids: ids, reference, note } };
}

/** Database error -> { status, error, code }. Rule messages from the functions are meant for users; anything else is hidden. */
export function mapReceiptDbError(error) {
  const code = error?.code || '';
  const msg = String(error?.message || '');
  if (code === 'P0001') {
    if (/^Not allowed/.test(msg)) return { status: 403, code: 'FORBIDDEN', error: 'You are not allowed to do that.' };
    if (/^ORDER_SUSPENDED/.test(msg)) return { status: 409, code: 'ORDER_SUSPENDED', error: 'One of the orders is suspended and cannot receive payments.' };
    if (/^RECEIPT_REQUEST_CONFLICT:/.test(msg)) return { status: 409, code: 'RECEIPT_REQUEST_CONFLICT', error: 'This submission was already used with different details. Check the statement for the earlier receipt before starting a new one.' };
    if (/^RECEIPT_BALANCE_CHANGED:/.test(msg)) return { status: 409, code: 'RECEIPT_BALANCE_CHANGED', error: msg.replace(/^RECEIPT_BALANCE_CHANGED:\s*/, '') + '. Refresh the statement and check the split.' };
    if (/^RECEIPT_INVOICE_UNAVAILABLE:/.test(msg)) return { status: 409, code: 'RECEIPT_INVOICE_UNAVAILABLE', error: 'One of the invoices is no longer eligible. Refresh the statement and choose an open invoice.' };
    if (/not found$/i.test(msg)) return { status: 404, code: 'NOT_FOUND', error: msg };
    return { status: 422, code: 'RULE', error: msg.replace(/^RECEIPT_LOCKED:\s*/, '') };
  }
  if (['42883', '42P01', '42703', 'PGRST202', 'PGRST205'].includes(code)) {
    return { status: 503, code: 'SETUP_INCOMPLETE', error: 'Receipts are not set up on this database yet. An administrator must run payment_receipts.sql, then reload the Supabase schema cache.' };
  }
  if (['40001', '40P01'].includes(code)) return { status: 409, code: 'RETRY', error: 'A concurrent save interrupted this receipt. Retry the same submission.' };
  return { status: 500, code: 'INTERNAL', error: 'Could not confirm the receipt. Retry the same submission.' };
}

/**
 * Oldest invoice first. `invoices`: [{ orderId, issued, invoice_number, balance }]; amounts in KES.
 * Returns { lines: [{ orderId, amount }], unapplied } computed in cents, so the lines always add up exactly.
 * It is only a starting point for the form: the user can edit every line, and the database re-checks each balance.
 */
export function apportionOldestFirst(invoices, amount) {
  let left = Math.round(Number(amount) * 100);
  if (!Number.isFinite(left) || left <= 0) return { lines: [], unapplied: 0 };
  const open = invoices.filter(i => Number(i.balance) > 0)
    .sort((a, b) => String(a.issued).localeCompare(String(b.issued)) || String(a.invoice_number).localeCompare(String(b.invoice_number)));
  const lines = [];
  for (const i of open) {
    if (left <= 0) break;
    const take = Math.min(left, Math.round(Number(i.balance) * 100));
    lines.push({ orderId: i.orderId, amount: take / 100 });
    left -= take;
  }
  return { lines, unapplied: left / 100 };
}
