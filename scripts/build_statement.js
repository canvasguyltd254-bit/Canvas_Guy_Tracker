'use strict';
/**
 * scripts/build_statement.js
 *
 * Renders a consolidated account statement PDF (landscape A4) from the object produced by
 * shared/lib/reports/accountStatement.js. It does NO arithmetic of its own on money: every figure
 * printed is a field of that object, so the PDF, the on-screen preview and the CSV cannot disagree.
 *
 * Run through scripts/run_statement.js (child process) so pdfkit stays outside webpack.
 */
const PDFDocument = require('pdfkit');
const nodePath = require('path');
const nodeFs = require('fs');

const LOGO_PATH = nodePath.join(__dirname, '..', 'public', 'canvas-guy-logo.png');
const HAS_LOGO = nodeFs.existsSync(LOGO_PATH);

const MM = 2.8346;
const CORAL = '#E8512A', WHITE = '#FFFFFF', LGRAY = '#F5F5F5', MGRAY = '#CCCCCC', DGRAY = '#444444';
const INK = '#181818', MUTED = '#6B7280', GREEN = '#16794A', RED = '#B42318', AMBER = '#B7791F', TINT = '#FDEDE8';
const W = 841.89, H = 595.28, M = 12 * MM, CW = W - 2 * M, BOTTOM = 16 * MM;
const ROW_H = 6.4 * MM, HEAD_H = 6.6 * MM;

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
function text(doc, str, x, y, { font = 'Helvetica', size = 7, color = DGRAY, maxW, right = false, w = 0 } = {}) {
  const s = maxW ? fit(doc, str, maxW - 2 * MM, font, size) : String(str ?? '');
  doc.font(font).fontSize(size).fillColor(color);
  const tw = doc.widthOfString(s);
  doc.text(s, right ? x + w - tw - 1.5 * MM : x + 1.5 * MM, y, { lineBreak: false });
}

function brandBand(doc) {
  const bh = 17 * MM;
  rect(doc, 0, 0, W, bh, CORAL);
  const tile = 13 * MM, tx = M, ty = (bh - tile) / 2;
  rect(doc, tx, ty, tile, tile, WHITE);
  if (HAS_LOGO) { try { doc.image(LOGO_PATH, tx + 0.6 * MM, ty + 0.6 * MM, { fit: [tile - 1.2 * MM, tile - 1.2 * MM] }); } catch (_) { /* logo is optional */ } }
  const nx = tx + tile + 4 * MM;
  doc.font('Helvetica-Bold').fontSize(12).fillColor(WHITE).text('CANVAS GUY LIMITED', nx, 4.4 * MM, { lineBreak: false });
  doc.font('Helvetica').fontSize(6.8).fillColor(WHITE).text('Colourful spaces', nx, 10 * MM, { lineBreak: false });
  text(doc, 'Ruiru - Gwa Kairo Thome Rd  |  Kiambu County, Kenya', W - M - 90 * MM, 5 * MM, { size: 6.5, color: WHITE, right: true, w: 90 * MM });
  text(doc, 'holla@canvasguy.co.ke  |  0713 196 650', W - M - 90 * MM, 8.8 * MM, { size: 6.5, color: WHITE, right: true, w: 90 * MM });
  return bh;
}
function compactBand(doc, title) {
  const bh = 10 * MM;
  rect(doc, 0, 0, W, bh, CORAL);
  text(doc, 'CANVAS GUY LIMITED', M, 3 * MM, { font: 'Helvetica-Bold', size: 8.5, color: WHITE });
  text(doc, title.toUpperCase(), W - M - 120 * MM, 3.2 * MM, { font: 'Helvetica-Bold', size: 8, color: WHITE, right: true, w: 120 * MM });
  return bh + 5 * MM;
}

