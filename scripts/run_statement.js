'use strict';
/**
 * scripts/run_statement.js
 * Stdin → stdout bridge: JSON { statement, generatedBy, generatedOn } in, PDF bytes out.
 * Spawned by app/api/reports/account-statement/pdf/route.js so pdfkit runs outside webpack.
 */
const { buildStatementPDF } = require('./build_statement.js');

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { raw += chunk; });
process.stdin.on('end', () => {
  let data;
  try { data = JSON.parse(raw); } catch (e) { process.stderr.write(`run_statement: invalid JSON — ${e.message}`); process.exit(1); }
  buildStatementPDF(data)
    .then(buf => { process.stdout.write(buf, () => process.exit(0)); })
    .catch(err => { process.stderr.write(err?.message || String(err)); process.exit(1); });
});
