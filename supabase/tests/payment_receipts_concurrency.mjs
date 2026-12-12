// Isolated real Postgres. Install test deps outside the repo:
// npm install --prefix /tmp/receipt-pg --no-save embedded-postgres pg
// RECEIPT_PG_DEPS=/tmp/receipt-pg node supabase/tests/payment_receipts_concurrency.mjs
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const require = createRequire(path.join(process.env.RECEIPT_PG_DEPS || '/tmp/receipt-pg', 'receipt-test.cjs'));
const { default: EmbeddedPostgres } = await import(pathToFileURL(require.resolve('embedded-postgres')).href);
const root = await mkdtemp(path.join(tmpdir(), 'receipt-concurrency-'));
const port = await new Promise((resolve, reject) => {
  const server = createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => { const chosen = server.address().port; server.close(() => resolve(chosen)); });
});
const server = new EmbeddedPostgres({
  databaseDir: path.join(root, 'db'), user: 'postgres', password: randomUUID(),
  persistent: false, port, postgresFlags: ['-h', '127.0.0.1'], onLog() {},
});
const clients = [];
let started = false;
try {
  await server.initialise();
  await server.start();
  started = true;
  for (let i = 0; i < 3; i++) {
    const client = server.getPgClient();
    await client.connect();
    clients.push(client);
    await client.query("SET statement_timeout = '8s'");
  }
  const [a,b,probe] = clients, actor = randomUUID();
  await probe.query(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE TABLE orders (id uuid PRIMARY KEY, suspended_at timestamptz, status text DEFAULT 'Delivered',
      invoice_number text DEFAULT 'INV-TEST', total_value numeric(12,2) DEFAULT 100,
      invoice_issued_at timestamptz DEFAULT now(), created_at timestamptz DEFAULT now());
    CREATE TABLE order_payments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), order_id uuid REFERENCES orders(id) ON DELETE CASCADE,
      amount numeric(12,2) NOT NULL, description text NOT NULL, payment_date date DEFAULT current_date, created_by uuid,
      payment_method text, banked_date date, reversed_at timestamptz);
  `);
  await probe.query(await readFile(new URL('../migrations/payment_receipts.sql', import.meta.url), 'utf8'));
  const addOrder = async () => { const id = randomUUID(); await probe.query('INSERT INTO orders (id) VALUES ($1)', [id]); return id; };
  const record = (client, id, amount, key) => client.query(
    "SELECT record_payment_receipt((now() AT TIME ZONE 'Africa/Nairobi')::date,'cash',NULL,'Test receipt',NULL,$1,$2,'admin',$3) receipt",
    [JSON.stringify([{ order_id:id, amount }]), actor, key]).then(x => x.rows[0].receipt);
  const balanceUsed = id => probe.query('SELECT sum(amount)::text total, count(*)::int count FROM order_payments WHERE order_id=$1', [id]).then(x => x.rows[0]);
  async function assertWaits() {
    for (let i = 0; i < 150; i++) {
      const result = await probe.query('SELECT $1::integer = ANY(pg_blocking_pids($2)) blocked', [a.processID,b.processID]);
      if (result.rows[0].blocked) return;
      await pause(10);
    }
    assert.fail('second recorder never waited for the first transaction');
  }
  {
    const id = await addOrder(), key = randomUUID();
    await a.query('BEGIN');
    const first = await record(a,id,100,key);
    const parallel = record(b,id,100,key).then(value=>({value}),error=>({error}));
    await assertWaits();
    await a.query('COMMIT');
    const retry = await parallel;
    assert.ifError(retry.error);
    assert.deepEqual(retry.value, {...first,replayed:true});
    assert.deepEqual(await balanceUsed(id), {total:'100.00',count:1});
    console.log('PASS overlapping retry waits and replays exactly one receipt');
  }
  {
    const id = await addOrder();
    await a.query('BEGIN');
    await record(a,id,70,randomUUID());
    const parallel = record(b,id,70,randomUUID()).then(value=>({value}),error=>({error}));
    await assertWaits();
    await a.query('COMMIT');
    assert.match((await parallel).error?.message || '', /RECEIPT_BALANCE_CHANGED/);
    assert.deepEqual(await balanceUsed(id), {total:'70.00',count:1});
    console.log('PASS overlapping receipts cannot spend the same invoice balance');
  }
  {
    const id = await addOrder();
    await a.query('BEGIN');
    await a.query("INSERT INTO order_payments(order_id, amount, description) VALUES ($1,80,'separate normal payment')", [id]);
    const parallel = record(b,id,30,randomUUID()).then(value=>({value}),error=>({error}));
    await assertWaits();
    await a.query('COMMIT');
    assert.match((await parallel).error?.message || '', /RECEIPT_BALANCE_CHANGED/);
    assert.deepEqual(await balanceUsed(id), {total:'80.00',count:1});
    console.log('PASS receipt waits for an in-flight single payment and rechecks its amount');
  }
} finally {
  await Promise.allSettled(clients.map(client => client.end()));
  if (started) await server.stop();
  await rm(root,{recursive:true,force:true});
}