function cards(doc, y, list) {
  const gap = 3 * MM, n = list.length, w = (CW - gap * (n - 1)) / n, h = 19 * MM;
  list.forEach((c, i) => {
    const x = M + i * (w + gap);
    doc.save().roundedRect(x, y, w, h, 3).fillAndStroke(c.alert ? '#FDE9E7' : LGRAY, c.alert ? '#EFC8C4' : MGRAY).restore();
    doc.font('Helvetica-Bold').fontSize(6.2).fillColor(c.alert ? RED : MUTED).text(String(c.label).toUpperCase(), x + 3.2 * MM, y + 2.6 * MM, { lineBreak: false, characterSpacing: 0.4 });
    doc.font('Helvetica-Bold').fontSize(15).fillColor(c.alert ? RED : INK).text(fit(doc, c.value, w - 6.4 * MM, 'Helvetica-Bold', 15), x + 3.2 * MM, y + 6.6 * MM, { lineBreak: false });
    if (c.sub) doc.font('Helvetica').fontSize(6.6).fillColor(c.alert ? RED : MUTED).text(fit(doc, c.sub, w - 6.4 * MM, 'Helvetica', 6.6), x + 3.2 * MM, y + 14 * MM, { lineBreak: false });
  });
  return y + h + 4 * MM;
}

function ageingBar(doc, y, ageing, total) {
  if (!(total > 0)) return y;
  const colours = { current: GREEN, d1_30: '#BA7517', d31_60: '#D85A30', d61_90: '#B42318', d90p: '#7F1D1D', nodate: '#9CA3AF' };
  text(doc, 'OUTSTANDING BY PAYMENT DUE DATE', M, y, { font: 'Helvetica-Bold', size: 6.8, color: INK });
  y += 4.4 * MM;
  rect(doc, M, y, CW, 3.6 * MM, '#EFEDE8');
  let x = M;
  ageing.forEach(a => { if (a.amount > 0) { const w = (a.amount / total) * CW; rect(doc, x, y, w, 3.6 * MM, colours[a.key] || MUTED); x += w; } });
  y += 3.6 * MM + 2.4 * MM;
  const colW = CW / ageing.length;
  ageing.forEach((a, i) => {
    const cx = M + i * colW;
    rect(doc, cx, y + 0.4 * MM, 2.2 * MM, 2.2 * MM, colours[a.key] || MUTED);
    text(doc, a.label, cx + 2.4 * MM, y, { font: 'Helvetica-Bold', size: 6.4, color: INK });
    text(doc, `KES ${fmt(a.amount)}`, cx + 2.4 * MM, y + 3.2 * MM, { size: 6.4 });
  });
  return y + 8.4 * MM;
}

function sectionBar(doc, y, label) {
  rect(doc, M, y, CW, 6 * MM, '#2A2A2A');
  text(doc, label, M, y + 1.6 * MM, { font: 'Helvetica-Bold', size: 7.4, color: WHITE });
  return y + 6 * MM;
}
function headRow(doc, y, cols) {
  rect(doc, M, y, CW, HEAD_H, CORAL);
  cols.forEach(c => text(doc, c.h, M + c.x, y + 1.9 * MM, { font: 'Helvetica-Bold', size: 6.4, color: WHITE, right: !!c.r, w: c.w }));
  return y + HEAD_H;
}
function dataRow(doc, y, cols, v, i, { fill, bold } = {}) {
  rect(doc, M, y, CW, ROW_H, fill || (i % 2 === 0 ? LGRAY : WHITE));
  cols.forEach(c => {
    const cell = v[c.k];
    const o = (cell && typeof cell === 'object') ? cell : { t: cell };
    text(doc, o.t === null || o.t === undefined || o.t === '' ? '—' : o.t, M + c.x, y + 1.7 * MM, {
      font: (o.bold ?? bold ?? c.b) ? 'Helvetica-Bold' : 'Helvetica', size: c.s || 6.8, color: o.color || DGRAY, maxW: c.w, right: !!c.r, w: c.w,
    });
  });
  return y + ROW_H;
}

const mm = (cols) => { let x = 0; return cols.map(c => { const o = { ...c, x: x * MM, w: c.w * MM }; x += c.w; return o; }); };

