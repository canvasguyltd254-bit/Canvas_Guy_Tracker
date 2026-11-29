/**
 * GET  /api/reports/statement-groups        — saved groups with their member companies
 * POST /api/reports/statement-groups        — { name, customerIds[] } create a group
 *
 * A group is only a saved selection of customer profiles for the account statement. It never merges
 * profiles. Roles: admin, head_of_sales.
 */

export const runtime = 'nodejs';

import { NextResponse } from 'next/server';
import { getAuthContext, requireRole, serviceClient } from '@/shared/lib/api-auth';
import { STATEMENT_ROLES, MAX_COMPANIES } from '@/shared/lib/reports/accountStatementLoader';
import { parseGroupBody, mapGroupRpcError, shapeGroups } from '@/shared/lib/reports/statementGroups';

export async function GET() {
  try {
    const { user, role } = await getAuthContext();
    const authError = requireRole(user, role, STATEMENT_ROLES);
    if (authError) return authError;

    const { data, error } = await serviceClient
      .from('statement_groups')
      .select('id, name, created_by_name, updated_at, statement_group_members(customer_id, customers(id, name))')
      .order('name');
    if (error) {
      console.error('GET /api/reports/statement-groups:', error.message);
      return NextResponse.json({ error: 'Could not load statement groups.' }, { status: 500 });
    }
    return NextResponse.json({ groups: shapeGroups(data) });
  } catch (err) {
    console.error('GET /api/reports/statement-groups unexpected:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const { user, role, displayName } = await getAuthContext();
    const authError = requireRole(user, role, STATEMENT_ROLES);
    if (authError) return authError;

    let body;
    try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 }); }
    const parsed = parseGroupBody(body, MAX_COMPANIES);
    if (parsed.error) return NextResponse.json({ error: parsed.error, code: 'BAD_REQUEST' }, { status: 400 });

    const { data, error } = await serviceClient.rpc('save_statement_group', {
      p_group_id: null, p_name: parsed.name, p_customer_ids: parsed.customerIds, p_by: user.id, p_by_name: displayName || null,
    });
    if (error) {
      const mapped = mapGroupRpcError(error);
      if (mapped) return NextResponse.json({ error: mapped.error, code: mapped.code }, { status: mapped.status });
      console.error('POST /api/reports/statement-groups:', error.message);
      return NextResponse.json({ error: 'Could not save the group.' }, { status: 500 });
    }
    return NextResponse.json({ success: true, id: data }, { status: 201 });
  } catch (err) {
    console.error('POST /api/reports/statement-groups unexpected:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
