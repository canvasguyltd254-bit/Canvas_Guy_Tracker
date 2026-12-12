/**
 * shared/lib/reports/accountStatement.js
 *
 * Consolidated client account statement: one or more customer profiles, "as at" a cutoff date.
 * Pure (no fetching, no clock). The preview, the PDF and the CSV are ALL rendered from the object
 * this returns, so they cannot disagree; every headline figure carries a `drill` entry listing the
 * exact records behind it, built from the same rows and the same cutoff, so a click-through can never
 * show something other than what was clicked.
 *
 * Rules (documented because they are the report's definition of "owed"):
 *  - A profile's invoices and payments stay separate. Profiles are GROUPED for reporting, never merged:
 *    no credit on one company's invoice is applied to another's, and none is applied within a company
 *    either; an overpaid invoice shows as an unapplied credit.
 *  - An invoice is an order with an invoice number. It is on the statement if it was issued on or before
 *    the cutoff. Its amount is the order total MINUS corrections recorded after the cutoff
 *    (order_invoice_corrections), i.e. what it stood at on the cutoff date.
 *  - A payment counts if it was dated on or before the cutoff and had not been reversed by then.
 *    A payment reversed AFTER the cutoff still counts (and is flagged).
 *  - Suspension for past dates comes from dated events. A currently cancelled invoice has no
 *    trustworthy cancellation/credit date in the order status, so it makes the statement provisional.
 *  - Receipts on orders not yet invoiced as at the cutoff are shown separately as unapplied.
 *  - Opening balance (customer record) counts when its date is on or before the cutoff (or undated).
 *
 * A balance under KES 0.50 counts as settled for the "outstanding only" scope (same tolerance as the rest of
 * the tracker) but amounts are never rounded to it: every balance is exact to the cent, so figures always reconcile.
 * All arithmetic is in integer cents; amounts leave this module as 2-dp numbers.
 * Anything that cannot be reconstructed exactly is reported in `notes`, never silently dropped.
 */

import { SETTLED_TOLERANCE } from '../customerBalance.js';
import { AGEING_BUCKETS, ageingBucket } from '../invoiceView.js';
import { CANCELLED_STATUSES } from './orderRules.js';
import { csvCell } from './csv.js';
import { isChargeItem } from '../orderLineTypes.js';

export const SCOPES = ['outstanding', 'all'];
export const SCOPE_LABELS = {
  outstanding: 'Outstanding invoices only',
  all: 'All invoices issued up to the cutoff',
};

const TOL = Math.round(SETTLED_TOLERANCE * 100);   // cents
const toCents = v => { const n = parseFloat(v); return Number.isFinite(n) ? Math.round(n * 100) : 0; };
const money = c => Math.round(c) / 100;
const isIso = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
const dayOf = v => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);

/** A timestamp → its calendar day in Africa/Nairobi (UTC+3); date-only strings pass through. */
export function nairobiDay(ts) {
  if (!ts) return null;
  if (typeof ts === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(ts)) return ts;
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return null;
  return new Date(d.getTime() + 3 * 3600 * 1000).toISOString().slice(0, 10);
}

const TERMS_LABEL = { '30_day': '30 day', '60_day': '60 day', '50_deposit': '50% deposit', custom: 'Custom terms', cash_before: 'Cash before', cod: 'Cash on delivery', deposit: 'Deposit' };
export const termsLabel = t => (t ? (TERMS_LABEL[t] || String(t).replace(/_/g, ' ')) : '');

const sum = (list, f) => list.reduce((s, x) => s + f(x), 0);

/** "372 pcs · Mirrors, Frames" — a short scope line from an order's items. */
export function scopeText(items = []) {
  items = items.filter(i => !isChargeItem(i));
  if (!items.length) return '';
  const units = sum(items, i => Number(i.quantity) || 0);
  const cats = [];
  for (const i of items) {
    const c = i.category || i.description;
    if (c && !cats.includes(c)) cats.push(c);
  }
  const shown = cats.slice(0, 2).join(', ');
  return `${units} pc${units === 1 ? '' : 's'}${shown ? ` · ${shown}${cats.length > 2 ? '…' : ''}` : ''}`;
}

/**
 * @param {object} input
 * @param {{id:string,name:string,opening_balance?:any,opening_balance_date?:string|null}[]} input.customers  the selected profiles
 * @param {object[]} input.orders        orders linked to those profiles
 * @param {object[]} input.payments      order_payments for those orders
 * @param {object[]} [input.corrections] order_invoice_corrections for those orders ({order_id, gross_delta, created_at})
 * @param {object[]} [input.items]       order_items for those orders (scope text)
 * @param {string}   input.asAt          'YYYY-MM-DD' cutoff (inclusive)
 * @param {string}   [input.today]       'YYYY-MM-DD', only used to tell a historical cutoff from a current one
 * @param {'outstanding'|'all'} [input.scope]
 */