function buildStatementPDF({ statement: st, generatedBy = '', generatedOn = '' }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: [W, H], margin: 0, bufferPages: true, info: { Title: `Account statement as at ${st.asAt}`, Author: 'Canvas Guy Limited' } });
    const chunks = [];
    doc.on('data', c => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const accountName = st.companies.length === 1 ? st.companies[0].name : `${st.companies.length} companies`;
    const contBand = () => compactBand(doc, `Account statement · ${accountName} · as at ${fmtDay(st.asAt)}`);
    let y = brandBand(doc) + 6 * MM;
    const ensure = (need) => { if (y + need > H - BOTTOM) { doc.addPage({ size: [W, H], margin: 0 }); y = contBand(); return true; } return false; };

    // Title block
    doc.font('Helvetica-Bold').fontSize(17).fillColor(INK).text('ACCOUNT STATEMENT', M, y, { lineBreak: false });
    text(doc, `As at ${fmtDay(st.asAt)}`, W - M - 100 * MM, y + 1 * MM, { font: 'Helvetica-Bold', size: 10, color: INK, right: true, w: 100 * MM });
    y += 8 * MM;
    doc.font('Helvetica-Bold').fontSize(10.5).fillColor(CORAL).text(accountName, M, y, { lineBreak: false });
    text(doc, `Generated ${fmtDay(generatedOn)}${generatedBy ? `  |  by ${generatedBy}` : ''}`, W - M - 100 * MM, y + 1 * MM, { size: 6.8, right: true, w: 100 * MM });
    y += 6 * MM;
    if (st.companies.length > 1) {
      doc.font('Helvetica-Bold').fontSize(6.4).fillColor(MUTED).text('COMPANIES INCLUDED', M, y, { lineBreak: false, characterSpacing: 0.4 });
      y += 3.4 * MM;
      doc.font('Helvetica').fontSize(7.4).fillColor(INK);
      const list = st.companies.map(c => c.name).join('   ·   ');
      const h = doc.heightOfString(list, { width: CW });
      doc.text(list, M, y, { width: CW });
      y += h + 1.6 * MM;
    }
    doc.font('Helvetica-Bold').fontSize(6.4).fillColor(MUTED).text('SCOPE', M, y, { lineBreak: false, characterSpacing: 0.4 });
    doc.font('Helvetica-Bold').fontSize(7.4).fillColor(INK).text(st.scopeLabel, M + 12 * MM, y - 0.3 * MM, { lineBreak: false });
    y += 4.4 * MM;
    doc.save().moveTo(M, y).lineTo(W - M, y).lineWidth(0.4).stroke(MGRAY).restore();
    y += 4 * MM;

    // Summary cards
    const t = st.totals;
    y = cards(doc, y, [
      { label: `Billed (${t.invoiceCount} invoice${t.invoiceCount === 1 ? '' : 's'})`, value: `KES ${fmt(t.billed)}` },
      { label: 'Settled to date', value: `KES ${fmt(t.settled)}`, sub: `${st.payments.length} payment${st.payments.length === 1 ? '' : 's'}` },
      { label: 'Outstanding', value: `KES ${fmt(t.outstanding)}`, alert: t.outstanding > 0, sub: t.credit > 0 ? `Plus KES ${fmt(t.credit)} unapplied credit` : (t.opening ? `Includes opening balance KES ${fmt(t.opening)}` : undefined) },
    ]);
    y = ageingBar(doc, y, st.ageing, t.outstanding);

    // Invoice register
    ensure(30 * MM);
    y = sectionBar(doc, y, 'INVOICE REGISTER');
    const C1 = mm([
      { k: 'company', h: 'Company', w: 44, b: true },
      { k: 'inv', h: 'Invoice / order', w: 32 },
      { k: 'scope', h: 'Scope', w: 52 },
      { k: 'terms', h: 'Terms / due', w: 40 },
      { k: 'billed', h: 'Billed', w: 26, r: true },
      { k: 'settled', h: 'Settled', w: 26, r: true },
      { k: 'balance', h: 'Balance', w: 28, r: true },
    ]);
    const colsTotal = C1.reduce((s, c) => Math.max(s, c.x + c.w), 0);
    C1.forEach(c => { c.w = (c.w / colsTotal) * CW; });                     // stretch to the page width
    let acc = 0; C1.forEach(c => { c.x = acc; acc += c.w; });
    y = headRow(doc, y, C1);
    let idx = 0;
    for (const c of st.companies) {
      const rows = st.invoices.filter(i => i.customerId === c.id);
      const ob = st.openingBalances.find(o => o.customerId === c.id);
      if (!rows.length && !ob) continue;
      for (const i of rows) {
        if (ensure(ROW_H + 2)) y = headRow(doc, y, C1);
        const owed = i.balance > 0;
        y = dataRow(doc, y, C1, {
          company: c.name, inv: `${i.invoice_number}  ${i.order_num}`, scope: i.scope ? `${i.scope}  (issued ${fmtDay(i.issued)})` : `Issued ${fmtDay(i.issued)}`,
          terms: `${i.terms || '—'}${i.due ? `, due ${fmtDay(i.due)}` : ''}`,
          billed: fmt(i.billed), settled: fmt(i.settled),
          balance: { t: i.balance < 0 ? `(${fmt(-i.balance)}) credit` : fmt(i.balance), color: owed ? RED : (i.balance < 0 ? AMBER : GREEN), bold: true },
        }, idx++);
      }
      if (ob) {
        if (ensure(ROW_H + 2)) y = headRow(doc, y, C1);
        y = dataRow(doc, y, C1, { company: c.name, inv: 'Opening balance', scope: 'Brought forward from before the tracker', terms: ob.date ? fmtDay(ob.date) : ' ', billed: ' ', settled: ' ', balance: { t: fmt(ob.amount), bold: true, color: ob.amount > 0 ? RED : GREEN } }, idx++);
      }
      if (st.companies.length > 1) {
        if (ensure(ROW_H + 2)) y = headRow(doc, y, C1);
        y = dataRow(doc, y, C1, {
          company: { t: `Subtotal — ${c.name}`, bold: true, color: INK }, inv: ' ', scope: ' ', terms: ' ',
          billed: { t: fmt(c.billed), bold: true, color: INK }, settled: { t: fmt(c.settled), bold: true, color: INK }, balance: { t: fmt(c.outstanding), bold: true, color: INK },
        }, 0, { fill: TINT });
      }
    }
    if (ensure(ROW_H + 2)) y = headRow(doc, y, C1);
    y = dataRow(doc, y, C1, {
      company: { t: 'TOTAL', color: WHITE, bold: true }, inv: ' ', scope: ' ', terms: ' ',
      billed: { t: fmt(t.billed), color: WHITE, bold: true }, settled: { t: fmt(t.settled), color: WHITE, bold: true }, balance: { t: fmt(t.outstanding), color: WHITE, bold: true },
    }, 0, { fill: '#2A2A2A' });
    if (!st.invoices.length && !st.openingBalances.length) {
      text(doc, 'No invoices match this statement.', M, y + 1.6 * MM, { size: 7.6, color: MUTED });
      y += 7 * MM;
    }
    y += 2 * MM;

    const se = st.settledEarlier;
    if (st.scope === 'outstanding' && se.count > 0) {
      ensure(6 * MM);
      text(doc, `Settled earlier (not listed): ${se.count} invoice${se.count === 1 ? '' : 's'}, billed KES ${fmt(se.billed)}, paid in full.`, M, y, { size: 7, color: DGRAY });
      y += 4.4 * MM;
    }
    ensure(6 * MM);
    text(doc, `All time (every invoice issued up to ${fmtDay(st.asAt)}): billed KES ${fmt(st.allTime.billed)}, settled KES ${fmt(st.allTime.settled)}, outstanding KES ${fmt(st.allTime.outstanding)}.`, M, y, { font: 'Helvetica-Bold', size: 7, color: INK });
    y += 7 * MM;

    // Payments
    if (st.payments.length) {
      ensure(24 * MM);
      y = sectionBar(doc, y, 'PAYMENTS RECEIVED');
      const C2 = mm([
        { k: 'date', h: 'Date', w: 24 }, { k: 'company', h: 'Company', w: 50, b: true }, { k: 'inv', h: 'Invoice', w: 36 },
        { k: 'ref', h: 'Reference', w: 80 }, { k: 'method', h: 'Method', w: 30 }, { k: 'amount', h: 'Amount (KES)', w: 40, r: true },
      ]);
      const tot2 = C2.reduce((s, c) => Math.max(s, c.x + c.w), 0);
      C2.forEach(c => { c.w = (c.w / tot2) * CW; }); acc = 0; C2.forEach(c => { c.x = acc; acc += c.w; });
      y = headRow(doc, y, C2);
      st.payments.forEach((p, i) => {
        if (ensure(ROW_H + 2)) y = headRow(doc, y, C2);
        y = dataRow(doc, y, C2, {
          date: fmtDay(p.date), company: p.company, inv: p.invoice_number, ref: `${p.reference || ''}${p.reversedAfterCutoff ? '  (reversed after this date)' : ''}`,
          method: p.method, amount: { t: fmt(p.amount), bold: true },
        }, i);
      });
      if (ensure(ROW_H + 2)) y = headRow(doc, y, C2);
      y = dataRow(doc, y, C2, { date: { t: 'TOTAL', color: WHITE, bold: true }, company: ' ', inv: ' ', ref: ' ', method: ' ', amount: { t: fmt(t.settled), color: WHITE, bold: true } }, 0, { fill: '#2A2A2A' });
      y += 5 * MM;
    }

    if (st.unappliedReceipts?.length) {
      ensure(12 * MM);
      y = sectionBar(doc, y, 'RECEIPTS AWAITING AN INVOICE (NOT IN SETTLED TOTAL)');
      for (const p of st.unappliedReceipts) {
        ensure(ROW_H);
        text(doc, `${fmtDay(p.date)}  |  ${p.company}  |  ${p.order_num}  |  ${p.reference || p.method}`, M, y + 1.7 * MM, { maxW: CW - 38 * MM });
        text(doc, `KES ${fmt(p.amount)}`, W - M - 38 * MM, y + 1.7 * MM, { right: true, w: 38 * MM });
        y += ROW_H;
      }
      y += 3 * MM;
    }

    // Notes
    if (st.notes.length) {
      ensure(12 * MM);
      text(doc, 'NOTES', M, y, { font: 'Helvetica-Bold', size: 6.8, color: INK });
      y += 4 * MM;
      for (const n of st.notes) {
        doc.font('Helvetica').fontSize(6.8);
        const h = doc.heightOfString(`• ${n.message}`, { width: CW - 4 * MM });
        ensure(h + 2 * MM);
        doc.fillColor(n.level === 'warn' ? AMBER : DGRAY).text(`• ${n.message}`, M + 1.5 * MM, y, { width: CW - 4 * MM });
        y += h + 1.4 * MM;
      }
    }

    // Footer on every page
    const range = doc.bufferedPageRange();
    for (let p = 0; p < range.count; p += 1) {
      doc.switchToPage(p);
      const fy = H - 9 * MM;
      doc.save().moveTo(M, fy - 1.6 * MM).lineTo(W - M, fy - 1.6 * MM).lineWidth(0.3).stroke(MGRAY).restore();
      text(doc, `Account statement as at ${fmtDay(st.asAt)}  ·  ${st.companies.map(c => c.name).join(', ')}`, M, fy, { size: 6, color: MUTED, maxW: CW - 40 * MM });
      text(doc, `Page ${p + 1} of ${range.count}`, W - M - 40 * MM, fy, { size: 6, color: MUTED, right: true, w: 40 * MM });
    }
    doc.end();
  });
}

module.exports = { buildStatementPDF };
