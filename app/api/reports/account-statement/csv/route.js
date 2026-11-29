/**
 * GET /api/reports/account-statement/csv?customerIds=…&asAt=…&scope=…
 * Same query, same loader and same builder as the preview, so the CSV matches it to the cent.
 * Roles: admin, head_of_sales.
 */

export const runtime = 'nodejs';

import { NextResponse } from 'next/server';
import { getAuthContext, requireRole, serviceClient } from '@/shared/lib/api-auth';
import { nairobiToday } from '@/shared/lib/reports/dateBounds';
import { buildStatementForRequest, StatementRequestError, STATEMENT_ROLES } from '@/shared/lib/reports/accountStatementLoader';
import { statementToCsv } from '@/shared/lib/reports/accountStatement';

export async function GET(request) {
  try {
    const { user, role } = await getAuthContext();
    const authError = requireRole(user, role, STATEMENT_ROLES);
    if (authError) return authError;

    const st = await buildStatementForRequest(serviceClient, new URL(request.url).searchParams, nairobiToday(), { exporting: true });
    const safe = st.companies.length === 1 ? st.companies[0].name.replace(/[^a-zA-Z0-9]+/g, '_') : `${st.companies.length}_companies`;
    return new NextResponse('﻿' + statementToCsv(st), {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Cache-Control': 'private, no-store',
        'Content-Disposition': `attachment; filename="Account_Statement_${safe}_${st.asAt}.csv"`,
      },
    });
  } catch (err) {
    if (err instanceof StatementRequestError) return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
    console.error('GET /api/reports/account-statement/csv:', err);
    return NextResponse.json({ error: 'Could not build the statement. No file was produced; please retry.' }, { status: 500 });
  }
}
