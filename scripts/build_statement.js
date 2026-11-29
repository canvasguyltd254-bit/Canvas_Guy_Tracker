'use strict';
/**
 * scripts/build_statement.js
 *
 * Renders a consolidated account statement PDF (portrait A4, styled to match the KNP account status sample) from the object produced by
 * shared/lib/reports/accountStatement.js. It does NO arithmetic of its own on money: every figure
 * printed is a field of that object, so the PDF, the on-screen preview and the CSV cannot disagree.
 *
 * Run through scripts/run_statement.js (child process) so pdfkit stays outside webpack.
 */
const PDFDocument = require('pdfkit');
const nodePath = require('path');
const nodeFs = require('fs');

const MM = 2.8346;
// Matches the KNP account status sample: portrait A4, slim coral band, solid colour cards,
// black table heads, light-grey zebra rows, black total bars.
const CORAL = '#E8512A', WHITE = '#FFFFFF', BLACK = '#000000', GREEN_CARD = '#2E7D32';
const ZEBRA = '#F5F5F5', SUBTOT = '#E6E6E6', TOTAL_FILL = '#111111', RULE = '#CCCCCC';
const INK = '#181818', MUTED = '#6B7280', DGRAY = '#444444', AMBER = '#B7791F';
const W = 595.28, H = 841.89, M = 42.5, CW = W - 2 * M, BOTTOM = 40;
const HEAD_H = 21, TOT_H = 26, ROW2 = 25.5, ROW3 = 34, ROW1 = 20;

const kes = n => Math.round((Number(n) || 0) * 100) / 100;
const fmt = n => kes(n).toLocaleString('en-KE', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function fmtDay(s) {
  if (!s) return '—';
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s));
  if (!m) return String(s);
  return `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[1]}`;
}

function rect(doc, x, y, w, h, color) { doc.save().rect(x, y, w, h).fill(color).restore(); }
function fit(doc, str, maxW, font, size) {
  doc.font(font).fontSize(size);
  let s = String(str ?? '');
  while (s.length > 1 && doc.widthOfString(s) > maxW) s = s.slice(0, -2) + '…';
  return s;
}
// One line of text inside a cell of width w starting at x (6pt inner padding), optionally right-aligned.
function put(doc, str, x, y, { font = 'Helvetica', size = 7, color = DGRAY, w, right = false, pad = 5.7 } = {}) {
  const s = w ? fit(doc, str, w - 2 * pad, font, size) : String(str ?? '');
  doc.font(font).fontSize(size).fillColor(color);
  const tw = doc.widthOfString(s);
  doc.text(s, right ? x + w - pad - tw : x + pad, y, { lineBreak: false });
}

function brandBand(doc) {
  rect(doc, 0, 0, W, 36.5, CORAL);
  put(doc, 'CANVAS GUY LIMITED', M - 5.7, 15.5, { font: 'Helvetica-Bold', size: 11, color: WHITE });
  put(doc, 'Ruiru - Gwa Kairo Thome Rd, Kiambu County. holla@canvasguy.co.ke. 0713 196 650.', W - M - 330 + 5.7, 17, { size: 6.5, color: WHITE, right: true, w: 330 });
  return 36.5;
}
function compactBand(doc, title) {
  rect(doc, 0, 0, W, 26, CORAL);
  put(doc, 'CANVAS GUY LIMITED', M - 5.7, 9, { font: 'Helvetica-Bold', size: 9, color: WHITE });
  put(doc, title.toUpperCase(), W - M - 300 + 5.7, 10, { font: 'Helvetica-Bold', size: 6.8, color: WHITE, right: true, w: 300 });
  return 26 + 20;
}

function cards(doc, y, list) {
  const gap = 8, n = list.length, w = (CW - gap * (n - 1)) / n, h = 41;
  list.forEach((c, i) => {
    const x = M + i * (w + gap);
    rect(doc, x, y, w, h, c.fill);
    put(doc, c.label, x - 5.7 + 11.4, y + 9, { size: 7, color: WHITE });
    put(doc, c.value, x - 5.7 + 11.4, y + 19, { font: 'Helvetica-Bold', size: 13, color: WHITE, w: w - 4 });
    if (c.sub) put(doc, c.sub, x - 5.7 + 11.4, y + 32.5, { size: 6.2, color: WHITE, w: w - 4 });
  });
  return y + h + 22;
}

