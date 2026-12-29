const { transaction } = require('./pool');
const { hashPassword, verifyPassword, passwordError, inviteAllowed, temporaryPassword } = require('./password');
const { issueSession, lookupSession, readToken, cookie, digest } = require('./session');
const { isAdminRole } = require('./gate');

const fields = 'id,email,username,role,must_change_password';
const invalid = '邮箱或密码不正确（连续失败 5 次将锁定 15 分钟）';
const USERNAME_LIMIT = 6;
const USERNAME_WINDOW_DAYS = 365;
const USERNAME_RULE_MSG = '用户名需为 2–20 个字符，支持中文、英文、数字及常用符号（_.-@#!?&*+=~$%），不支持空格';

function fail(status, message, code) {
  throw Object.assign(new Error(message), { status, authCode: code });
}

function normalizeUsername(value) {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  return name.length >= 2 && name.length <= 20 && /^[一-龥A-Za-z0-9_.@#!?&*+=~$%-]{2,20}$/.test(name) ? name : null;
}

async function readUsernameQuota(db, userId) {
  const { rows: [row] } = await db.query(
    `SELECT count(*)::int AS n, min(changed_at) AS oldest
     FROM app_private.username_changes
     WHERE user_id=$1 AND changed_at > now() - interval '365 days'`, [userId]);
  const used = Number(row?.n || 0);
  return {
    limit: USERNAME_LIMIT,
    windowDays: USERNAME_WINDOW_DAYS,
    used,
    remaining: Math.max(0, USERNAME_LIMIT - used),
    nextChangeAt: used >= USERNAME_LIMIT && row?.oldest
      ? new Date(new Date(row.oldest).getTime() + USERNAME_WINDOW_DAYS * 86400000).toISOString()
      : null,
  };
}

function normalizeEmail(value) {
  if (typeof value !== 'string' || /[^\x21-\x7e]/.test(value.trim())) return null;
  const email = value.trim().toLowerCase();
  const [local, domain, extra] = email.split('@');
  if (extra !== undefined || !domain?.includes('.') || email.length > 254 ||
      !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}$/.test(local) || /^\.|\.$|\.\./.test(local) ||
      !domain.split('.').every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))) return null;
  return email;
}

function validatePassword(password) {
  if (typeof password !== 'string') fail(400, '请填写密码');
  const reason = passwordError(password);
  if (reason) fail(422, reason, 'WEAK_PASSWORD');
}

function remember(map, key, value) {
  if (map.size >= 10000 && !map.has(key)) map.delete(map.keys().next().value);
  map.set(key, value);
}