export function buildAccountStatement({
  customers = [], orders = [], payments = [], receipts = [], corrections = [], items = [], lifecycle = [],
  asAt, today = null, scope = 'outstanding',
} = {}) {
  if (!isIso(asAt)) throw new Error('A cutoff date (YYYY-MM-DD) is required.');
  if (!SCOPES.includes(scope)) throw new Error('Invalid scope.');
  if (!customers.length) throw new Error('Choose at least one company.');

  const custById = new Map(customers.map(c => [c.id, c]));
  const customerNameCounts = new Map();
  for (const c of customers) customerNameCounts.set(c.name, (customerNameCounts.get(c.name) || 0) + 1);
  const historical = !!(today && asAt < today);
  const eventsByOrder = new Map();
  for (const e of [...lifecycle].sort((a,b) => Date.parse(a.created_at) - Date.parse(b.created_at) || String(a.id).localeCompare(String(b.id)))) {
    if (!eventsByOrder.has(e.entity_id)) eventsByOrder.set(e.entity_id, []);
    eventsByOrder.get(e.entity_id).push(e);
  }
  const itemsByOrder = new Map();
  for (const it of items) {
    if (!itemsByOrder.has(it.order_id)) itemsByOrder.set(it.order_id, []);
    itemsByOrder.get(it.order_id).push(it);
  }
  const payByOrder = new Map();
  for (const p of payments) {
    if (!payByOrder.has(p.order_id)) payByOrder.set(p.order_id, []);
    payByOrder.get(p.order_id).push(p);
  }
  const corrAfterByOrder = new Map();
  for (const c of corrections) {
    const day = nairobiDay(c.created_at);
    if (day && day > asAt) {
      if (!corrAfterByOrder.has(c.order_id)) corrAfterByOrder.set(c.order_id, []);
      corrAfterByOrder.get(c.order_id).push(c);
    }
  }

  // ── classify every linked order ─────────────────────────────────────────────
  const invoices = [];                       // on the statement (before scope filtering)
  const excluded = { cancelled: [], suspended: [], not_invoiced: [], issued_after: [] };
  const payAfterCutoff = [];                 // dated after the cutoff (not counted)
  const reversedLater = [];                  // counted, but reversed after the cutoff
  const legacyDate = [];
  const adjustedAfter = [];
  const unverifiable = [];
  const unapplied = [];

  const ordersSorted = [...orders].filter(o => custById.has(o.customer_id));
  for (const o of ordersSorted) {
    const company = custById.get(o.customer_id).name;
    const base = { orderId: o.id, company, customerId: o.customer_id, order_num: o.order_num || '', invoice_number: o.invoice_number || '' };

    let issued = nairobiDay(o.invoice_issued_at);
    const legacy = !issued;
    if (!issued) issued = nairobiDay(o.created_at);
    const existed = nairobiDay(o.created_at);
    if (CANCELLED_STATUSES.has(o.status)) {
      if (o.invoice_number && (!issued || issued <= asAt)) {
        unverifiable.push({ ...base, amount: toCents(o.total_value), detail: 'Cancellation/refund status alone does not prove when or whether the invoice was credited.' });
      }
      if (!historical || !o.invoice_number) { excluded.cancelled.push({ ...base, amount: toCents(o.total_value), detail: o.status }); continue; }
    }
    const events = eventsByOrder.get(o.id) || [];
    const eventAt = events.findLast(e => {
      const date = nairobiDay(e.created_at);
      return date && date <= asAt;
    });
    const suspendedDay = nairobiDay(o.suspended_at);
    const suspended = !historical ? !!o.suspended_at
      : eventAt ? eventAt.action === 'suspended' : !!suspendedDay && suspendedDay <= asAt;
    if (historical && events[0]?.action === 'unsuspended' && !eventAt && o.invoice_number && issued <= asAt) {
      unverifiable.push({ ...base, amount: toCents(o.total_value), detail: 'A later resume is recorded without a matching suspension date.' });
    }
    if (suspended) { excluded.suspended.push({ ...base, amount: toCents(o.total_value), detail: 'Suspended at the cutoff' }); continue; }
    const isBilled = !!o.invoice_number && !!issued && issued <= asAt;
    if (historical && o.invoice_number && ((!issued || issued <= asAt) && (legacy || o.invoice_journal_entry_id === null))) {
      unverifiable.push({ ...base, amount: toCents(o.total_value), detail: 'Missing a recorded issue date or posted invoice baseline.' });
    }
    if (!o.invoice_number && (!existed || existed <= asAt)) excluded.not_invoiced.push({ ...base, amount: toCents(o.total_value), detail: o.status || '' });
    else if (o.invoice_number && !isBilled) excluded.issued_after.push({ ...base, amount: toCents(o.total_value), detail: `Issued ${issued || 'on an unknown date'}` });

    // Value on the cutoff date = today's total minus corrections recorded after it.
    const after = corrAfterByOrder.get(o.id) || [];
    const deltaAfter = sum(after, c => toCents(c.gross_delta));
    const billed = toCents(o.total_value) - deltaAfter;

    let settled = 0;
    const counted = [];
    for (const p of (payByOrder.get(o.id) || [])) {
      const pDay = dayOf(p.payment_date);
      const revDay = nairobiDay(p.reversed_at);
      const row = {
        id: p.id, orderId: o.id, company, customerId: o.customer_id,
        date: pDay, invoice_number: o.invoice_number, order_num: o.order_num || '',
        reference: p.description || '', method: p.payment_method || 'Unspecified',
        banked_date: p.banked_date && p.banked_date <= asAt ? p.banked_date : null, amount: toCents(p.amount),
        receiptId: p.receipt_id || null,
      };
      if (!pDay || pDay > asAt) { payAfterCutoff.push({ ...row, detail: `Dated ${pDay || 'unknown'}, after the cutoff` }); continue; }
      if (revDay && revDay <= asAt) continue;               // already reversed on the cutoff date: not a payment then
      if (revDay) { row.reversedOn = revDay; reversedLater.push({ ...row, detail: `Reversed ${revDay}, after the cutoff` }); }
      if (!isBilled) { unapplied.push(row); continue; }
      counted.push(row);
      settled += row.amount;
    }
    if (!isBilled) continue;
    counted.sort((a, b) => (a.date + a.id).localeCompare(b.date + b.id));
    // Running balance of THIS invoice after each payment, in date order (cents; the last row equals the invoice balance).
    let running = billed;
    for (const r of counted) { running -= r.amount; r.balanceAfter = running; }

    const balance = billed - settled;
    const status = balance >= TOL ? 'open' : balance <= -TOL ? 'credit' : 'settled';
    const inv = {
      ...base, issued, due: dayOf(o.payment_due_date), terms: o.payment_terms || '',
      scope: scopeText(itemsByOrder.get(o.id)),
      billed, settled, balance, status, payments: counted,
      legacyDate: legacy, adjustedAfter: deltaAfter !== 0 ? deltaAfter : 0,
    };
    if (legacy) legacyDate.push({ ...base, amount: billed, detail: 'No recorded issue date; created date used' });
    if (deltaAfter !== 0) adjustedAfter.push({ ...base, amount: deltaAfter, detail: `Corrected after the cutoff by ${money(deltaAfter).toLocaleString('en-KE')}; shown at its value on ${asAt}` });
    invoices.push(inv);
  }

  invoices.sort((a, b) => a.company.localeCompare(b.company) || a.issued.localeCompare(b.issued) || a.invoice_number.localeCompare(b.invoice_number));

  // ── opening balances ────────────────────────────────────────────────────────
  const openings = [];
  for (const c of customers) {
    const amt = toCents(c.opening_balance);
    const d = dayOf(c.opening_balance_date);
    if (amt !== 0 && (!d || d <= asAt)) {
      openings.push({ customerId: c.id, company: c.name, amount: amt, date: d, detail: d ? `Brought forward ${d}` : 'Brought forward (undated)' });
    }
  }

  // ── scope ───────────────────────────────────────────────────────────────────
  const inScope = invoices.filter(i => scope === 'all' || i.status !== 'settled');
  const outOfScope = invoices.filter(i => !inScope.includes(i));
  // Payments are listed strictly by date received (then company, invoice, id), never grouped by invoice; # follows that order.
  const payRows = inScope.flatMap(i => i.payments)
    .sort((a, b) => a.date.localeCompare(b.date) || a.company.localeCompare(b.company) || a.invoice_number.localeCompare(b.invoice_number) || String(a.id).localeCompare(String(b.id)));
  payRows.forEach((p, k) => { p.seq = k + 1; });

  const invoiceBilledById = new Map(inScope.map(i => [i.orderId, i.billed]));
  // Receipts as received. A receipt is one real lump (e.g. cash picked up and banked once) applied across several invoices; every other
  // payment is its own receipt. Receipts are numbered by date received; each payment row keeps its own invoice, amount and balance after.
  const receiptMeta = new Map(receipts.map(r => [r.id, r]));
  const receiptGroups = new Map();
  for (const p of payRows) {
    const key = p.receiptId && receiptMeta.has(p.receiptId) ? p.receiptId : `p:${p.id}`;
    if (!receiptGroups.has(key)) receiptGroups.set(key, []);
    receiptGroups.get(key).push(p);
  }
  const receiptRows = [...receiptGroups.entries()].map(([key, rows]) => {
    const meta = receiptMeta.get(key) || null;
    const amount = sum(rows, r => r.amount);
    const methods = [...new Set(rows.map(r => r.method))];
    const banked = [...new Set(rows.map(r => r.banked_date || ''))];
    return {
      key, rows, meta, amount, date: rows[0].date, firstSeq: rows[0].seq,
      reference: meta ? meta.reference : rows[0].reference,
      method: methods.length === 1 ? methods[0] : 'Mixed',
      banked_date: banked.length === 1 && banked[0] ? banked[0] : null,
      total: meta ? toCents(meta.total) : amount,
    };
  }).sort((a, b) => a.date.localeCompare(b.date) || a.firstSeq - b.firstSeq);
  receiptRows.forEach((r, k) => { r.seq = k + 1; r.rows.forEach(p => { p.receiptSeq = r.seq; p.receiptPart = r.rows.length > 1; }); });
  // Payment rows follow their receipt, so the parts of one lump sit together; # follows this final order.
  const payRowsOrdered = receiptRows.flatMap(r => r.rows);
  payRowsOrdered.forEach((p, k) => { p.seq = k + 1; });

  // ── figures ─────────────────────────────────────────────────────────────────
  const outstandingOf = list => sum(list, i => Math.max(0, i.balance));
  const creditOf = list => sum(list, i => Math.max(0, -i.balance));
  const openPos = sum(openings, o => Math.max(0, o.amount));
  const openNeg = sum(openings, o => Math.max(0, -o.amount));

  const totals = {
    invoiceCount: inScope.length,
    billed: sum(inScope, i => i.billed),
    settled: sum(inScope, i => i.settled),
    outstanding: outstandingOf(inScope) + openPos,
    credit: creditOf(inScope) + openNeg,
    opening: sum(openings, o => o.amount),
  };
  const allTime = {
    billed: sum(invoices, i => i.billed),
    settled: sum(invoices, i => i.settled),
    outstanding: outstandingOf(invoices) + openPos,
  };

  const ageingRows = [];                                             // open invoices (+ positive opening balances, undated)
  for (const i of inScope) if (i.balance > 0) ageingRows.push({ kind: 'invoice', bucket: ageingBucket({ payment_due_date: i.due }, asAt), amount: i.balance, inv: i });
  for (const o of openings) if (o.amount > 0) ageingRows.push({ kind: 'opening', bucket: 'nodate', amount: o.amount, opening: o });

  // ── drill-down records ──────────────────────────────────────────────────────
  const drill = {};
  const INV_COLS = ['company', 'invoice_number', 'order_num', 'issued', 'due', 'terms', 'scope', 'billed', 'settled', 'balance'];
  const PAY_COLS = ['company', 'date', 'invoice_number', 'reference', 'method', 'banked_date'];
  const detailOf = i => [
    i.adjustedAfter ? `Corrected after the cutoff; shown at ${money(i.billed).toLocaleString('en-KE')}` : '',
    i.legacyDate ? 'No recorded issue date; created date used' : '',
    i.payments.some(p => p.reversedOn) ? 'Includes a payment reversed after the cutoff' : '',
  ].filter(Boolean).join('; ');

  const invRow = (i, amount) => ({
    key: `inv:${i.orderId}`, orderId: i.orderId, company: i.company, customerId: i.customerId,
    invoice_number: i.invoice_number, order_num: i.order_num, issued: i.issued, due: i.due, terms: termsLabel(i.terms), scope: i.scope,
    billed: money(i.billed), settled: money(i.settled), balance: money(i.balance), amount: money(amount), detail: detailOf(i),
  });
  const payRow = p => ({
    key: `pay:${p.id}`, orderId: p.orderId, company: p.company, customerId: p.customerId, date: p.date,
    invoice_number: p.invoice_number, order_num: p.order_num, reference: p.reference, method: p.method, banked_date: p.banked_date,
    amount: money(p.amount), detail: p.reversedOn ? `Reversed ${p.reversedOn}, after the cutoff, so still counted` : '',
  });
  const openRow = o => ({
    key: `open:${o.customerId}`, orderId: null, company: o.company, customerId: o.customerId, invoice_number: 'Opening balance', order_num: '',
    issued: o.date, due: null, terms: '', scope: 'Balance brought forward from before the system', billed: null, settled: null, balance: money(o.amount), amount: money(o.amount), detail: o.detail,
  });
  const listRow = (r, detail) => ({
    key: `x:${r.orderId || r.id}`, orderId: r.orderId, company: r.company, customerId: r.customerId, invoice_number: r.invoice_number, order_num: r.order_num,
    issued: null, due: null, terms: '', scope: '', billed: null, settled: null, balance: null, amount: money(r.amount), detail: detail || r.detail || '',
  });

  const groupsOf = rows => {
    const m = new Map();
    for (const r of rows) {
      const key = r.customerId;
      const label = customerNameCounts.get(r.company) > 1 ? `${r.company} · ${key}` : r.company;
      const g = m.get(key) || { key, label, total: 0, count: 0 };
      g.total += Math.round(r.amount * 100); g.count += 1; m.set(key, g);
    }
    return [...m.values()].map(g => ({ ...g, total: money(g.total) }));
  };
  const addDrill = (id, { title, basis, kind, amountLabel, rows, columns }) => {
    const total = money(sum(rows, r => Math.round(r.amount * 100)));
    drill[id] = { id, title, basis, kind, amountLabel, columns, rows, total, count: rows.length, groups: groupsOf(rows) };
  };
  const asAtLabel = `as at ${asAt}`;
  const scopeLabel = SCOPE_LABELS[scope].toLowerCase();
  const sharedBasis = `Same cutoff (${asAt}), companies and scope (${scopeLabel}) as the figure you clicked.`;

  const mkInvoiceDrills = (prefix, titleSuffix, list, extraOpenings) => {
    addDrill(`${prefix}invoiceCount`, {
      title: `Invoices${titleSuffix}`, kind: 'count', amountLabel: 'Invoices', columns: INV_COLS,
      basis: sharedBasis, rows: list.map(i => invRow(i, 100)),
    });
    addDrill(`${prefix}billed`, {
      title: `Billed${titleSuffix}`, kind: 'invoices', amountLabel: 'Billed', columns: INV_COLS,
      basis: `Issued invoice amounts ${asAtLabel}, after removing corrections recorded later. ${sharedBasis}`,
      rows: list.map(i => invRow(i, i.billed)),
    });
    addDrill(`${prefix}settled`, {
      title: `Settled to date${titleSuffix}`, kind: 'payments', amountLabel: 'Amount', columns: PAY_COLS,
      basis: `Payments dated on or before ${asAt} and not reversed by then. ${sharedBasis} Non-cash settlements are not yet recorded in the tracker, so everything shown here is a recorded payment.`,
      rows: list.flatMap(i => i.payments).map(payRow),
    });
    addDrill(`${prefix}outstanding`, {
      title: `Outstanding${titleSuffix}`, kind: 'invoices', amountLabel: 'Balance', columns: INV_COLS,
      basis: `Billed minus settled for each invoice with a balance${extraOpenings.length ? ', plus opening balance brought forward' : ''}. Overpaid invoices are not netted off (see Unapplied credit). ${sharedBasis}`,
      rows: [...list.filter(i => i.balance > 0).map(i => invRow(i, i.balance)), ...extraOpenings.filter(o => o.amount > 0).map(openRow)],
    });
  };

  mkInvoiceDrills('', '', inScope, openings);
  for (const c of customers) {
    mkInvoiceDrills(`company:${c.id}:`, ` — ${c.name}`, inScope.filter(i => i.customerId === c.id), openings.filter(o => o.customerId === c.id));
  }
  addDrill('unapplied', {
    title: 'Receipts awaiting an invoice', kind: 'payments', amountLabel: 'Amount', columns: PAY_COLS,
    basis: `Recorded receipts by ${asAt} on orders not yet invoiced at that date. Not netted against other invoices or included in Settled.`,
    rows: unapplied.map(payRow),
  });
  addDrill('credit', {
    title: 'Unapplied credit', kind: 'invoices', amountLabel: 'Credit', columns: INV_COLS,
    basis: `Invoices paid more than billed${openNeg ? ' and negative opening balances' : ''}. Credit is never applied to another invoice or another company automatically. ${sharedBasis}`,
    rows: [...inScope.filter(i => i.balance < 0).map(i => invRow(i, -i.balance)), ...openings.filter(o => o.amount < 0).map(o => ({ ...openRow(o), amount: money(-o.amount) }))],
  });
  addDrill('opening', {
    title: 'Opening balance', kind: 'invoices', amountLabel: 'Balance', columns: INV_COLS,
    basis: 'Balance brought forward on the customer profile. This is separate from invoice settlements; no receipt is allocated to it by this report.',
    rows: openings.map(openRow),
  });

  for (const b of AGEING_BUCKETS) {
    const key = b.key;
    const rows = ageingRows.filter(r => r.bucket === key).map(r => (r.kind === 'invoice' ? invRow(r.inv, r.amount) : openRow(r.opening)));
    addDrill(`ageing:${key}`, {
      title: `${key === 'nodate' ? 'Undated' : b.label} (outstanding by due date)`, kind: 'invoices', amountLabel: 'Balance', columns: INV_COLS,
      basis: `Open balances ${asAtLabel} grouped by days past the payment due date${key === 'nodate' ? '; invoices with no due date and opening balances are shown here instead of being guessed' : ''}. ${sharedBasis}`,
      rows,
    });
  }

  addDrill('allTime:billed', {
    title: 'All time — billed', kind: 'invoices', amountLabel: 'Billed', columns: INV_COLS,
    basis: `Every invoice issued up to ${asAt} for the selected companies, regardless of the scope filter.`,
    rows: invoices.map(i => invRow(i, i.billed)),
  });
  addDrill('allTime:settled', {
    title: 'All time — settled', kind: 'payments', amountLabel: 'Amount', columns: PAY_COLS,
    basis: `Every counted payment on those invoices up to ${asAt}.`,
    rows: invoices.flatMap(i => i.payments).map(payRow),
  });
  addDrill('allTime:outstanding', {
    title: 'All time — outstanding', kind: 'invoices', amountLabel: 'Balance', columns: INV_COLS,
    basis: `Open balances on every invoice issued up to ${asAt}${openPos ? ', plus opening balance' : ''}.`,
    rows: [...invoices.filter(i => i.balance > 0).map(i => invRow(i, i.balance)), ...openings.filter(o => o.amount > 0).map(openRow)],
  });
  addDrill('settledEarlier', {
    title: 'Invoices not listed (already settled)', kind: 'invoices', amountLabel: 'Billed', columns: INV_COLS,
    basis: 'Invoices fully paid at the cutoff, left out of the register by the "Outstanding invoices only" scope.',
    rows: outOfScope.map(i => invRow(i, i.billed)),
  });

  // notes: things the reader should know, each with its own records
  const notes = [];
  notes.push({ code: 'payment_basis', level: 'info', count: 0, message: 'Only recorded payments count towards settlement. In-kind settlements are not supported and must not be recorded as cash.' });
  const note = (code, level, message, list, mapRow) => {
    if (!list.length) return;
    addDrill(`note:${code}`, { title: message, kind: 'notes', amountLabel: 'Amount', columns: ['company','invoice_number','order_num','issued'], basis: 'Records behind this note.', rows: list.map(mapRow) });
    notes.push({ code, level, message, count: list.length, total: drill[`note:${code}`].total, drill: `note:${code}` });
  };
  note('cancelled', 'info', `${excluded.cancelled.length} cancelled order${excluded.cancelled.length === 1 ? '' : 's'} left out`, excluded.cancelled, r => listRow(r));
  note('suspended', 'info', `${excluded.suspended.length} suspended order${excluded.suspended.length === 1 ? '' : 's'} left out`, excluded.suspended, r => listRow(r));
  note('not_invoiced', 'info', `${excluded.not_invoiced.length} order${excluded.not_invoiced.length === 1 ? ' has' : 's have'} no invoice yet, so not on the statement`, excluded.not_invoiced, r => listRow(r));
  note('issued_after', 'info', `${excluded.issued_after.length} invoice${excluded.issued_after.length === 1 ? ' was' : 's were'} issued after ${asAt}`, excluded.issued_after, r => listRow(r));
  note('legacy_date', 'warn', `${legacyDate.length} invoice${legacyDate.length === 1 ? ' has' : 's have'} no recorded issue date (created date used)`, legacyDate, r => listRow(r));
  note('adjusted_after', 'warn', `${adjustedAfter.length} invoice${adjustedAfter.length === 1 ? ' was' : 's were'} corrected after ${asAt}; shown at ${asAt} value`, adjustedAfter, r => listRow(r));
  note('reversed_later', 'warn', `${reversedLater.length} payment${reversedLater.length === 1 ? ' was' : 's were'} reversed after ${asAt} and still counted`, reversedLater, r => ({ ...listRow(r), key: `x:${r.id}`, issued: r.date }));
  note('payment_after', 'info', `${payAfterCutoff.length} payment${payAfterCutoff.length === 1 ? ' is' : 's are'} dated after ${asAt} and not counted`, payAfterCutoff, r => ({ ...listRow(r), key: `x:${r.id}`, issued: r.date }));
  note('unverifiable', 'warn', 'Invoice history could not be verified. Client export is blocked.', unverifiable, r => listRow(r));
  const openingUnverified = historical && openings.length > 0;
  if (openingUnverified) notes.push({ code: 'opening_unverified', level: 'warn', count: openings.length, drill: 'opening', message: 'Opening balances use current profile values; their change history cannot be verified. Client export is blocked.' });
  if (historical) {
    notes.push({
      code: 'historical', level: 'warn', count: 0, total: 0,
      message: 'Past-date figures use recorded suspension events, invoice corrections, payment dates and reversals. Profile details and invoice scope text are current; changes never recorded in the system cannot be reconstructed.',
    });
  }

  // ── companies ───────────────────────────────────────────────────────────────
  const companies = customers.map(c => {
    const list = inScope.filter(i => i.customerId === c.id);
    const ops = openings.filter(o => o.customerId === c.id);
    return {
      id: c.id, name: c.name,
      invoiceCount: list.length,
      billed: money(sum(list, i => i.billed)),
      settled: money(sum(list, i => i.settled)),
      outstanding: money(outstandingOf(list) + sum(ops, o => Math.max(0, o.amount))),
      credit: money(creditOf(list) + sum(ops, o => Math.max(0, -o.amount))),
      opening: money(sum(ops, o => o.amount)),
      drill: { billed: `company:${c.id}:billed`, settled: `company:${c.id}:settled`, outstanding: `company:${c.id}:outstanding`, invoiceCount: `company:${c.id}:invoiceCount` },
    };
  }).sort((a, b) => a.name.localeCompare(b.name));

  // ── self-check: every figure equals the sum of the records behind it ────────
  const checks = [
    ['billed', money(totals.billed)], ['settled', money(totals.settled)], ['outstanding', money(totals.outstanding)],
    ['credit', money(totals.credit)], ['opening', money(totals.opening)], ['invoiceCount', totals.invoiceCount],
    ['allTime:billed', money(allTime.billed)], ['allTime:settled', money(allTime.settled)], ['allTime:outstanding', money(allTime.outstanding)],
    ...companies.flatMap(c => [[`company:${c.id}:billed`, c.billed], [`company:${c.id}:settled`, c.settled], [`company:${c.id}:outstanding`, c.outstanding], [`company:${c.id}:invoiceCount`, c.invoiceCount]]),
  ];
  for (const [id, figure] of checks) {
    if (Math.abs(drill[id].total - figure) > 0.004) throw new Error(`Statement does not reconcile: ${id} is ${figure} but its records add up to ${drill[id].total}.`);
  }
  const ageing = AGEING_BUCKETS.map(b => ({
    key: b.key, label: b.key === 'nodate' ? 'Undated' : b.label,
    amount: drill[`ageing:${b.key}`].total, count: drill[`ageing:${b.key}`].count, drill: `ageing:${b.key}`,
  }));
  if (Math.abs(sum(ageing, a => Math.round(a.amount * 100)) - totals.outstanding) > 0) {
    throw new Error('Statement does not reconcile: ageing buckets do not add up to the outstanding total.');
  }
  if (Math.abs(sum(companies, c => Math.round(c.outstanding * 100)) - totals.outstanding) > 0
    || Math.abs(sum(companies, c => Math.round(c.billed * 100)) - totals.billed) > 0
    || Math.abs(sum(companies, c => Math.round(c.settled * 100)) - totals.settled) > 0) {
    throw new Error('Statement does not reconcile: company subtotals do not add up to the combined total.');
  }

  return {
    asAt, scope, scopeLabel: SCOPE_LABELS[scope],
    historical, provisional: openingUnverified || unverifiable.length > 0,
    companies,
    totals: {
      invoiceCount: totals.invoiceCount, billed: money(totals.billed), settled: money(totals.settled),
      outstanding: money(totals.outstanding), credit: money(totals.credit), opening: money(totals.opening),
    },
    allTime: { billed: money(allTime.billed), settled: money(allTime.settled), outstanding: money(allTime.outstanding) },
    settledEarlier: { count: outOfScope.length, billed: money(sum(outOfScope, i => i.billed)), settled: money(sum(outOfScope, i => i.settled)) },
    ageing,
    invoices: inScope.map(i => ({
      orderId: i.orderId, company: i.company, customerId: i.customerId, invoice_number: i.invoice_number, order_num: i.order_num,
      scope: i.scope, issued: i.issued, terms: termsLabel(i.terms), due: i.due, billed: money(i.billed), settled: money(i.settled),
      balance: money(i.balance), status: i.status, ageing: i.balance > 0 ? ageingBucket({ payment_due_date: i.due }, asAt) : null,
      flags: { adjustedAfterCutoff: i.adjustedAfter !== 0, legacyIssueDate: i.legacyDate },
    })),
    openingBalances: openings.map(o => ({ customerId: o.customerId, company: o.company, amount: money(o.amount), date: o.date })),
    payments: payRowsOrdered.map(p => ({
      id: p.id, orderId: p.orderId, company: p.company, customerId: p.customerId, date: p.date,
      invoice_number: p.invoice_number, order_num: p.order_num, reference: p.reference, method: p.method,
      banked_date: p.banked_date, amount: money(p.amount), reversedAfterCutoff: !!p.reversedOn,
      seq: p.seq, balanceAfter: money(p.balanceAfter), receiptSeq: p.receiptSeq, receiptPart: p.receiptPart,
    })),
    receipts: receiptRows.map(r => ({
      seq: r.seq, date: r.date, reference: r.reference, method: r.method, banked_date: r.banked_date, note: r.meta?.note || null,
      amount: money(r.amount), total: money(r.total), partial: r.total !== r.amount, grouped: r.rows.length > 1, reversedAfterCutoff: r.rows.some(p => p.reversedOn),
      invoiceCount: new Set(r.rows.map(p => p.invoice_number)).size,
      appliedTo: r.rows.length === 1 ? r.rows[0].invoice_number : null,
      lines: r.rows.map(p => ({
        id: p.id, orderId: p.orderId, company: p.company, invoice_number: p.invoice_number, order_num: p.order_num,
        amount: money(p.amount), balanceAfter: money(p.balanceAfter),
        invoiceBilled: money(invoiceBilledById.get(p.orderId) ?? 0),
      })),
    })),
    notes,
    drill,
    unappliedReceipts: drill.unapplied.rows,
  };
}

