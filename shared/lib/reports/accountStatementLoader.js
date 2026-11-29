/**
 * shared/lib/reports/accountStatementLoader.js
 *
 * Reads everything an account statement needs for a set of customer profiles and builds it with
 * buildAccountStatement(). The preview, PDF and CSV routes all call buildStatementForRequest(), so
 * the three outputs use the same calculation. Exports reject anything that no longer matches
 * the reviewed preview.
 *
 * Fail closed: reads are paged past the 1,000-row cap, and ANY failed read throws. A statement is
 * never produced from a partial read, so a failure can never look like a zero balance. The only
 * tolerated "errors" are optional things that may not be deployed yet (payment method / banked date
 * columns, the invoice-corrections table), which degrade to a visible note, not silence.
 *
 * `client` is a Supabase client (injected so this is testable without a database).
 */

import { fetchAllRows, fetchByIds } from './fetchAll.js';
import { buildAccountStatement, SCOPES } from './accountStatement.js';
import { isIsoDate } from '../customerReport.js';
import { createHash } from 'node:crypto';

export const STATEMENT_ROLES = ['admin', 'head_of_sales'];
export const MAX_COMPANIES = 25;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNDEFINED_COLUMN = ['42703', 'PGRST204'];
const MISSING_TABLE = ['42P01', 'PGRST205'];

export class StatementRequestError extends Error {
  constructor(message, status = 400, code = 'BAD_REQUEST') { super(message); this.status = status; this.code = code; }
}

/** Parse + validate ?customerIds=a,b&asAt=YYYY-MM-DD&scope=outstanding|all. */
export function parseStatementQuery(searchParams, today) {
  const raw = (searchParams.get('customerIds') || '').split(',').map(s => s.trim()).filter(Boolean);
  const customerIds = [...new Set(raw)];
  if (!customerIds.length) throw new StatementRequestError('Choose at least one company.');
  if (customerIds.length > MAX_COMPANIES) throw new StatementRequestError(`Choose at most ${MAX_COMPANIES} companies.`);
  if (customerIds.some(id => !UUID.test(id))) throw new StatementRequestError('Invalid company selection.');
  const asAt = searchParams.get('asAt') || today;
  if (!isIsoDate(asAt)) throw new StatementRequestError('Invalid cutoff date.');
  if (asAt > today) throw new StatementRequestError('The cutoff date cannot be in the future.');
  const scope = searchParams.get('scope') || 'outstanding';
  if (!SCOPES.includes(scope)) throw new StatementRequestError('Invalid scope.');
  return { customerIds, asAt, scope };
}

const ORDER_COLS = 'id, customer_id, order_num, status, suspended_at, invoice_number, invoice_issued_at, invoice_journal_entry_id, payment_terms, payment_due_date, total_value, created_at';
const PAY_FULL = 'id, order_id, amount, description, payment_date, payment_method, banked_date, reversed_at';
const PAY_BASIC = 'id, order_id, amount, description, payment_date, reversed_at';

export async function loadStatementInputs(client, customerIds, { historical = false } = {}) {
  // Profiles
  const customers = await fetchAllRows(
    (a, b) => client.from('customers').select('id, name, opening_balance, opening_balance_date').in('id', customerIds).order('id').range(a, b),
    { label: 'customers' },
  );
  const found = new Set(customers.map(c => c.id));
  const missing = customerIds.filter(id => !found.has(id));
  if (missing.length) throw new StatementRequestError('One or more selected companies no longer exist.', 404, 'NOT_FOUND');

  // Orders for exactly those profiles
  const orders = await fetchAllRows(
    (a, b) => client.from('orders').select(ORDER_COLS).in('customer_id', customerIds).order('id').range(a, b),
    { label: 'orders' },
  );
  const orderIds = orders.map(o => o.id);

  // Payments (method / banked date columns may not be deployed yet)
  const loadPay = select => fetchByIds(orderIds, ids => fetchAllRows(
    (a, b) => client.from('order_payments').select(select).in('order_id', ids).order('id').range(a, b),
    { label: 'payments' },
  ));
  let payments;
  let paymentColumnsMissing = false;
  try {
    payments = await loadPay(PAY_FULL);
  } catch (e) {
    if (!UNDEFINED_COLUMN.includes(e.cause?.code) || !/\b(payment_method|banked_date)\b/.test(e.cause?.message || '')) throw e;
    paymentColumnsMissing = true;
    payments = await loadPay(PAY_BASIC);
  }

  // Corrections recorded after invoicing (table exists once the posted-invoice-edit migration is applied)
  let corrections = [];
  let correctionsAvailable = true;
  try {
    corrections = await fetchByIds(orderIds, ids => fetchAllRows(
      (a, b) => client.from('order_invoice_corrections').select('order_id, gross_delta, created_at').in('order_id', ids).order('id').range(a, b),
      { label: 'invoice corrections' },
    ));
  } catch (e) {
    if (!MISSING_TABLE.includes(e.cause?.code) || !/\border_invoice_corrections\b/.test(e.cause?.message || '')) throw e;
    correctionsAvailable = false;
  }

  // Items, for the scope text only
  const items = await fetchByIds(orderIds, ids => fetchAllRows(
    (a, b) => client.from('order_items').select('order_id, category, description, quantity').in('order_id', ids).order('id').range(a, b),
    { label: 'order items' },
  ));

  const lifecycle = historical ? await fetchByIds(orderIds, ids => fetchAllRows(
    (a, b) => client.from('order_lifecycle_audit').select('id, entity_id, action, created_at')
      .in('entity_id', ids).in('entity_type', ['order']).in('action', ['suspended', 'unsuspended'])
      .order('created_at').order('id').range(a, b), { label: 'order suspension history' }
  )) : [];

  return { customers, orders, payments, corrections, items, lifecycle, paymentColumnsMissing, correctionsAvailable };
}

/** Load + build. Throws StatementRequestError for bad input, Error for failed reads. */
export async function buildStatementForRequest(client, searchParams, today, { exporting = false } = {}) {
  const { customerIds, asAt, scope } = parseStatementQuery(searchParams, today);
  const inputs = await loadStatementInputs(client, customerIds, { historical: asAt < today });
  const statement = buildAccountStatement({ ...inputs, asAt, today, scope });

  const extra = [];
  if (inputs.paymentColumnsMissing) extra.push({ code: 'payment_columns_missing', level: 'info', count: 0, total: 0, message: 'Payment methods are not recorded yet in this database, so every payment shows as "Unspecified".' });
  if (!inputs.correctionsAvailable && asAt < today && inputs.orders.some(o => o.invoice_number)) {
    statement.provisional = true;
    extra.push({ code: 'corrections_unavailable', level: 'warn', count: 0, total: 0, message: 'Invoice corrections are unavailable. The estimated balances use current invoice amounts; client export is blocked.' });
  }
  statement.notes.push(...extra);
  statement.version = createHash('sha256').update(JSON.stringify(statement)).digest('hex');
  if (exporting) {
    if (statement.provisional) throw new StatementRequestError('The balance could not be verified. Client export is blocked.', 409, 'STATEMENT_PROVISIONAL');
    if (searchParams.get('version') !== statement.version) {
      throw new StatementRequestError('The statement changed or has not been previewed. Refresh and review it before downloading.', 409, 'STATEMENT_CHANGED');
    }
  }
  return statement;
}
