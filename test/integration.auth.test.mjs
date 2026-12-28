import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

test('PG 重复迁移、登录保留会话、敏感字段撤销会话、并发最后管理员保护', async t => {
  if (!process.env.TEST_DATABASE_URL) return t.skip('未提供 TEST_DATABASE_URL');
  const { Pool } = await import('pg');
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2 });
  const schema = 'auth_test_' + randomBytes(8).toString('hex');
  const ddl = readFileSync(new URL('../migrations/001_auth.sql', import.meta.url), 'utf8').replaceAll('app_private', schema);
  const users = schema + '.users', sessions = schema + '.sessions';
  try {
    await pool.query(ddl);
    await pool.query(ddl);
    const { rows: [a, b] } = await pool.query(`INSERT INTO ${users} (email,password_hash,role)
      VALUES ('a@test.cn','a','admin'),('b@test.cn','b','admin') RETURNING id`);
    await assert.rejects(pool.query(`INSERT INTO ${users} (email,password_hash) VALUES ('A@test.cn','x')`), { code: '23505' });
    const issue = () => pool.query(`INSERT INTO ${sessions} (id,user_id,expires_at) VALUES (repeat('f',64),$1,now()+interval '5 days')`, [a.id]);
    const count = async () => (await pool.query(`SELECT * FROM ${sessions}`)).rowCount;
    await issue();
    await pool.query(`UPDATE ${users} SET last_login_at=now(), updated_at=now(), role=role`);
    assert.equal(await count(), 1);
    for (const change of ["password_hash='changed'", "status='disabled'", "role='user'"]) {
      await pool.query(`UPDATE ${users} SET ${change} WHERE id=$1`, [a.id]);
      assert.equal(await count(), 0);
      await pool.query(`UPDATE ${users} SET status='active',role='admin' WHERE id=$1`, [a.id]);
      await issue();
    }
    const clients = await Promise.all([pool.connect(), pool.connect()]);
    try {
      const results = await Promise.allSettled([a,b].map((user,i) =>
        clients[i].query(`UPDATE ${users} SET role='user' WHERE id=$1`, [user.id])));
      assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
      assert.equal(results.find(r => r.status === 'rejected').reason.constraint, 'last_admin_guard');
    } finally { clients.forEach(client => client.release()); }
    await assert.rejects(pool.query(`DELETE FROM ${users}`), { constraint: 'last_admin_guard' });
    await assert.rejects(pool.query(`UPDATE ${users} SET status='disabled'`), { constraint: 'last_admin_guard' });
  } finally {
    try { await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
    finally { await pool.end(); }
  }
});