function mountAuth(app, db) {
  const attempts = new Map();
  const failures = new Map();

  function limit(key, max) {
    const now = Date.now();
    const recent = (attempts.get(key) || []).filter(time => now - time < 3600000);
    if (recent.length >= max) fail(429, '请求过于频繁，请稍后再试');
    remember(attempts, key, [...recent, now]);
  }

  async function signIn(req, res, writeUser) {
    const result = await transaction(db, async client => {
      const user = await writeUser(client);
      return { user, token: await issueSession(client, req, user.id) };
    });
    res.setHeader('Set-Cookie', cookie(result.token));
    res.json({ user: result.user });
  }

  app.post('/api/auth/register', async (req, res) => {
    limit('register:' + req.ip, 10);
    if (process.env.AUTH_REGISTER_MODE === 'closed') fail(403, '暂未开放注册');
    const { email: raw, password, inviteCode } = req.body || {};
    const email = normalizeEmail(raw);
    if (!email) fail(400, '邮箱格式不正确');
    validatePassword(password);
    if (!inviteAllowed(inviteCode)) fail(403, '邀请码无效或未开放注册');
    const hash = await hashPassword(password);
    await signIn(req, res, async client => {
      const result = await client.query(`INSERT INTO app_private.users (email,password_hash,role)
        VALUES ($1,$2,'user') RETURNING ${fields}`, [email, hash]);
      return result.rows[0];
    });
  });

  app.post('/api/auth/login', async (req, res) => {
    limit('login:' + req.ip, 30);
    const email = normalizeEmail(req.body?.email);
    const password = req.body?.password;
    if (!email || typeof password !== 'string') fail(401, invalid, 'INVALID_CREDENTIALS');
    if (failures.get(email)?.until > Date.now()) fail(401, invalid, 'INVALID_CREDENTIALS');
    const { rows: [account] } = await db.query(`SELECT id,password_hash,status,must_change_password
      FROM app_private.users WHERE lower(email)=$1`, [email]);
    if (!await verifyPassword(password, account?.password_hash)) {
      const previous = failures.get(email);
      const count = previous?.until ? 1 : (previous?.count || 0) + 1;
      if (!(previous?.until > Date.now())) {
        remember(failures, email, { count, until: count >= 5 ? Date.now() + 900000 : 0 });
      }
      fail(401, invalid, 'INVALID_CREDENTIALS');
    }
    if (account.status !== 'active') fail(403, '账号已禁用', 'ACCOUNT_DISABLED');
    await signIn(req, res, async client => {
      const { rows: [user] } = await client.query(`UPDATE app_private.users SET last_login_at=now()
        WHERE id=$1 AND password_hash=$2 AND status='active' RETURNING ${fields}`, [account.id, account.password_hash]);
      if (!user) fail(401, invalid, 'INVALID_CREDENTIALS');
      return user;
    });
    failures.delete(email);
  });

  app.get('/api/auth/me', (req, res) => {
    const mode = process.env.AUTH_REGISTER_MODE ?? 'invite';
    res.set('X-Register-Mode', ['invite', 'open'].includes(mode) ? mode : 'closed');
    res.json({ user: req.user });
  });

  app.post('/api/auth/logout', async (req, res) => {
    const token = readToken(req);
    if (token) await db.query('DELETE FROM app_private.sessions WHERE id=$1', [digest(token)]);
    res.setHeader('Set-Cookie', cookie(''));
    res.status(204).end();
  });

  app.post('/api/auth/change-password', async (req, res) => {
    if (!req.user) fail(401, '请先登录');
    limit('change:' + req.ip, 20);
    const { currentPassword, newPassword } = req.body || {};
    validatePassword(newPassword);
    const { rows: [old] } = await db.query('SELECT password_hash FROM app_private.users WHERE id=$1', [req.user.id]);
    if (!old) fail(401, '会话已失效');
    if (!req.user.must_change_password) {
      if (typeof currentPassword !== 'string' || !await verifyPassword(currentPassword, old.password_hash)) {
        fail(403, '当前密码不正确');
      }
      if (newPassword === currentPassword) fail(422, '新密码不能与当前密码相同', 'WEAK_PASSWORD');
    }
    const hash = await hashPassword(newPassword);
    await signIn(req, res, async client => {
      const actor = await lookupSession(client, readToken(req));
      if (!actor || actor.id !== req.user.id) fail(401, '会话已失效');
      // AFTER UPDATE 触发器清掉全部旧会话，随后 signIn 在同一事务签发新会话。
      const { rows: [user] } = await client.query(`UPDATE app_private.users
        SET password_hash=$1,must_change_password=false,updated_at=now()
        WHERE id=$2 AND password_hash=$3 RETURNING ${fields}`, [hash, actor.id, old.password_hash]);
      if (!user) fail(401, '会话已失效');
      return user;
    });
    failures.delete(req.user.email);
  });

  app.get('/api/user/username', async (req, res) => {
    if (!req.user) fail(401, '请先登录');
    const quota = await readUsernameQuota(db, req.user.id);
    res.json({ username: req.user.username ?? null, ...quota });
  });

  app.post('/api/user/username', async (req, res) => {
    if (!req.user) fail(401, '请先登录');
    limit('username:' + req.user.id, 20);
    const name = normalizeUsername(req.body?.username);
    if (!name) fail(422, USERNAME_RULE_MSG, 'INVALID_USERNAME');
    const out = await transaction(db, async client => {
      // 行锁串行化同一用户的并发改名，防止并发请求绕过 6 次上限；首设不写历史表（免费）。
      const { rows: [current] } = await client.query(
        'SELECT username FROM app_private.users WHERE id=$1 FOR UPDATE', [req.user.id]);
      if (!current) fail(401, '会话已失效');
      const firstSet = current.username == null;
      if (!firstSet && current.username === name) {
        fail(422, '新用户名与当前用户名相同', 'USERNAME_UNCHANGED');
      }
      if (!firstSet) {
        const quota = await readUsernameQuota(client, req.user.id);
        if (quota.remaining <= 0) {
          const when = new Date(quota.nextChangeAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
          fail(429, `近 365 天修改用户名已达 6 次上限，最早可于 ${when}（北京时间）后再次修改`, 'USERNAME_LIMIT');
        }
      }
      const { rows: [row] } = await client.query(
        `UPDATE app_private.users SET username=$1, updated_at=now() WHERE id=$2 RETURNING ${fields}`, [name, req.user.id]);
      if (!row) fail(401, '会话已失效');
      if (!firstSet) await client.query('INSERT INTO app_private.username_changes (user_id) VALUES ($1)', [req.user.id]);
      const after = await readUsernameQuota(client, req.user.id);
      return { user: row, ...after };
    });
    res.json(out);
  });

  app.get('/api/admin/users', async (req, res) => {
    const { rows } = await db.query(`SELECT ${fields},status,created_at,last_login_at
      FROM app_private.users ORDER BY created_at DESC`);
    res.json(rows);
  });

  async function manage(req, sql, args = [], action) {
    const id = req.params.id.toLowerCase();
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) fail(400, '账号 ID 无效');
    return transaction(db, async client => {
      const actor = await lookupSession(client, readToken(req));
      if (!isAdminRole(actor?.role) || actor.must_change_password) fail(403, '仅管理员可访问');
      const { rows: [target] } = await client.query('SELECT id,role FROM app_private.users WHERE id=$1', [id]);
      if (!target) fail(404, '账号不存在');
      // 超管（站长）账号受保护，管理页不允许对其降级/改状态/重置密码/删除。
      if (target.role === 'super_admin') fail(403, '超级管理员账号受保护，不可修改', 'SUPER_ADMIN_PROTECTED');
      if (req.method === 'DELETE' && actor.id === id) fail(400, '不能删除自己的账号', 'CANNOT_DELETE_SELF');
      if (action === 'status' && actor.id === id && args[0] === 'disabled') {
        fail(400, '不能禁用自己的账号', 'CANNOT_DISABLE_SELF');
      }
      // 普通管理员只能管理普通用户（含把普通用户升为管理员），不能动现有管理员；管理员由超管管理。
      if (actor.role !== 'super_admin' && target.role !== 'user') {
        fail(403, '仅超级管理员可管理管理员账号', 'ADMIN_TARGET_FORBIDDEN');
      }
      const { rows: [row] } = await client.query(sql + ' RETURNING email', [id, ...args]);
      if (!row) fail(404, '账号不存在');
      return row;
    });
  }

  app.patch('/api/admin/users/:id/role', async (req, res) => {
    const role = req.body?.role;
    // 超管角色不可通过接口授予（全库唯一超管）；普通管理员可把 user 升为 admin（边界在 manage 内校验）。
    if (!['user', 'admin'].includes(role)) fail(400, '角色无效');
    await manage(req, 'UPDATE app_private.users SET role=$2,updated_at=now() WHERE id=$1', [role], 'role');
    res.json({ ok: true });
  });

  app.patch('/api/admin/users/:id/status', async (req, res) => {
    const status = req.body?.status;
    if (!['active', 'disabled'].includes(status)) fail(400, '状态无效');
    await manage(req, 'UPDATE app_private.users SET status=$2,updated_at=now() WHERE id=$1', [status], 'status');
    res.json({ ok: true });
  });

  app.post('/api/admin/users/:id/reset-password', async (req, res) => {
    const password = temporaryPassword();
    const row = await manage(req, `UPDATE app_private.users SET password_hash=$2,
      must_change_password=true,updated_at=now() WHERE id=$1`, [await hashPassword(password)], 'reset');
    failures.delete(row.email);
    res.json({ temporaryPassword: password });
  });

  app.delete('/api/admin/users/:id', async (req, res) => {
    await manage(req, 'DELETE FROM app_private.users WHERE id=$1');
    res.status(204).end();
  });

  app.use(['/api/auth', '/api/admin/users', '/api/user'], (err, req, res, next) => {
    if (err.constraint === 'users_username_check') {
      return res.status(422).json({ error: USERNAME_RULE_MSG, code: 'INVALID_USERNAME' });
    }
    if (err.constraint === 'last_admin_guard' || err.message === 'last_admin_guard') {
      return res.status(409).json({ error: '至少需要保留一名启用的管理员', code: 'LAST_ADMIN' });
    }
    if (err.constraint === 'super_admin_protected' || err.message === 'super_admin_protected') {
      return res.status(403).json({ error: '超级管理员账号受保护，不可修改', code: 'SUPER_ADMIN_PROTECTED' });
    }
    if (err.code === '23505') return res.status(409).json({ error: '该邮箱已被注册，请直接登录或联系管理员重置密码' });
    if (err.type) return res.status(err.status || 400).json({ error: '请求体无效或过大' });
    if (err.status) return res.status(err.status).json({ error: err.message, code: err.authCode });
    console.error('[auth] database error', err.code);
    res.status(503).json({ error: '认证服务暂不可用' });
  });
}

module.exports = { mountAuth, normalizeEmail, normalizeUsername };