// ── CSV (same object as the preview and the PDF) ──────────────────────────────

const fix2 = n => n ?? '';

export const STATEMENT_CSV_HEADER = [
  'Record', 'Company', 'Invoice', 'Order', 'Scope', 'Issued / date', 'Terms', 'Due', 'Reference', 'Method', 'Billed', 'Settled', 'Balance', 'Ageing',
];

/** One flat CSV: invoice rows, opening balances, payment rows, then totals. Amounts have 2 decimals. */
export function statementToCsv(st) {
  const ageLabel = k => (k ? (AGEING_BUCKETS.find(b => b.key === k)?.label || k) : '');
  const rows = [];
  rows.push(['Account statement', `As at ${st.asAt}`, st.scopeLabel, `Companies: ${st.companies.map(c => c.name).join('; ')}`]);
  rows.push(STATEMENT_CSV_HEADER);
  for (const i of st.invoices) {
    rows.push(['Invoice', i.company, i.invoice_number, i.order_num, i.scope, i.issued, i.terms, i.due || '', '', '', fix2(i.billed), fix2(i.settled), fix2(i.balance), i.ageing === 'nodate' ? 'Undated' : ageLabel(i.ageing)]);
  }
  for (const o of st.openingBalances) {
    rows.push(['Opening balance', o.company, '', '', 'Brought forward', o.date || '', '', '', '', '', '', '', fix2(o.amount), o.amount > 0 ? 'Undated' : '']);
  }
  for (const p of st.payments) {
    rows.push(['Payment', p.company, p.invoice_number, p.order_num, '', p.date, '', '', p.reference, p.method, '', fix2(p.amount), '', '']);
  }
  for (const p of st.unappliedReceipts) {
    rows.push(['Receipt awaiting invoice', p.company, '', p.order_num, '', p.date, '', '', p.reference, p.method, '', p.amount, '', '']);
  }
  for (const c of st.companies) {
    rows.push(['Company subtotal', c.name, '', '', '', '', '', '', '', '', fix2(c.billed), fix2(c.settled), fix2(c.outstanding), '']);
  }
  rows.push(['TOTAL', 'All companies', '', '', '', '', '', '', '', '', fix2(st.totals.billed), fix2(st.totals.settled), fix2(st.totals.outstanding), '']);
  if (st.totals.credit > 0) rows.push(['Unapplied credit', 'All companies', '', '', '', '', '', '', '', '', '', '', fix2(st.totals.credit), '']);
  for (const n of st.notes) rows.push(['Note', '', '', '', n.message]);
  return rows.map(r => r.map(v => csvCell(v, { decimals: 2 })).join(',')).join('\r\n');
}
