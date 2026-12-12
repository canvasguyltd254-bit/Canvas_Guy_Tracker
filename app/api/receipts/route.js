/**
 * POST /api/receipts
 * Body: { request_id, received_on, method, banked_date?, reference, note?, allocations: [{ order_id, amount }], total? }
 *
 * Records ONE receipt (e.g. KES 500,000 cash picked up on 3 Dec, banked 4 Dec) applied across several orders, atomically:
 * one payment row per order, all sharing the receipt. Each row is posted to the ledger exactly like a normal payment.
 * Roles: same as recording a payment (admin, head_of_sales, production_manager, sales).
 */
export const runtime = 'nodejs';

import { NextResponse } from 'next/server';
import { getAuthContext, requireRole, serviceClient } from '@/shared/lib/api-auth';
import { parseRecordReceipt, mapReceiptDbError, RECORD_RECEIPT_ROLES } from '@/shared/lib/payments/receipts';

export async function POST(request) {
  try {
    const { user, role } = await getAuthContext();
    const authError = requireRole(user, role, RECORD_RECEIPT_ROLES);
    if (authError) return authError;

    let body;
    try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 }); }
    const parsed = parseRecordReceipt(body);
    if (parsed.error) return NextResponse.json({ error: parsed.error, code: 'BAD_REQUEST' }, { status: 400 });
    const v = parsed.value;

    const { data, error } = await serviceClient.rpc('record_payment_receipt', {
      p_received_on: v.received_on, p_method: v.method, p_banked_date: v.banked_date, p_reference: v.reference, p_note: v.note,
      p_allocations: v.allocations, p_actor: user.id, p_role: role, p_request_id: v.request_id,
    });
    if (error) {
      const m = mapReceiptDbError(error);
      if (m.status === 500) console.error('POST /api/receipts:', error);
      return NextResponse.json({ error: m.error, code: m.code }, { status: m.status });
    }

    // Ledger posting per payment, best-effort exactly as for a single payment: the money was received, so a posting failure must not hide
    // the receipt; it is retried from Accounting Review. Posting is idempotent by payment ID, so replaying a receipt can also
    // finish posting if the original request was interrupted. A payment later reversed should not be reposted.
    const warnings = [];
    for (const paymentId of data.payment_ids || []) {
      try {
        const { error: rpcErr } = await serviceClient.rpc('post_customer_payment', { p_payment_id: paymentId, p_posted_by: user.id });
        if (rpcErr && !/\b(?:INVOICE_NOT_POSTED|PAYMENT_REVERSED)\b/.test(String(rpcErr.message || ''))) {
          console.error('post_customer_payment RPC error:', rpcErr);
          warnings.push(paymentId);
        }
      } catch (e) { console.error('post_customer_payment RPC threw:', e); warnings.push(paymentId); }
    }
    return NextResponse.json({
      success: true, data, gl_warning: warnings.length ? `Receipt recorded, but ${warnings.length} payment${warnings.length === 1 ? '' : 's'} could not be posted to the ledger. Retry from Accounting Review.` : null,
    }, { status: data.replayed ? 200 : 201 });
  } catch (err) {
    console.error('POST /api/receipts:', err);
    return NextResponse.json({ error: 'Could not confirm the receipt. Retry the same submission.' }, { status: 500 });
  }
}
