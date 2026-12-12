/**
 * POST /api/receipts/group
 * Body: { payment_ids: uuid[], reference, note? }
 *
 * Links payments that were already recorded one by one into ONE receipt (same date received, same method, none reversed, none already
 * in a receipt). Changes no amounts and posts nothing to the ledger: it only records that they came from one pick-up or deposit.
 * Roles: admin, head_of_sales.
 */
export const runtime = 'nodejs';

import { NextResponse } from 'next/server';
import { getAuthContext, requireRole, serviceClient } from '@/shared/lib/api-auth';
import { parseGroupReceipt, mapReceiptDbError, GROUP_RECEIPT_ROLES } from '@/shared/lib/payments/receipts';

export async function POST(request) {
  try {
    const { user, role } = await getAuthContext();
    const authError = requireRole(user, role, GROUP_RECEIPT_ROLES);
    if (authError) return authError;

    let body;
    try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 }); }
    const parsed = parseGroupReceipt(body);
    if (parsed.error) return NextResponse.json({ error: parsed.error, code: 'BAD_REQUEST' }, { status: 400 });

    const { data, error } = await serviceClient.rpc('group_payments_as_receipt', {
      p_payment_ids: parsed.value.payment_ids, p_reference: parsed.value.reference, p_note: parsed.value.note, p_actor: user.id, p_role: role,
    });
    if (error) {
      const m = mapReceiptDbError(error);
      if (m.status === 500) console.error('POST /api/receipts/group:', error);
      return NextResponse.json({ error: m.error, code: m.code }, { status: m.status });
    }
    return NextResponse.json({ success: true, data }, { status: 201 });
  } catch (err) {
    console.error('POST /api/receipts/group:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
