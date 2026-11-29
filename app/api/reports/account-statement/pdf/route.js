/**
 * GET /api/reports/account-statement/pdf?customerIds=…&asAt=…&scope=…
 *
 * Builds the statement server-side (never from figures sent by the browser) and renders it with
 * scripts/build_statement.js in a child process, the same way the other report PDFs are made
 * (pdfkit stays outside webpack). Roles: admin, head_of_sales.
 */

export const runtime = 'nodejs';

import { NextResponse } from 'next/server';
import { spawn } from 'child_process';
import { join } from 'path';
import { getAuthContext, requireRole, serviceClient } from '@/shared/lib/api-auth';
import { nairobiToday } from '@/shared/lib/reports/dateBounds';
import { buildStatementForRequest, StatementRequestError, STATEMENT_ROLES } from '@/shared/lib/reports/accountStatementLoader';

function spawnPdf(payload) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(process.cwd(), 'scripts', 'run_statement.js')], { stdio: ['pipe', 'pipe', 'pipe'] });
    const out = []; const err = [];
    child.stdout.on('data', c => out.push(c));
    child.stderr.on('data', c => err.push(c));
    child.on('close', code => (code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(Buffer.concat(err).toString() || 'PDF generation failed'))));
    child.on('error', e => reject(new Error(`Failed to spawn PDF process: ${e.message}`)));
    child.stdin.write(JSON.stringify(payload), 'utf8');
    child.stdin.end();
  });
}

export async function GET(request) {
  try {
    const { user, role, displayName } = await getAuthContext();
    const authError = requireRole(user, role, STATEMENT_ROLES);
    if (authError) return authError;

    const today = nairobiToday();
    const statement = await buildStatementForRequest(serviceClient, new URL(request.url).searchParams, today, { exporting: true });
    const pdf = await spawnPdf({ statement, generatedBy: displayName || '', generatedOn: today });

    const safe = statement.companies.length === 1 ? statement.companies[0].name.replace(/[^a-zA-Z0-9]+/g, '_') : `${statement.companies.length}_companies`;
    return new NextResponse(pdf, {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Cache-Control': 'private, no-store',
        'Content-Disposition': `attachment; filename="Account_Statement_${safe}_${statement.asAt}.pdf"`,
      },
    });
  } catch (err) {
    if (err instanceof StatementRequestError) return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
    console.error('GET /api/reports/account-statement/pdf:', err);
    return NextResponse.json({ error: 'Could not build the statement PDF. No file was produced; please retry.' }, { status: 500 });
  }
}
