import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import PDFDocument from 'pdfkit';
import statementPdf from '../../../scripts/build_statement.js';
import reportPdf from '../../../scripts/build_report.js';
import layout from '../../../scripts/pdf_layout.js';

const COMPANY_A = 'East African Hospitality, Furnishings and Interior Architecture Corporation Holdings Limited';
const COMPANY_B = 'Great Rift Valley Hotels, Convention Centres and Sustainable Property Management Limited';
const PAYMENT = 'RECONCILIATION' + 'X'.repeat(120) + 'PAYMENTTAIL';
const INVOICE = 'INVOICE' + 'X'.repeat(70) + 'INVTAIL';
const ORDER = 'ORDER' + 'X'.repeat(67) + 'ORDTAIL';
const QUOTE = 'QUOTATION' + 'X'.repeat(79) + 'QUOTETAIL';
const DESCRIPTION = 'DESCRIPTION' + 'X'.repeat(93) + 'SPECTAIL';
const date = '2026-11-29';

// Observe actual PDFKit writes, including the font-specific width and page.
// Keep the real drawing enabled so the same fixture can also be rendered.
async function draw(name, generate) {
  const original = PDFDocument.prototype.text;
  const positions = [];
  const pages = new Map();
  PDFDocument.prototype.text = function (value, x, y, opts) {
    if (this.page && typeof x === 'number' && typeof y === 'number') {
      if (!pages.has(this.page)) pages.set(this.page, pages.size + 1);
      const text = String(value);
      positions.push({ text, x, y, end: x + this.widthOfString(text),
        size: this._fontSize, page: pages.get(this.page), width: this.page.width, height: this.page.height });
    }
    return original.call(this, value, x, y, opts);
  };
  try {
    const pdf = await generate();
    assert.equal(pdf.subarray(0, 4).toString(), '%PDF');
    if (process.env.PDF_LAYOUT_FIXTURES) writeFileSync(join(process.env.PDF_LAYOUT_FIXTURES, name + '.pdf'), pdf);
  } finally {
    PDFDocument.prototype.text = original;
  }
  assert.ok(positions.length > 0);
  for (const p of positions) {
    assert.ok(p.height > p.width, 'expected a portrait page');
    assert.ok(p.y >= 0 && p.y + p.size < p.height, `off-page vertically: ${p.text}`);
    assert.ok(p.x >= -0.1 && p.end <= p.width + 0.1, `off-page horizontally: ${p.text}`);
  }
  return positions;
}

function find(parts, text) {
  const p = parts.find(p => p.text === text);
  assert.ok(p, `missing text: ${text}`);
  return p;
}
function recoverReference(writes, token, { minX, maxX, size }) {
  const parts = writes.filter(p => p.x >= minX - 0.1 && p.end <= maxX + 0.1 && p.size === size && p.text !== 'Reference');
  for (const [i, part] of parts.entries()) {
    if (!token.startsWith(part.text) || part.text.length < 8) continue;
    const lines = [];
    let seen = '';
    for (const p of parts.slice(i)) {
      if (!token.startsWith(seen + p.text)) break;
      seen += p.text;
      lines.push(p);
      if (seen === token) return lines;
    }
  }
  assert.fail(`reference was clipped or outside its column: ${token.slice(0, 20)}… (${token.length} characters)`);
}

function statement(names, reference = PAYMENT) {
  const companies = names.map((name, i) => ({ id: 'c' + i, name, billed: 90, settled: 90, outstanding: 0 }));
  const total = 90 * companies.length;
  return {
    asAt: date, scope: 'all', scopeLabel: 'All invoices issued in scope', companies, ageing: [],
    totals: { billed: total, settled: total, outstanding: 0, invoiceCount: companies.length },
    invoices: companies.map(c => ({ customerId: c.id, invoice_number: INVOICE, order_num: ORDER,
      scope: 'Workshop fitout', issued: date, due: date, terms: 'Credit', billed: 90, settled: 90, balance: 0 })),
    payments: companies.map(c => ({ company: c.name, date, invoice_number: INVOICE,
      reference, method: 'Bank transfer', amount: 90, reversedAfterCutoff: true })),
    openingBalances: [], notes: [], settledEarlier: { count: 0 }, allTime: { billed: total, settled: total, outstanding: 0 },
  };
}

test('KNP statement separates a long single-company title from the cutoff date', async () => {
  const writes = await draw('statement-single', () => statementPdf.buildStatementPDF({ statement: statement([COMPANY_A]) }));
  const cutoff = find(writes, 'As at 29 Nov 2026');
  const title = writes.filter(p => p.page === 1 && p.size === 12 && p.x === layout.PORTRAIT_MARGIN);
  assert.equal(title.map(p => p.text).join(' '), 'ACCOUNT STATEMENT: ' + COMPANY_A.toUpperCase());
  assert.ok(title.length >= 2);
  assert.ok(title.every(p => p.end <= cutoff.x - 13.9));
});

