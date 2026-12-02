/**
 * GET  /api/payroll/temporary/settlements/:id/overtime   { mode, days: [{ attendance_id, work_date, rate_kes }] }
 * POST /api/payroll/temporary/settlements/:id/overtime   { attendance_ids: uuid[], reason }   (admin only)
 *
 * mode 'fold'    -> the settlement is a draft: the overtime is added to it.
 * mode 'topup'   -> the settlement is paid: a separate overtime-only draft settlement is created, linked to it.
 * mode 'blocked' -> approved: nothing can change under an approval or a payout sheet (void and re-prepare instead).
 * No amount is accepted from the browser; the database verifies each work-date rate.
 */
import { guard, rpc, bad, readJson } from '@/shared/lib/payroll/temporaryServer';
import { isUuid, validateMissedOvertime } from '@/shared/lib/payroll/temporaryAccess';

export async function GET(request, props) {
  const { id } = await props.params;
  const g = await guard(); if (g.error) return g.error;
  if (!isUuid(id)) return bad('Invalid id');
  return rpc('missed_overtime_options', { p_settlement: id, p_role: g.role });
}

export async function POST(request, props) {
  const { id } = await props.params;
  const g = await guard(['admin']); if (g.error) return g.error;
  if (!isUuid(id)) return bad('Invalid id');
  const v = validateMissedOvertime(await readJson(request));
  if (v.error) return bad(v.error);
  // The old RPC used the current setting. Require the new migration explicitly.
  return rpc('add_verified_missed_overtime', { p_settlement: id, p_attendance_ids: v.attendance_ids, p_reason: v.reason, p_actor: g.user.id, p_role: g.role }, 201);
}
