/**
 * shared/lib/reports/statementGroups.js
 * Pure helpers for the saved Statement groups routes (validation, error mapping, response shape).
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** @returns {{ name: string, customerIds: string[] } | { error: string }} */
export function parseGroupBody(body, max = 25) {
  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  if (name.length < 2 || name.length > 80) return { error: 'Give the group a name (2 to 80 characters).' };
  const ids = Array.isArray(body?.customerIds) ? [...new Set(body.customerIds.map(String))] : [];
  if (!ids.length) return { error: 'Choose at least one company for the group.' };
  if (ids.length > max) return { error: `A group can have at most ${max} companies.` };
  if (ids.some(id => !UUID.test(id))) return { error: 'Invalid company selection.' };
  return { name, customerIds: ids };
}

export function mapGroupRpcError(error) {
  const msg = String(error?.message || '');
  if (msg.includes('GROUP_NOT_FOUND')) return { status: 404, code: 'NOT_FOUND', error: 'That group no longer exists.' };
  if (msg.includes('CUSTOMER_NOT_FOUND')) return { status: 404, code: 'NOT_FOUND', error: 'One or more companies no longer exist.' };
  if (msg.includes('NAME_REQUIRED') || msg.includes('MEMBERS_REQUIRED') || msg.includes('TOO_MANY_MEMBERS')) return { status: 400, code: 'BAD_REQUEST', error: 'Check the group name and companies.' };
  if (msg.includes('uq_statement_groups_name') || /duplicate key/i.test(msg)) return { status: 409, code: 'NAME_TAKEN', error: 'A group with that name already exists.' };
  return null;
}

/** statement_groups rows (with nested members) → [{ id, name, customers: [{id, name}], ... }] */
export function shapeGroups(rows) {
  return (rows || []).map(g => ({
    id: g.id,
    name: g.name,
    createdByName: g.created_by_name || null,
    updatedAt: g.updated_at || null,
    customers: (g.statement_group_members || [])
      .map(m => m.customers).filter(Boolean)
      .map(c => ({ id: c.id, name: c.name }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  }));
}