test('KNP multi-company register and payments preserve long text, with continued rows across pages', async () => {
  const names = [COMPANY_A, COMPANY_B];
  const writes = await draw('statement-multi', () => statementPdf.buildStatementPDF({ statement: statement(names) }));
  const companyDisplay = writes.filter(p => p.size === 7.5 && p.x === layout.PORTRAIT_MARGIN).map(p => p.text).join(' ');
  for (const name of names) assert.ok(companyDisplay.includes(name), name);
  recoverReference(writes, INVOICE, { minX: 42.5, maxX: 138.5, size: 7 });
  const ref = recoverReference(writes, PAYMENT, { minX: 208.5, maxX: 404.5, size: 7 });
  assert.ok(ref.length >= 2);
  assert.ok(find(writes, 'Reversed after the cutoff').y > ref.at(-1).y);

  const largeRef = 'GIANTREFERENCE' + 'X'.repeat(6000) + 'BIGTAIL';
  const continued = await draw('statement-continued', () => statementPdf.buildStatementPDF({ statement: statement([COMPANY_A], largeRef) }));
  const lines = recoverReference(continued, largeRef, { minX: 208.5, maxX: 404.5, size: 7 });
  assert.ok(lines[0].page < lines.at(-1).page);
  for (const page of new Set(lines.map(l => l.page))) {
    assert.ok(continued.some(p => p.page === page && p.text === 'Reference'));
  }
});

const item = { category: 'Fitted joinery', description: DESCRIPTION, quantity: 1, unit_price: 90, net_amount: 90, gross_amount: 90 };
const order = { client: COMPANY_A, order_num: ORDER, invoice_number: INVOICE,
  contact_person: 'Workshop and site liaison', due_date: date, invoice_issued_at: date, payment_due_date: date, total_value: 90,
  delivery_address: 'Main reception, ' + COMPANY_B, delivery_instructions: 'Use the service entrance. ' + DESCRIPTION };
const payment = { description: PAYMENT, amount: 90, payment_date: date, running_balance: 0 };

for (const batched of [false, true]) {
  test(`${batched ? 'Batched' : 'Standard'} delivery PDF keeps details apart and moves signatures below continued items`, async () => {
    const repeats = batched ? 36 : 1;
    const writes = await draw(batched ? 'delivery-batch' : 'delivery-standard', () => reportPdf.buildReportPDF({
      deliveryNote: {
        order, items: Array.from({ length: repeats }, () => item), showAmounts: batched, payments: [payment],
        batch: batched ? { batch_number: 2, driver: COMPANY_B, notes: 'Unload safely. ' + PAYMENT } : null,
      },
    }));
    const company = writes.filter(p => p.size === 12 && p.x === layout.PORTRAIT_MARGIN);
    assert.equal(company.map(p => p.text).join(' '), COMPANY_A);
    assert.ok(company.every(p => p.end < p.width / 2));
    assert.ok(find(writes, 'Workshop and site liaison').y > company.at(-1).y);
    recoverReference(writes, DESCRIPTION, { minX: 135, maxX: 430, size: 6.5 });
    const signature = find(writes, 'RECEIVED BY (CLIENT)');
    if (batched) {
      assert.ok(signature.page > 1);
      recoverReference(writes, PAYMENT, { minX: 125, maxX: 553, size: 7.5 });
    }
    assert.ok(writes.some(p => p.text === 'TOTAL PIECES'));
  });
}

for (const crm of [false, true]) {
  test(`${crm ? 'CRM' : 'Order'} invoice separates bill-to columns and wraps references before amount columns`, async () => {
    const customer = { name: COMPANY_A, contact_person: 'Workshop and site liaison' };
    const payload = crm ? {
      crmInvoice: {
        invoice: { ...order, customer, quote_num: QUOTE }, vatBreakdown: { items: [item] }, paymentHistory: [payment],
        quoteHistory: [{ quote_num: QUOTE, revision: 1 }, { quote_num: 'QUO-001', revision: 2 }],
      },
    } : {
      invoicePdf: { order: { ...order, customers: customer, order_items: [item], order_payments: [payment] } },
    };
    const writes = await draw(crm ? 'invoice-crm' : 'invoice-order', () => reportPdf.buildReportPDF(payload));
    const size = crm ? 8.5 : 7;
    const x = layout.PORTRAIT_MARGIN + (crm ? 0 : 22 * 2.8346);
    const company = writes.filter(p => p.size === size && Math.abs(p.x - x) < 0.1 &&
      p.y < find(writes, 'Workshop and site liaison').y);
    assert.equal(company.map(p => p.text).join(' '), COMPANY_A);
    assert.ok(company.every(p => p.end <= p.width / 2 + 2));
    recoverReference(writes, DESCRIPTION, { minX: 60, maxX: 273, size: crm ? 7 : 6.5 });
    recoverReference(writes, PAYMENT, { minX: 110, maxX: crm ? 357 : 450, size: 7 });
    if (crm) recoverReference(writes, QUOTE, { minX: 42.5, maxX: 152, size: 7 });
  });
}

test('each invoice repeats the items table headers when long rows continue onto a new page', async () => {
  const items = Array.from({ length: 35 }, () => item);
  for (const crm of [false, true]) {
    const payload = crm ? { crmInvoice: { invoice: order, vatBreakdown: { items } } }
      : { invoicePdf: { order: { ...order, order_items: items } } };
    const writes = await draw(crm ? 'invoice-crm-continued' : 'invoice-order-continued', () => reportPdf.buildReportPDF(payload));
    const itemPages = new Set(writes.filter(p => p.text.startsWith('DESCRIPTION')).map(p => p.page));
    assert.ok(itemPages.size > 1);
    for (const page of itemPages) {
      assert.ok(writes.some(p => p.page === page && p.text === 'Description'), `missing header on page ${page}`);
    }
  }
});