function heading(doc, y, label) {
  doc.font('Helvetica-Bold').fontSize(9.5).fillColor(CORAL).text(label.toUpperCase(), M, y, { lineBreak: false });
  return y + 17;
}
function headRow(doc, y, cols) {
  rect(doc, M, y, CW, HEAD_H, BLACK);
  cols.forEach(c => put(doc, c.h, c.x, y + 7, { font: 'Helvetica-Bold', size: 7, color: WHITE, right: !!c.r, w: c.w }));
  return y + HEAD_H;
}
// cell value: string | { l: [line1, line2, line3], bold, color } ; lines may be strings or { t, bold, color }
function dataRow(doc, y, cols, v, i, { h = ROW2, fill } = {}) {
  rect(doc, M, y, CW, h, fill || (i % 2 === 0 ? ZEBRA : WHITE));
  cols.forEach(c => {
    const raw = v[c.k];
    const lines = Array.isArray(raw) ? raw : [raw];
    const n = lines.length;
    const top = y + (h - (n * 9 - 2)) / 2 - 0.5;                      // centre the block of lines in the row
    lines.forEach((ln, k) => {
      const o = (ln && typeof ln === 'object') ? ln : { t: ln };
      if (o.t === null || o.t === undefined || o.t === '') return;
      put(doc, o.t, c.x, top + k * 9, { font: o.bold ? 'Helvetica-Bold' : 'Helvetica', size: 7, color: o.color || DGRAY, right: !!c.r, w: c.w });
    });
  });
  return y + h;
}
function totalRow(doc, y, cols, v, fill = TOTAL_FILL) {
  rect(doc, M, y, CW, TOT_H, fill);
  cols.forEach(c => {
    const t = v[c.k]; if (t === undefined || t === '') return;
    put(doc, t, c.x, y + 9, { font: 'Helvetica-Bold', size: 7.5, color: WHITE, right: !!c.r, w: c.w });
  });
  return y + TOT_H;
}
// widths in pt that already add up to CW -> cumulative x
function layout(spec) { let x = M; return spec.map(c => { const o = { ...c, x }; x += c.w; return o; }); }

