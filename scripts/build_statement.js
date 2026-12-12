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
const { PORTRAIT_MARGIN, LINE_H, CELL_PAD, wrapText: wrap } = require('./pdf_layout');

// Matches the KNP account status sample: portrait A4, slim coral band, solid colour cards,
// black table heads, light-grey zebra rows, black total bars.
const CORAL = '#E8512A', WHITE = '#FFFFFF', BLACK = '#000000', GREEN_CARD = '#2E7D32';
const ZEBRA = '#F5F5F5', SUBTOT = '#E6E6E6', TOTAL_FILL = '#111111', RULE = '#CCCCCC';
const INK = '#181818', MUTED = '#6B7280', DGRAY = '#444444', AMBER = '#B7791F';
const W = 595.28, H = 841.89, M = PORTRAIT_MARGIN, CW = W - 2 * M, BOTTOM = 40;
const HEAD_H = 21, TOT_H = 26, ROW2 = 25.5, ROW3 = 34, ROW1 = 20;
const PAD = CELL_PAD, ROW_INSET = 7;
const CONTINUATION_TOP = 46;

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
function put(doc, str, x, y, { font = 'Helvetica', size = 7, color = DGRAY, w, right = false, center = false, pad = PAD, measured = false } = {}) {
  const s = w && !measured ? fit(doc, str, w - 2 * pad, font, size) : String(str ?? '');
  doc.font(font).fontSize(size).fillColor(color);
  const tw = doc.widthOfString(s);
  doc.text(s, center ? x + (w - tw) / 2 : right ? x + w - pad - tw : x + pad, y, { lineBreak: false });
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
  return CONTINUATION_TOP;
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
  cols.forEach(c => put(doc, c.h, c.x, y + 7, { font: 'Helvetica-Bold', size: 7, color: WHITE, right: !!c.r, center: !!c.c, w: c.w }));
  return y + HEAD_H;
}
// Cell value: string, { t, bold, color }, or an array of either.
function measureRow(doc, cols, values) {
  return cols.map(c => {
    const raw = values[c.k];
    const lines = (Array.isArray(raw) ? raw : [raw]).flatMap(ln => {
      const o = ln && typeof ln === 'object' ? ln : { t: ln };
      if (o.t == null || o.t === '') return [];
      const font = o.bold ? 'Helvetica-Bold' : 'Helvetica';
      const space = c.w - 2 * PAD;
      if (c.r || c.c) {
        // Keep an amount on one line without dropping digits.
        doc.font(font).fontSize(7);
        return [{ ...o, font, size: Math.min(7, 7 * space / (doc.widthOfString(String(o.t)) || space)) }];
      }
      return wrap(doc, o.t, space, font, 7).map(t => ({ ...o, t, font, size: 7 }));
    });
    return { col: c, lines };
  });
}
function paintRow(doc, y, cells, i, h, fill) {
  rect(doc, M, y, CW, h, fill || (i % 2 === 0 ? ZEBRA : WHITE));
  cells.forEach(({ col: c, lines }) => {
    const top = y + (h - (lines.length * LINE_H - 2)) / 2 - 0.5;
    lines.forEach((o, k) => {
      if (!o.t) return;
      put(doc, o.t, c.x, top + k * LINE_H, { font: o.font, size: o.size, color: o.color || DGRAY, right: !!c.r, center: !!c.c, w: c.w, measured: true });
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

    // Statements built before receipts existed (or by hand in tests) have no receipts list: every payment is its own receipt.
    if (!st.receipts) {
      st.receipts = st.payments.map((p, k) => ({
        seq: k + 1, date: p.date, reference: p.reference, method: p.method, banked_date: p.banked_date || null, amount: p.amount, total: p.amount,
        partial: false, grouped: false, reversedAfterCutoff: !!p.reversedAfterCutoff, invoiceCount: 1, appliedTo: p.invoice_number,
        lines: [{ id: p.id, company: p.company, invoice_number: p.invoice_number, order_num: p.order_num, amount: p.amount, balanceAfter: p.balanceAfter ?? 0, invoiceBilled: 0 }],
      }));
      st.payments.forEach((p, k) => { p.receiptSeq = k + 1; p.receiptPart = false; });
    }
    const multi = st.companies.length > 1;
    const accountName = multi ? `${st.companies.length} companies` : st.companies[0].name;
    let y = brandBand(doc) + 9.5;
    const newPage = () => {
      doc.addPage({ size: [W, H], margin: 0 });
      y = compactBand(doc, `Account statement · as at ${fmtDay(st.asAt)}`);
    };
    const ensure = (need) => { if (y + need > H - BOTTOM) { newPage(); return true; } return false; };

    // Allow a row to grow; if a long paragraph exceeds a full page, carry its
    // remaining lines over with the same stripe and a repeated column header.
    function drawRow(cols, values, index, { h = ROW2, fill } = {}) {
      const cells = measureRow(doc, cols, values);
      const n = Math.max(1, ...cells.map(c => c.lines.length));
      const rowHeight = count => Math.max(h, count * LINE_H + ROW_INSET);
      const freshCapacity = H - BOTTOM - CONTINUATION_TOP - HEAD_H;
      if (rowHeight(n) <= freshCapacity && ensure(rowHeight(n))) y = headRow(doc, y, cols);
      for (let start = 0; start < n;) {
        if (ensure(rowHeight(1))) y = headRow(doc, y, cols);
        const available = Math.floor((H - BOTTOM - y - ROW_INSET) / LINE_H);
        const count = Math.min(n - start, available);
        const fragment = cells.map(c => ({ ...c, lines: c.lines.slice(start, start + count) }));
        y = paintRow(doc, y, fragment, index, rowHeight(count), fill);
        start += count;
        if (start < n) { newPage(); y = headRow(doc, y, cols); }
      }
    }

    function headerLines(value, width, { font = 'Helvetica', size = 7.5, color = DGRAY, step = 10 } = {}) {
      for (const line of wrap(doc, value, width, font, size)) {
        ensure(step);
        put(doc, line, M, y, { font, size, color, pad: 0, measured: true });
        y += step;
      }
    }

    // Title block
    const cutoff = `As at ${fmtDay(st.asAt)}`;
    const dateW = doc.font('Helvetica').fontSize(8).widthOfString(cutoff);
    put(doc, cutoff, W - M - dateW, y + 2.5, { size: 8, color: INK, right: true, w: dateW, pad: 0, measured: true });
    headerLines(`ACCOUNT STATEMENT: ${accountName.toUpperCase()}`, CW - dateW - 14, { font: 'Helvetica-Bold', size: 12, color: BLACK, step: 14 });
    y += 2.5;
    if (multi) {
      headerLines(`Companies: ${st.companies.map(c => c.name).join('  ·  ')}`, CW);
      y += 2.5;
    }
    headerLines(`Scope: ${st.scopeLabel}. Generated ${fmtDay(generatedOn)}${generatedBy ? ` by ${generatedBy}` : ''}.`, CW);
    y += 2;
    doc.save().moveTo(M, y).lineTo(W - M, y).lineWidth(0.5).stroke(RULE).restore();
    y += 17;

    // Summary cards
    ensure(55);
    const t = st.totals;
    y = cards(doc, y, [
      { label: `Billed (${t.invoiceCount} invoice${t.invoiceCount === 1 ? '' : 's'})`, value: `KES ${fmt(t.billed)}`, fill: BLACK },
      { label: 'Settled to date', value: `KES ${fmt(t.settled)}`, sub: st.receipts.some(r => r.grouped) ? `${st.receipts.length} receipt${st.receipts.length === 1 ? '' : 's'} · ${st.payments.length} invoice allocation${st.payments.length === 1 ? '' : 's'}` : `${st.payments.length} payment${st.payments.length === 1 ? '' : 's'}`, fill: GREEN_CARD },
      { label: 'Outstanding', value: `KES ${fmt(t.outstanding)}`, fill: CORAL, sub: t.credit > 0 ? `Plus KES ${fmt(t.credit)} unapplied credit` : (t.opening ? `Includes opening balance KES ${fmt(t.opening)}` : undefined) },
    ]);

    // Outstanding by payment due date
    if (t.outstanding > 0) {
      ensure(70);
      y = heading(doc, y, 'Outstanding by payment due date');
      const cw = CW / st.ageing.length;
      const CA = st.ageing.map((a, i) => ({ k: a.key, h: a.label, x: M + i * cw, w: cw, c: true }));
      y = headRow(doc, y, CA);
      const row = {}; st.ageing.forEach(a => { row[a.key] = { t: fmt(a.amount), bold: a.amount > 0 }; });
      drawRow(CA, row, 1, { h: ROW1 });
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
        const scopeLines = [i.scope || `Issued ${fmtDay(i.issued)}`, i.scope ? `Issued ${fmtDay(i.issued)}` : ''];
        if (multi) scopeLines.unshift({ t: c.name, bold: true, color: INK });
        drawRow(C1, {
          inv: [i.invoice_number, i.order_num].filter(Boolean),
          scope: scopeLines.filter(l => (l && l.t !== undefined ? l.t : l)),
          terms: [i.terms || '—', i.due ? `due ${fmtDay(i.due)}` : 'no due date'],
          billed: fmt(i.billed), settled: fmt(i.settled),
          balance: { t: i.balance < 0 ? `(${fmt(-i.balance)}) credit` : fmt(i.balance), bold: i.balance > 0, color: i.balance < 0 ? AMBER : DGRAY },
        }, idx++, { h: rowH });
      }
      if (ob) {
        drawRow(C1, {
          inv: ['Opening balance'], scope: multi ? [{ t: c.name, bold: true, color: INK }, 'Brought forward from before the tracker'] : ['Brought forward from before the tracker'],
          terms: [ob.date ? fmtDay(ob.date) : ''], balance: { t: fmt(ob.amount), bold: true },
        }, idx++, { h: rowH });
      }
      if (multi) {
        drawRow(C1, {
          inv: [{ t: 'Subtotal', bold: true, color: INK }], scope: { t: c.name, bold: true, color: INK }, billed: { t: fmt(c.billed), bold: true, color: INK }, settled: { t: fmt(c.settled), bold: true, color: INK }, balance: { t: fmt(c.outstanding), bold: true, color: INK },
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

    // Payments as received (one line per real receipt), the apportionment of any lump sum, then every payment applied to its invoice in date order.
    if (st.payments.length) {
      const methodLabel = m => ({ mpesa: 'M-PESA', 'm-pesa': 'M-PESA', cash: 'Cash', bank: 'Bank', cheque: 'Cheque' }[String(m || '').toLowerCase()] || m || '');
      const anyGrouped = st.receipts.some(r => r.grouped);
      ensure(80);
      y = heading(doc, y, anyGrouped ? 'Payments received (as received)' : 'Payments received (in date order)');
      const C2 = layout([
        { k: 'n', h: '#', w: 20 }, { k: 'date', h: 'Date', w: 56 }, { k: 'ref', h: 'Reference', w: 168 },
        { k: 'method', h: 'Method', w: 52 }, { k: 'inv', h: 'Applied to', w: 112 }, { k: 'amount', h: 'Amount (KES)', w: CW - 20 - 56 - 168 - 52 - 112, r: true },
      ]);
      y = headRow(doc, y, C2);
      st.receipts.forEach((r, i) => {
        const single = r.lines[0];
        drawRow(C2, {
          n: String(r.seq), date: fmtDay(r.date),
          ref: [r.reference, r.banked_date ? `Banked ${fmtDay(r.banked_date)}` : null, r.reversedAfterCutoff ? { t: 'Reversed after the cutoff', bold: true } : null, r.partial ? { t: `Receipt total KES ${fmt(r.total)}; the rest is applied outside this statement`, bold: true } : null],
          method: methodLabel(r.method),
          inv: r.grouped ? `${r.invoiceCount} invoice${r.invoiceCount === 1 ? '' : 's'} – see apportionment` : [single.invoice_number, multi ? { t: single.company, bold: true, color: INK } : null],
          amount: { t: fmt(r.amount), bold: true },
        }, i, { h: multi ? ROW3 : ROW2 });
      });
      if (ensure(TOT_H + 2)) y = headRow(doc, y, C2);
      y = totalRow(doc, y, C2, { date: 'TOTAL', amount: fmt(t.settled) }, '#222222');
      y += 22;

      for (const r of st.receipts.filter(x => x.grouped)) {
        ensure(110);
        y = heading(doc, y, `Apportionment of receipt #${r.seq}: ${methodLabel(r.method)} of ${fmtDay(r.date)} (KES ${fmt(r.amount)})`);
        const C4 = layout([
          { k: 'inv', h: 'Invoice', w: 100 }, { k: 'ord', h: 'Order', w: 84 }, { k: 'applied', h: 'Amount applied', w: 100, r: true },
          { k: 'billed', h: 'Invoice billed', w: 110, r: true }, { k: 'bal', h: 'Balance after', w: CW - 100 - 84 - 100 - 110, r: true },
        ]);
        y = headRow(doc, y, C4);
        r.lines.forEach((l, i) => drawRow(C4, {
          inv: [l.invoice_number, multi ? { t: l.company, bold: true, color: INK } : null], ord: l.order_num,
          applied: { t: fmt(l.amount), bold: true }, billed: fmt(l.invoiceBilled), bal: fmt(l.balanceAfter),
        }, i, { h: multi ? ROW2 : ROW1 + 1 }));
        if (ensure(TOT_H + 2)) y = headRow(doc, y, C4);
        y = totalRow(doc, y, C4, { inv: `TOTAL RECEIPT #${r.seq}`, applied: fmt(r.amount) }, '#222222');
        y += 7;
        const how = `${methodLabel(r.method)} received ${fmtDay(r.date)}${r.banked_date ? ` and banked ${fmtDay(r.banked_date)}` : ''}${r.note ? ` (${r.note})` : ''}: one receipt of KES ${fmt(r.total)}, ${r.partial ? `KES ${fmt(r.amount)} of it applied to the invoices above` : `applied across ${r.invoiceCount} invoice${r.invoiceCount === 1 ? '' : 's'} as shown`}.`;
        doc.font('Helvetica').fontSize(7);
        const hh = doc.heightOfString(how, { width: CW });
        ensure(hh + 4);
        doc.fillColor(DGRAY).text(how, M, y, { width: CW }); y += hh + 20;
      }

      ensure(80);
      y = heading(doc, y, 'Payments applied to invoices (in date order)');
      const C5 = layout([
        { k: 'date', h: 'Date', w: 56 }, { k: 'rc', h: 'Receipt #', w: 48 }, { k: 'inv', h: 'Invoice / order', w: 112 }, { k: 'ref', h: 'Reference', w: 140 },
        { k: 'applied', h: 'Applied', w: 66, r: true }, { k: 'bal', h: 'Invoice balance after', w: CW - 56 - 48 - 112 - 140 - 66, r: true },
      ]);
      y = headRow(doc, y, C5);
      const lastOfReceipt = new Set();
      st.payments.forEach((p, i) => {
        const firstOfPart = !p.receiptPart || !lastOfReceipt.has(p.receiptSeq);
        if (p.receiptPart) lastOfReceipt.add(p.receiptSeq);
        drawRow(C5, {
          date: firstOfPart ? fmtDay(p.date) : '', rc: p.receiptPart ? `${p.receiptSeq} (part)` : String(p.receiptSeq),
          inv: [p.invoice_number ? `${p.invoice_number} · ${p.order_num}` : p.order_num, multi ? { t: p.company, bold: true, color: INK } : null],
          ref: firstOfPart ? [p.reference, p.banked_date ? `Banked ${fmtDay(p.banked_date)}` : null, p.reversedAfterCutoff ? { t: 'Reversed after the cutoff', bold: true } : null] : '',
          applied: { t: fmt(p.amount), bold: true }, bal: fmt(p.balanceAfter ?? 0),
        }, i, { h: multi ? ROW3 : ROW2 });
      });
      if (ensure(TOT_H + 2)) y = headRow(doc, y, C5);
      y = totalRow(doc, y, C5, { date: 'TOTAL', applied: fmt(t.settled) }, '#222222');
      y += 8;
      doc.font('Helvetica').fontSize(7).fillColor(DGRAY);
      const note = anyGrouped ? 'Rows follow the date received; a receipt applied to several invoices is split over several rows.' : 'Rows follow the date received.';
      ensure(12); doc.text(note, M, y, { lineBreak: false }); y += 20;
    }

    if (st.unappliedReceipts?.length) {
      ensure(80);
      y = heading(doc, y, 'Receipts awaiting an invoice (not in settled total)');
      const C3 = layout([{ k: 'date', h: 'Date', w: 66 }, { k: 'inv', h: 'Order', w: 100 }, { k: 'ref', h: 'Reference', w: 196 }, { k: 'method', h: 'Method', w: 72 }, { k: 'amount', h: 'Amount (KES)', w: CW - 66 - 100 - 196 - 72, r: true }]);
      y = headRow(doc, y, C3);
      st.unappliedReceipts.forEach((p, i) => {
        drawRow(C3, {
          date: fmtDay(p.date), inv: multi ? [p.order_num, { t: p.company, bold: true, color: INK }] : [p.order_num], ref: p.reference || '', method: p.method, amount: { t: fmt(p.amount), bold: true },
        }, i, { h: multi ? ROW2 : ROW1 + 1 });
      });
      y += 22;
    }

    // Notes
    if (st.notes.length) {
      ensure(36);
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
      const footerScope = multi ? `  ·  ${accountName}` : '';
      put(doc, `Account statement as at ${fmtDay(st.asAt)}${footerScope}`, M - 5.7, fy, { size: 6, color: MUTED, w: CW - 90 });
      put(doc, `Page ${p + 1} of ${range.count}`, W - M - 90 + 5.7, fy, { size: 6, color: MUTED, right: true, w: 90 });
    }
    doc.end();
  });
}

module.exports = { buildStatementPDF };
