'use strict';

// Shared portrait PDF spacing (points), based on the statement layout.
const PORTRAIT_MARGIN = 42.5;
const LINE_H = 9;
const CELL_PAD = 5.7;

// Measure in the exact font used to draw. Break even an unbroken reference,
// preserving every character rather than replacing the tail with an ellipsis.
function wrapText(doc, value, maxW, font, size) {
  doc.font(font).fontSize(size);
  const width = s => doc.widthOfString(s);
  const result = [];
  for (const paragraph of String(value ?? '').split(/\r\n?|\n/)) {
    let line = '';
    for (const word of paragraph.trim().split(/\s+/u).filter(Boolean)) {
      const joined = line ? `${line} ${word}` : word;
      if (width(joined) <= maxW) {
        line = joined;
        continue;
      }
      if (line) result.push(line);
      line = '';
      if (width(word) <= maxW) {
        line = word;
        continue;
      }
      for (const char of word) {
        if (line && width(line + char) > maxW) {
          result.push(line);
          line = '';
        }
        line += char;
      }
    }
    result.push(line);
  }
  return result;
}

function measureText(doc, value, x, width, { font = 'Helvetica', size = 7, color = '#444444', align = 'left' } = {}) {
  return { x, width, font, size, color, align, lines: wrapText(doc, value, width, font, size) };
}

function paintText(doc, block, y, { step = LINE_H, start = 0, count = block.lines.length } = {}) {
  doc.font(block.font).fontSize(block.size).fillColor(block.color);
  block.lines.slice(start, start + count).forEach((line, i) => {
    if (!line) return;
    const slack = block.width - doc.widthOfString(line);
    const x = block.x + (block.align === 'right' ? slack : block.align === 'center' ? slack / 2 : 0);
    doc.text(line, x, y + i * step, { lineBreak: false });
  });
  return y + block.lines.length * step;
}

// Normal rows stay together. A row taller than a whole page is split with
// the same stripe and the caller's repeated table heading on each page.
function flowRow(doc, y, cells, { minHeight, bottom, freshY, nextPage, background, top = CELL_PAD, bottomPad = 3.3 }) {
  const lines = Math.max(1, ...cells.map(c => c.lines.length));
  const height = n => Math.max(minHeight, top + bottomPad + n * LINE_H);
  if (height(lines) <= bottom - freshY && y + height(lines) > bottom) y = nextPage();
  for (let start = 0; start < lines;) {
    if (y + height(1) > bottom) y = nextPage();
    const count = Math.min(lines - start, Math.floor((bottom - y - top - bottomPad) / LINE_H));
    const h = height(count);
    background(y, h);
    for (const cell of cells) paintText(doc, cell, y + top, { start, count });
    y += h;
    start += count;
    if (start < lines) y = nextPage();
  }
  return y;
}

module.exports = { PORTRAIT_MARGIN, LINE_H, CELL_PAD, wrapText, measureText, paintText, flowRow };
