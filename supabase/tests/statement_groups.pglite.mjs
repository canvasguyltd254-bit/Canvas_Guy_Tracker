// mkdir -p /tmp/pg && cd /tmp/pg && npm init -y && npm i @electric-sql/pglite
// PGLITE_DIR=/tmp/pg node supabase/tests/statement_groups.pglite.mjs
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
const require = createRequire((process.env.PGLITE_DIR || '/tmp/pg') + '/');
const { PGlite } = require('@electric-sql/pglite');
const mig = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../migrations/statement_groups.sql'), 'utf8');
const db = new PGlite();
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { c ? pass++ : fail++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${c ? '' : '  ' + x}`); };
const throws = async (n, fn, re) => { try { await fn(); ok(n, false, 'did not throw'); } catch (e) { ok(n, re.test(e.message), e.message); } };
const one = async (s, p) => (await db.query(s, p)).rows[0];

await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
  CREATE TABLE customers (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL);`);
await db.exec(mig); ok('migration applies', true);
await db.exec(mig); ok('migration is re-runnable', true);

const c = async n => (await one(`INSERT INTO customers (name) VALUES ($1) RETURNING id`, [n])).id;
const [a, b, d] = [await c('KNP A'), await c('KNP B'), await c('Other')];
const save = (gid, name, ids) => one(`SELECT save_statement_group($1,$2,$3::uuid[],NULL,'Admin') id`, [gid, name, ids]);
const members = async id => (await db.query(`SELECT customer_id FROM statement_group_members WHERE group_id=$1`, [id])).rows.map(r => r.customer_id).sort();

const g = (await save(null, '  KNP group ', [a, b, a])).id;
ok('creates group, trims name, de-duplicates members', (await members(g)).length === 2 && (await one(`SELECT name FROM statement_groups WHERE id=$1`, [g])).name === 'KNP group');
await save(g, 'KNP all', [a, d]);
ok('update replaces members atomically', JSON.stringify(await members(g)) === JSON.stringify([a, d].sort()));
await throws('duplicate name (case-insensitive) rejected', () => save(null, 'knp ALL', [a]), /uq_statement_groups_name|duplicate/);
await throws('empty members rejected', () => save(null, 'Empty', []), /MEMBERS_REQUIRED/);
await throws('short name rejected', () => save(null, ' x ', [a]), /NAME_REQUIRED/);
await throws('unknown customer rejected', () => save(null, 'Ghost', ['99999999-9999-9999-9999-999999999999']), /CUSTOMER_NOT_FOUND/);
await throws('unknown group rejected', () => save('99999999-9999-9999-9999-999999999999', 'Nope', [a]), /GROUP_NOT_FOUND/);
await throws('over 25 members rejected', async () => {
  const ids = []; for (let i = 0; i < 26; i++) ids.push(await c('C' + i));
  await save(null, 'Big', ids);
}, /TOO_MANY_MEMBERS/);
await throws('failed update leaves members intact', () => save(g, 'KNP all', ['99999999-9999-9999-9999-999999999999']), /CUSTOMER_NOT_FOUND/);
ok('members unchanged after failed update', JSON.stringify(await members(g)) === JSON.stringify([a, d].sort()));
await db.query(`DELETE FROM customers WHERE id=$1`, [d]);
ok('deleting a customer removes only its membership', JSON.stringify(await members(g)) === JSON.stringify([a]));
await db.query(`DELETE FROM statement_groups WHERE id=$1`, [g]);
ok('deleting group keeps customers', (await one(`SELECT count(*)::int n FROM customers WHERE id=$1`, [a])).n === 1);
const p = await one(`SELECT has_table_privilege('authenticated','statement_groups','SELECT') s, has_table_privilege('anon','statement_group_members','INSERT') i,
  has_function_privilege('authenticated','save_statement_group(uuid,text,uuid[],uuid,text)','EXECUTE') f, has_table_privilege('service_role','statement_groups','INSERT') sr`);
ok('browser roles locked out, service_role allowed', !p.s && !p.i && !p.f && p.sr);
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