function buildStatementPDF({ statement: st, generatedBy = '', generatedOn = '' }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: [W, H], margin: 0, bufferPages: true, info: { Title: `Account statement as at ${st.asAt}`, Author: 'Canvas Guy Limited' } });
    const chunks = [];
    doc.on('data', c => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const multi = st.companies.length > 1;
    const accountName = multi ? `${st.companies.length} companies` : st.companies[0].name;
    let y = brandBand(doc) + 9.5;
    const ensure = (need) => { if (y + need > H - BOTTOM) { doc.addPage({ size: [W, H], margin: 0 }); y = compactBand(doc, `Account statement · ${accountName} · as at ${fmtDay(st.asAt)}`); return true; } return false; };

    // Title block
    doc.font('Helvetica-Bold').fontSize(12).fillColor(BLACK).text(`ACCOUNT STATEMENT: ${accountName.toUpperCase()}`, M, y, { lineBreak: false });
    put(doc, `As at ${fmtDay(st.asAt)}`, W - M - 160 + 5.7, y + 2.5, { size: 8, color: INK, right: true, w: 160 });
    y += 16.5;
    if (multi) {
      doc.font('Helvetica').fontSize(7.5).fillColor(DGRAY);
      const list = `Companies: ${st.companies.map(c => c.name).join('  ·  ')}`;
      const h = doc.heightOfString(list, { width: CW });
      doc.text(list, M, y, { width: CW }); y += h + 2.5;
    }
    doc.font('Helvetica').fontSize(7.5).fillColor(DGRAY).text(`Scope: ${st.scopeLabel}. Generated ${fmtDay(generatedOn)}${generatedBy ? ` by ${generatedBy}` : ''}.`, M, y, { lineBreak: false });
    y += 12;
    doc.save().moveTo(M, y).lineTo(W - M, y).lineWidth(0.5).stroke(RULE).restore();
    y += 17;

    // Summary cards
    const t = st.totals;
    y = cards(doc, y, [
      { label: `Billed (${t.invoiceCount} invoice${t.invoiceCount === 1 ? '' : 's'})`, value: `KES ${fmt(t.billed)}`, fill: BLACK },
      { label: 'Settled to date', value: `KES ${fmt(t.settled)}`, sub: `${st.payments.length} payment${st.payments.length === 1 ? '' : 's'}`, fill: GREEN_CARD },
      { label: 'Outstanding', value: `KES ${fmt(t.outstanding)}`, fill: CORAL, sub: t.credit > 0 ? `Plus KES ${fmt(t.credit)} unapplied credit` : (t.opening ? `Includes opening balance KES ${fmt(t.opening)}` : undefined) },
    ]);

    // Outstanding by payment due date
    if (t.outstanding > 0) {
      ensure(70);
      y = heading(doc, y, 'Outstanding by payment due date');
      const cw = CW / st.ageing.length;
      const CA = st.ageing.map((a, i) => ({ k: a.key, h: a.label, x: M + i * cw, w: cw, r: true }));
      y = headRow(doc, y, CA);
      const row = {}; st.ageing.forEach(a => { row[a.key] = { t: fmt(a.amount), bold: a.amount > 0 }; });
      y = dataRow(doc, y, CA, row, 1, { h: ROW1 });
      y += 20;
    }

    // Invoice register
    ensure(80);
    y = heading(doc, y, 'Invoice register');
    const C1 = layout([
      { k: 'inv', h: 'Invoice / order', w: 96 }, { k: 'scope', h: 'Scope', w: 148 }, { k: 'terms', h: 'Terms', w: 86 },
      { k: 'billed', h: 'Billed', w: 58, r: true }, { k: 'settled', h: 'Settled', w: 58, r: true }, { k: 'balance', h: 'Balance', w: CW - 96 - 148 - 86 - 58 - 58, r: true },
    ]);
    y = headRow(doc, y, C1);
    let idx = 0;
    const rowH = multi ? ROW3 : ROW2;
    for (const c of st.companies) {
      const rows = st.invoices.filter(i => i.customerId === c.id);
      const ob = st.openingBalances.find(o => o.customerId === c.id);
      if (!rows.length && !ob) continue;
      for (const i of rows) {
        if (ensure(rowH + 2)) y = headRow(doc, y, C1);
        const scopeLines = [i.scope || `Issued ${fmtDay(i.issued)}`, i.scope ? `Issued ${fmtDay(i.issued)}` : ''];
        if (multi) scopeLines.unshift({ t: c.name, bold: true, color: INK });
        y = dataRow(doc, y, C1, {
          inv: [i.invoice_number, i.order_num].filter(Boolean),
          scope: scopeLines.filter(l => (l && l.t !== undefined ? l.t : l)),
          terms: [i.terms || '—', i.due ? `due ${fmtDay(i.due)}` : 'no due date'],
          billed: fmt(i.billed), settled: fmt(i.settled),
          balance: { t: i.balance < 0 ? `(${fmt(-i.balance)}) credit` : fmt(i.balance), bold: i.balance > 0, color: i.balance < 0 ? AMBER : DGRAY },
        }, idx++, { h: rowH });
      }
      if (ob) {
        if (ensure(rowH + 2)) y = headRow(doc, y, C1);
        y = dataRow(doc, y, C1, {
          inv: ['Opening balance'], scope: multi ? [{ t: c.name, bold: true, color: INK }, 'Brought forward from before the tracker'] : ['Brought forward from before the tracker'],
          terms: [ob.date ? fmtDay(ob.date) : ''], balance: { t: fmt(ob.amount), bold: true },
        }, idx++, { h: rowH });
      }
      if (multi) {
        if (ensure(TOT_H + 2)) y = headRow(doc, y, C1);
        y = dataRow(doc, y, C1, {
          inv: [{ t: `Subtotal: ${c.name}`, bold: true, color: INK }], billed: { t: fmt(c.billed), bold: true, color: INK }, settled: { t: fmt(c.settled), bold: true, color: INK }, balance: { t: fmt(c.outstanding), bold: true, color: INK },
        }, 0, { h: ROW1 + 2, fill: SUBTOT });
      }
    }
    if (ensure(TOT_H + 2)) y = headRow(doc, y, C1);
    y = totalRow(doc, y, C1, { inv: 'TOTAL', billed: fmt(t.billed), settled: fmt(t.settled), balance: fmt(t.outstanding) });
    if (!st.invoices.length && !st.openingBalances.length) {
      put(doc, 'No invoices match this statement.', M, y + 6, { size: 7.5, color: MUTED }); y += 18;
    }
    y += 8;

    const se = st.settledEarlier;
    doc.font('Helvetica').fontSize(7).fillColor(DGRAY);
    if (st.scope === 'outstanding' && se.count > 0) {
      ensure(12);
      doc.text(`Settled earlier (not listed): ${se.count} invoice${se.count === 1 ? '' : 's'}, billed KES ${fmt(se.billed)}, paid in full.`, M, y, { lineBreak: false });
      y += 11;
    }
    ensure(12);
    doc.font('Helvetica').fontSize(7).fillColor(DGRAY).text(`All time: billed KES ${fmt(st.allTime.billed)}, settled KES ${fmt(st.allTime.settled)}, outstanding KES ${fmt(st.allTime.outstanding)}.`, M, y, { lineBreak: false });
    y += 26;

    // Payments
    if (st.payments.length) {
      ensure(80);
      y = heading(doc, y, 'Payments received');
      const C2 = layout([
        { k: 'date', h: 'Date', w: 66 }, { k: 'inv', h: 'Invoice', w: 100 }, { k: 'ref', h: 'Reference', w: 196 }, { k: 'method', h: 'Method', w: 72 },
        { k: 'amount', h: 'Amount (KES)', w: CW - 66 - 100 - 196 - 72, r: true },
      ]);
      y = headRow(doc, y, C2);
      const ph = multi ? ROW2 : ROW1 + 1;
      st.payments.forEach((p, i) => {
        if (ensure(ph + 2)) y = headRow(doc, y, C2);
        y = dataRow(doc, y, C2, {
          date: fmtDay(p.date),
          inv: multi ? [p.invoice_number, { t: p.company, bold: true, color: INK }] : [p.invoice_number],
          ref: `${p.reference || ''}${p.reversedAfterCutoff ? ' (reversed after this date)' : ''}`,
          method: p.method, amount: { t: fmt(p.amount), bold: true },
        }, i, { h: ph });
      });
      if (ensure(TOT_H + 2)) y = headRow(doc, y, C2);
      y = totalRow(doc, y, C2, { date: 'TOTAL', amount: fmt(t.settled) }, '#222222');
      y += 26;
    }

    if (st.unappliedReceipts?.length) {
      ensure(80);
      y = heading(doc, y, 'Receipts awaiting an invoice (not in settled total)');
      const C3 = layout([{ k: 'date', h: 'Date', w: 66 }, { k: 'inv', h: 'Order', w: 100 }, { k: 'ref', h: 'Reference', w: 196 }, { k: 'method', h: 'Method', w: 72 }, { k: 'amount', h: 'Amount (KES)', w: CW - 66 - 100 - 196 - 72, r: true }]);
      y = headRow(doc, y, C3);
      st.unappliedReceipts.forEach((p, i) => {
        if (ensure(ROW2 + 2)) y = headRow(doc, y, C3);
        y = dataRow(doc, y, C3, {
          date: fmtDay(p.date), inv: multi ? [p.order_num, { t: p.company, bold: true, color: INK }] : [p.order_num], ref: p.reference || '', method: p.method, amount: { t: fmt(p.amount), bold: true },
        }, i, { h: multi ? ROW2 : ROW1 + 1 });
      });
      y += 22;
    }

    // Notes
    if (st.notes.length) {
      ensure(50);
      y = heading(doc, y, 'Notes');
      for (const n of st.notes) {
        doc.font('Helvetica').fontSize(7);
        const h = doc.heightOfString(`• ${n.message}`, { width: CW - 8 });
        ensure(h + 6);
        doc.fillColor(n.level === 'warn' ? AMBER : DGRAY).text(`• ${n.message}`, M + 2, y, { width: CW - 8 });
        y += h + 4;
      }
    }

    // Footer on every page
    const range = doc.bufferedPageRange();
    for (let p = 0; p < range.count; p += 1) {
      doc.switchToPage(p);
      const fy = H - 28;
      doc.save().moveTo(M, fy - 6).lineTo(W - M, fy - 6).lineWidth(0.4).stroke(RULE).restore();
      put(doc, `Account statement as at ${fmtDay(st.asAt)}  ·  ${st.companies.map(c => c.name).join(', ')}`, M - 5.7, fy, { size: 6, color: MUTED, w: CW - 90 });
      put(doc, `Page ${p + 1} of ${range.count}`, W - M - 90 + 5.7, fy, { size: 6, color: MUTED, right: true, w: 90 });
    }
    doc.end();
  });
}

module.exports = { buildStatementPDF };
