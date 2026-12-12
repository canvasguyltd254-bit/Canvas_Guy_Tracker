// UI behaviour test for the receipt forms: bundles the REAL ReceiptForms.js with esbuild, mounts in jsdom (React 19), fake fetch.
//   mkdir -p /tmp/rt && cd /tmp/rt && npm init -y && npm i esbuild jsdom
//   REPO=/path/to/repo node supabase/tests/receipt_forms.harness.mjs
import { createRequire } from 'node:module';
import { writeFileSync, statSync, readFileSync } from 'node:fs';
import path from 'node:path';
const REPO = process.env.REPO || process.cwd();
const require = createRequire('/tmp/rt/');
const esbuild = require('esbuild'); const { JSDOM } = require('jsdom');
writeFileSync('/tmp/rt/rfEntry.js', `import React, { act } from 'react'; import { createRoot } from 'react-dom/client';
import { RecordReceiptModal, GroupPaymentsModal } from '${path.join(REPO, 'modules/reports/components/ReceiptForms.js')}'; export { React, act, createRoot, RecordReceiptModal, GroupPaymentsModal };`);
await esbuild.build({ entryPoints: ['/tmp/rt/rfEntry.js'], bundle: true, platform: 'browser', format: 'iife', globalName: 'App', outfile: '/tmp/rt/out/rf.js', loader: { '.js': 'jsx' }, jsx: 'automatic', logLevel: 'error',
  nodePaths: [path.join(REPO, 'node_modules')], define: { 'process.env.NODE_ENV': '"development"' },
  plugins: [{ name: 'alias', setup(b) { b.onResolve({ filter: /^@\// }, a => { const base = path.join(REPO, a.path.slice(2)); for (const ext of ['', '.js', '/index.js']) { try { if (statSync(base + ext).isFile()) return { path: base + ext }; } catch {} } }); } }] });
const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true });
const { window } = dom;
for (const k of ['window', 'document', 'navigator', 'HTMLElement', 'Event', 'MouseEvent']) { try { globalThis[k] = window[k]; } catch { Object.defineProperty(globalThis, k, { value: window[k], configurable: true }); } }
window.IS_REACT_ACT_ENVIRONMENT = true; window.MessageChannel = MessageChannel; window.setTimeout = setTimeout; window.clearTimeout = clearTimeout;
window.eval(readFileSync('/tmp/rt/out/rf.js', 'utf8') + '; window.__App = App;');
const { React, act, createRoot, RecordReceiptModal, GroupPaymentsModal } = window.__App;

let pass = 0, fail = 0, calls = [], respond = { ok: true, status: 201, json: { success: true, data: {}, gl_warning: null } };
const ok = (n, c, x = '') => { c ? pass++ : fail++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${c ? '' : '  ' + x}`); };
globalThis.fetch = window.fetch = async (url, init) => {
  calls.push({ url, body: JSON.parse(init.body) });
  if (respond.interrupted) throw new TypeError('Connection interrupted');
  return { ok: respond.ok, status: respond.status, json: async () => respond.json };
};
const settle = async () => { for (let i = 0; i < 4; i++) await act(async () => { await new Promise(r => setTimeout(r, 10)); }); };
const q = (s) => [...document.querySelectorAll(s)];
const byText = (tag, t) => q(tag).find(e => e.textContent.trim().startsWith(t));
const click = async el => { await act(async () => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); }); await settle(); };
const type = async (el, v) => { const proto = el.tagName === 'SELECT' ? window.HTMLSelectElement.prototype : window.HTMLInputElement.prototype; await act(async () => { Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v); el.dispatchEvent(new window.Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })); }); };
const inv = (orderId, n, issued, balance, company = 'KNP') => ({ orderId, invoice_number: `INV-${n}`, order_num: `ORD-${n}`, issued, balance, company });
const ST = { invoices: [inv('o80', '0080', '2026-11-28', 1590600), inv('o64', '0064', '2026-11-02', 120800), inv('o76', '0076', '2026-11-23', 112790), inv('o66', '0066', '2026-11-05', 0)],
  payments: [] };
let root;
const mount = async el => { if (root) await act(async () => { root.unmount(); }); document.getElementById('root').innerHTML = ''; [...document.body.children].filter(e => e.id !== 'root').forEach(e => e.remove()); root = createRoot(document.getElementById('root')); await act(async () => { root.render(el); }); await settle(); };
const inputs = () => q('input');
const field = ph => inputs().find(i => i.placeholder === ph);
const applyInput = n => inputs().find(i => i.getAttribute('aria-label') === `Apply to INV-${n}`);

await mount(React.createElement(RecordReceiptModal, { statement: ST, today: '2026-12-12', onClose() {}, onDone: m => { window.__done = m; } }));
ok('only invoices with a balance are offered (the paid one is not)', !!applyInput('0080') && !!applyInput('0064') && !!applyInput('0076') && !applyInput('0066'));
ok('rows are listed oldest first', q('tbody tr').map(r => r.textContent).join('|').indexOf('INV-0064') < q('tbody tr').map(r => r.textContent).join('|').indexOf('INV-0076'));
const submit = () => byText('button', 'Record receipt');
ok('submit is disabled until the form is complete', submit().disabled);
await type(field('500000'), '500000'); await type(field('Cash pick up'), 'Cash pick up');
await click(byText('button', 'Apportion oldest first'));
ok('oldest-first split: 120,800 / 112,790 / 266,410', applyInput('0064').value === '120800' && applyInput('0076').value === '112790' && applyInput('0080').value === '266410', [applyInput('0064').value, applyInput('0076').value, applyInput('0080').value].join());
ok('the form shows it is fully applied', /Applied KES 500,000\.00 of 500,000\.00/.test(document.body.textContent));
ok('submit is enabled', !submit().disabled);
await type(applyInput('0080'), '266000');
ok('an under-applied split blocks submit and says how much is left', submit().disabled && /410.00 still to apply/.test(document.body.textContent));
await type(applyInput('0080'), '266410');
await type(applyInput('0064'), '999999');
ok('a line above the invoice balance blocks submit', submit().disabled && /more than that invoice still owes/.test(document.body.textContent));
await type(applyInput('0064'), '120800');
await click(submit());
const c = calls[0];
ok('POST /api/receipts carries date, method, reference and exactly the three lines', c && c.url === '/api/receipts' && c.body.received_on === '2026-12-12' && c.body.method === 'cash' && c.body.reference === 'Cash pick up'
  && JSON.stringify(c.body.allocations) === JSON.stringify([{ order_id: 'o64', amount: 120800 }, { order_id: 'o76', amount: 112790 }, { order_id: 'o80', amount: 266410 }]) && c.body.total === 500000, JSON.stringify(c));
ok('form sends a UUID as the submission key', /^[0-9a-f-]{36}$/.test(c?.body.request_id));
ok('success reports the receipt to the screen', /Receipt of KES 500,000\.00 recorded across 3 invoices/.test(window.__done || ''), window.__done);

calls = []; respond = { interrupted: true }; window.__done = null;
await mount(React.createElement(RecordReceiptModal, { statement: ST, today: '2026-12-12', onClose() {}, onDone: m => { window.__done = m; } }));
await type(field('500000'), '120800'); await type(field('Cash pick up'), 'Cash'); await click(byText('button', 'Apportion oldest first')); await click(submit());
ok('after a lost response the form offers a retry without reporting success', /retry here/.test(document.body.textContent) && !window.__done && !submit().disabled);
respond = { ok: true, status: 200, json: { success: true, data: { replayed: true } } };
await click(submit());
ok('the retry sends the exact same request including its submission key', calls.length === 2 && JSON.stringify(calls[0].body) === JSON.stringify(calls[1].body) && calls[0].body.request_id !== c.body.request_id);
ok('a replay is shown as already recorded', /already recorded/.test(window.__done || ''));

// a refusal from the server stays on the form with its message
calls = []; respond = { ok: false, status: 422, json: { error: 'The date received cannot be in the future' } }; window.__done = null;
await mount(React.createElement(RecordReceiptModal, { statement: ST, today: '2026-12-12', onClose() {}, onDone: m => { window.__done = m; } }));
await type(field('500000'), '120800'); await type(field('Cash pick up'), 'Cash'); await click(byText('button', 'Apportion oldest first')); await click(submit());
ok('a server refusal is shown and nothing is reported as done', /cannot be in the future/.test(document.body.textContent) && !window.__done);

// more than owed
await mount(React.createElement(RecordReceiptModal, { statement: { ...ST, invoices: [inv('o1', '1', '2026-11-01', 100)] }, today: '2026-12-12', onClose() {}, onDone() {} }));
await type(field('500000'), '150'); await click(byText('button', 'Apportion oldest first'));
ok('an amount above what is owed is flagged', /50\.00 is more than these invoices owe/.test(document.body.textContent) && byText('button', 'Record receipt').disabled);

// ── group existing payments ──
calls = []; respond = { ok: true, status: 201, json: { success: true } };
const pay = (id, inv, date, method, amount, ref = 'Cash pick up', part = false) => ({ id, invoice_number: inv, order_num: 'O', date, method, amount, reference: ref, receiptPart: part });
const GS = { payments: [pay('00000000-0000-4000-8000-000000000001', 'INV-0064', '2026-12-03', 'cash', 120800), pay('00000000-0000-4000-8000-000000000002', 'INV-0076', '2026-12-03', 'cash', 112790), pay('00000000-0000-4000-8000-000000000003', 'INV-0080', '2026-12-03', 'cash', 266410), pay('00000000-0000-4000-8000-000000000004', 'INV-0005', '2026-08-05', 'Unspecified', 700000, 'Cash Deposit'), pay('00000000-0000-4000-8000-000000000009', 'INV-X', '2026-12-03', 'cash', 5, 'in a receipt', true)] };
await mount(React.createElement(GroupPaymentsModal, { statement: GS, onClose() {}, onDone: m => { window.__done = m; } }));
ok('payments already in a receipt are not offered', q('tbody tr').length === 4);
const gbtn = () => byText('button', 'Group as one receipt');
const box = n => q('input[type=checkbox]')[n];
await click(box(0)); ok('one payment is not enough', gbtn().disabled);
await click(box(1)); await click(box(2));
ok('three same-day cash payments: reference suggested, total 500,000, enabled', field('Cash pick up').value === 'Cash pick up' && /3 selected/.test(document.body.textContent) && /500,000\.00/.test(document.body.textContent) && !gbtn().disabled);
await click(box(3));
ok('mixing a different date or method is blocked with a clear message', gbtn().disabled && /different dates/.test(document.body.textContent));
await click(box(3));
await click(gbtn());
ok('POST /api/receipts/group with the three ids and the reference', calls[0]?.url === '/api/receipts/group' && calls[0].body.payment_ids.length === 3 && calls[0].body.reference === 'Cash pick up' && /3 payments grouped as one receipt of KES 500,000\.00/.test(window.__done || ''), JSON.stringify(calls[0]) + window.__done);
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
