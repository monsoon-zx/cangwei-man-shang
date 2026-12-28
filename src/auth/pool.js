const connectionString = process.env.SUPABASE_DB_URL || process.env.DATABASE_URL;
let pool = null;
if (connectionString) {
  const { Pool } = require('pg');
  pool = new Pool({
    connectionString, max: 5, connectionTimeoutMillis: 5000,
    ssl: process.env.SUPABASE_DB_SSL === 'false' ? false : { rejectUnauthorized: false },
  });
  pool.on('error', err => console.error('[auth] pool error', err.code));
} else {
  console.error('[auth] 认证服务未配置，缺少 SUPABASE_DB_URL / DATABASE_URL');
}

async function transaction(db, action) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    // 与触发器同一锁顺序，在锁内重新校验会话或密码快照。
    await client.query('SELECT pg_advisory_xact_lock(7805,1)');
    const result = await action(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

module.exports = { pool, transaction };
