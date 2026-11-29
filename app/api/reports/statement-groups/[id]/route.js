/**
 * PUT    /api/reports/statement-groups/:id  — { name, customerIds[] } rename / change members
 * DELETE /api/reports/statement-groups/:id  — remove the saved group (the companies are untouched)
 * Roles: admin, head_of_sales.
 */

export const runtime = 'nodejs';

import { NextResponse } from 'next/server';
import { getAuthContext, requireRole, serviceClient } from '@/shared/lib/api-auth';
import { STATEMENT_ROLES, MAX_COMPANIES } from '@/shared/lib/reports/accountStatementLoader';
import { parseGroupBody, mapGroupRpcError } from '@/shared/lib/reports/statementGroups';

export async function PUT(request, props) {
  const params = await props.params;
  try {
    const { user, role, displayName } = await getAuthContext();
    const authError = requireRole(user, role, STATEMENT_ROLES);
    if (authError) return authError;

    let body;
    try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 }); }
    const parsed = parseGroupBody(body, MAX_COMPANIES);
    if (parsed.error) return NextResponse.json({ error: parsed.error, code: 'BAD_REQUEST' }, { status: 400 });

    const { data, error } = await serviceClient.rpc('save_statement_group', {
      p_group_id: params.id, p_name: parsed.name, p_customer_ids: parsed.customerIds, p_by: user.id, p_by_name: displayName || null,
    });
    if (error) {
      const mapped = mapGroupRpcError(error);
      if (mapped) return NextResponse.json({ error: mapped.error, code: mapped.code }, { status: mapped.status });
      console.error('PUT /api/reports/statement-groups/[id]:', error.message);
      return NextResponse.json({ error: 'Could not save the group.' }, { status: 500 });
    }
    return NextResponse.json({ success: true, id: data });
  } catch (err) {
    console.error('PUT /api/reports/statement-groups/[id] unexpected:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function DELETE(request, props) {
  const params = await props.params;
  try {
    const { user, role } = await getAuthContext();
    const authError = requireRole(user, role, STATEMENT_ROLES);
    if (authError) return authError;

    const { error } = await serviceClient.from('statement_groups').delete().eq('id', params.id);
    if (error) {
      console.error('DELETE /api/reports/statement-groups/[id]:', error.message);
      return NextResponse.json({ error: 'Could not delete the group.' }, { status: 500 });
    }
    return NextResponse.json({ success: true });
  } catch (err) {
    console.error('DELETE /api/reports/statement-groups/[id] unexpected:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
