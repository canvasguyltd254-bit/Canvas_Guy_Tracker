/**
 * GET /api/reports/account-statement?customerIds=<uuid,uuid>&asAt=YYYY-MM-DD&scope=outstanding|all
 *
 * The consolidated account statement as JSON, including the `drill` records behind every figure.
 * The PDF and CSV endpoints next to this one run the same loader and the same builder.
 *
 * Roles: admin, head_of_sales. Read-only. A failed read returns an error, never a partial statement.
 */

export const runtime = 'nodejs';

import { NextResponse } from 'next/server';
import { getAuthContext, requireRole, serviceClient } from '@/shared/lib/api-auth';
import { nairobiToday } from '@/shared/lib/reports/dateBounds';
import { buildStatementForRequest, StatementRequestError, STATEMENT_ROLES } from '@/shared/lib/reports/accountStatementLoader';

export async function GET(request) {
  try {
    const { user, role } = await getAuthContext();
    const authError = requireRole(user, role, STATEMENT_ROLES);
    if (authError) return authError;

    const statement = await buildStatementForRequest(serviceClient, new URL(request.url).searchParams, nairobiToday());
    return NextResponse.json({ success: true, data: statement }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (err) {
    if (err instanceof StatementRequestError) return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
    console.error('GET /api/reports/account-statement:', err);
    return NextResponse.json({ error: 'Could not build the statement. Nothing was produced; please retry.' }, { status: 500 });
  }
}
