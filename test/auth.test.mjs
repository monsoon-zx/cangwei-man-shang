import test from 'node:test';
import assert from 'node:assert/strict';
import { scryptSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { passwordError, hashPassword, verifyPassword, temporaryPassword, inviteAllowed } from '../src/auth/password.js';
import { cookie, digest, readToken, issueSession, lookupSession } from '../src/auth/session.js';
import { createGate, originAllowed } from '../src/auth/gate.js';
import { mountAuth, normalizeEmail, normalizeUsername } from '../src/auth/routes.js';
import { permissionFor, ROUTE_POLICIES } from '../src/auth/registry.js';

const origin = 'https://example.test';
process.env.APP_ORIGIN = origin;
process.env.ADMIN_SECRET = 'machine-test-value';

test('密码长度、字母和数字，保留空白与 Unicode 码点', () => {
  for (const weak of ['abc1234', 'abcdefgh', '12345678', '1' + 'a'.repeat(128)]) assert.ok(passwordError(weak));
  for (const ok of ['abcd1234', 'Aa1!aaaa', '   a1   ', 'a1' + '好'.repeat(126)]) assert.equal(passwordError(ok), null);
  for (let i = 0; i < 100; i++) assert.match(temporaryPassword(), /^(?=.*[a-z])(?=.*[A-Z])(?=.*[0-9])[A-Za-z0-9]{16}$/);
});

test('scrypt v1 仅接受固定参数、长度和四段编码', async () => {
  const hash = await hashPassword('abcd1234');
  assert.match(hash, /^scrypt\$v1\$[\w-]{22}\$[\w-]{86}$/);
  const [, , salt, key] = hash.split('$');
  const expected = scryptSync('abcd1234', Buffer.from(salt, 'base64url'), 64,
    { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  assert.equal(key, expected.toString('base64url'));
  assert.equal(await verifyPassword('abcd1234', hash), true);
  for (const bad of [undefined, hash + '$', hash.slice(1), hash.replace('v1', 'v2')]) {
    assert.equal(await verifyPassword('abcd1234', bad), false);
  }
  assert.equal(await verifyPassword('wrong', hash), false);
});

test('邮箱与注册模式', () => {
  assert.equal(normalizeEmail(' A+B@Example.org '), 'a+b@example.org');
  for (const bad of ['abc', '@a.cn', 'a@b@c.cn', 'a b@c.cn', 'a@.x']) assert.equal(normalizeEmail(bad), null);
  const invite = { REGISTER_INVITE_CODE: 'abc' };
  assert.equal(inviteAllowed(null, invite), false);
  assert.equal(inviteAllowed('wrong', invite), false);
  assert.equal(inviteAllowed('abc', invite), true);
  assert.equal(inviteAllowed('', { AUTH_REGISTER_MODE: 'invite' }), false);
  assert.equal(inviteAllowed(null, { AUTH_REGISTER_MODE: 'open' }), true);
  assert.equal(inviteAllowed('abc', { ...invite, AUTH_REGISTER_MODE: 'closed' }), false);
});

test('Cookie 作用域与 5 天有效期', () => {
  assert.equal(cookie('abc', {}), '__Host-cwms_sid=abc; Path=/; HttpOnly; SameSite=Lax; Max-Age=432000; Secure');
  for (const env of [{ NODE_ENV: 'localdev' }, { APP_ORIGIN: 'http://localhost:3000' }]) {
    assert.equal(cookie('abc', env), 'cwms_sid=abc; Path=/; HttpOnly; SameSite=Lax; Max-Age=432000');
  }
  assert.match(cookie(''), /Max-Age=0/);
});

test('会话签发只存摘要，未登录、过期、禁用、实时角色与条件续期', async () => {
  const row = { id: 'user', email: 'a@b.cn', username: null, role: 'user', must_change_password: false };
  let status = 'active', expired = false, renew = false, writes = 0, stored;
  const db = { async query(sql, [id]) {
    if (sql.startsWith('INSERT')) {
      assert.match(sql, /interval '5 days'/);
      stored = id;
      return;
    }
    assert.equal(id, stored);
    if (sql.startsWith('UPDATE')) {
      assert.match(sql, /interval '5 days'/);
      assert.match(sql, /last_seen_at < now\(\)-interval '24 hours'/);
      writes++;
      return { rowCount: 1 };
    }
    assert.match(sql, /JOIN app_private.users/);
    assert.match(sql, /u.status='active' AND s.expires_at > now\(\)/);
    return { rows: [{ ...row, valid: status === 'active' && !expired, renew }] };
  } };
  assert.equal(await lookupSession(db, null), null);
  const token = await issueSession(db, { headers: {} }, row.id);
  assert.match(token, /^[\w-]{43}$/);
  assert.match(stored, /^[0-9a-f]{64}$/);
  assert.equal(stored, digest(token));
  assert.equal(readToken({ headers: { cookie: cookie(token) } }), token);
  const headers = {};
  const res = { setHeader: (key, value) => { headers[key] = value; } };
  assert.deepEqual(await lookupSession(db, token, res), row);
  row.role = 'admin';
  assert.equal((await lookupSession(db, token, res)).role, 'admin');
  expired = true;
  assert.equal(await lookupSession(db, token, res), null);
  expired = false;
  status = 'disabled';
  assert.equal(await lookupSession(db, token, res), null);
  assert.equal(writes, 0);
  status = 'active';
  renew = true;
  await lookupSession(db, token, res);
  assert.equal(writes, 1);
  assert.equal(headers['Set-Cookie'], cookie(token));
});

test('模板、尾斜杠、方法与大小写，默认拒绝', () => {
  assert.equal(permissionFor('get', '/API/STOCKS/600519/'), 'user_or_machine');
  assert.equal(permissionFor('GET', '/api/options/chain'), 'user_or_machine');
  assert.equal(permissionFor('GET', '/api/stocks/600519'), 'user_or_machine');
  assert.equal(permissionFor('PATCH', '/api/admin/users/123/role'), 'admin');
  assert.equal(permissionFor('POST', '/api/stocks/123'), null);
  assert.equal(permissionFor('GET', '/api/stocks/a/b'), null);
  assert.equal(permissionFor('GET', '/api/unknown'), null);
});

test('快照 49 条含两条 SPA，删除两条，新增十条，逐项静态对照', () => {
  const routes = ROUTE_POLICIES.map(r => r.method + ' ' + r.path);
  assert.equal(new Set(routes).size, 62);
  assert.equal(routes.filter(r => !r.includes('/api/auth/') && !r.includes('/api/admin/users')).length, 52);
  assert.deepEqual(ROUTE_POLICIES.filter(r => r.policy === 'removed').map(r => r.path).sort(),
    ['/api/admin/claim-secret', '/api/admin/reset-data']);
  const source = ['../server.js', '../src/auth/routes.js'].map(f => readFileSync(new URL(f, import.meta.url), 'utf8')).join('\n');
  const actual = [...source.matchAll(/app\.(get|post|patch|delete)\('([^']+)'/g)].map(m => m[1].toUpperCase() + ' ' + m[2]);
  actual.push('GET ' + source.match(/app\.get\((\/\^.*?\/), serveIndex/)[1]);
  assert.deepEqual(actual.sort(), ROUTE_POLICIES.filter(r => r.policy !== 'removed').map(r => r.method + ' ' + r.path).sort());
});

async function check(method, path, headers = {}, row) {
  const db = row ? { query: async () => ({ rows: [{ valid: true, ...row }] }) } : null;
  const res = { set() {}, status(n) { this.n = n; return this; }, json(data) { this.data = data; } };
  await createGate(db)({ path, method, headers }, res, () => { res.n = 200; });
  return res;
}

test('Origin 优先，Referer 回退，机器例外和 JSON', async () => {
  assert.ok(originAllowed({ origin }, false));
  assert.ok(!originAllowed({ origin: 'null', referer: origin }, false));
  assert.ok(!originAllowed({ origin: origin + '.bad' }, false));
  assert.ok(originAllowed({ referer: origin + '/abc' }, false));
  assert.ok(!originAllowed({ referer: 'bad' }, false));
  assert.equal((await check('POST', '/auth/login')).data.code, 'BAD_ORIGIN');
  assert.equal((await check('POST', '/auth/login', { origin })).n, 415);
  const headers = { 'x-admin-secret': process.env.ADMIN_SECRET, 'content-type': 'application/json; charset=utf-8' };
  assert.equal((await check('POST', '/sync/step', headers)).n, 200);
  assert.equal((await check('POST', '/sync/step', { ...headers, origin: 'bad' })).n, 403);
  assert.equal((await check('POST', '/sync/step', { ...headers, 'x-admin-secret': 'bad' })).n, 401);
  for (const path of ['/admin/users', '/auth/me', '/settings']) assert.equal((await check('GET', path, headers)).n, 403);
  for (const path of ['/admin/claim-secret', '/admin/reset-data']) assert.equal((await check('POST', path, headers)).n, 404);
});

test('访客、普通用户、临时会话与管理员隔离', async () => {
  assert.equal((await check('GET', '/market/overview')).n, 200);
  assert.equal((await check('GET', '/version')).n, 200);
  assert.equal((await check('GET', '/auth/me')).n, 503);
  assert.equal((await check('GET', '/jobs')).n, 401);
  assert.equal((await check('GET', '/unknown')).n, 403);
  const headers = { cookie: cookie('a'.repeat(43)) };
  assert.equal((await check('GET', '/stocks', headers, { role: 'user' })).n, 200);
  assert.equal((await check('GET', '/stocks', headers, { role: 'user', must_change_password: true })).n, 403);
  assert.equal((await check('GET', '/jobs', headers, { role: 'user' })).n, 403);
  assert.equal((await check('GET', '/jobs', headers, { role: 'admin' })).n, 200);
  assert.equal((await check('GET', '/jobs', headers, { role: 'super_admin' })).n, 200);
  assert.equal((await check('GET', '/settings', headers, { role: 'super_admin' })).n, 200);
  assert.equal((await check('GET', '/admin/users', headers, { role: 'super_admin' })).n, 200);
});

test('注册拒绝 closed、错误邀请码和弱密码，忽略 role，事务提交后才签发', async () => {
  const routes = new Map();
  const calls = [];
  const db = { connect: async () => ({
    release() {},
    async query(sql, args) {
      calls.push(sql.split(' ')[0]);
      if (sql.startsWith('INSERT INTO app_private.users')) {
        assert.match(sql, /VALUES \(\$1,\$2,'user'\)/);
        assert.equal(args[0], 'u@a.cn');
        return { rows: [{ id: 'id', email: args[0], role: 'user', must_change_password: false }] };
      }
    },
  }) };
  mountAuth({ post: (path, fn) => routes.set(path, fn), get() {}, patch() {}, delete() {}, use() {} }, db);
  const register = routes.get('/api/auth/register');
  const req = { headers: {}, ip: 'test', body: { email: ' U@A.cn ', password: 'abcd1234', role: 'admin' } };
  process.env.AUTH_REGISTER_MODE = 'closed';
  await assert.rejects(register(req), { status: 403 });
  process.env.AUTH_REGISTER_MODE = 'invite';
  process.env.REGISTER_INVITE_CODE = 'test';
  await assert.rejects(register(req), { status: 403 });
  req.body.inviteCode = 'test';
  await assert.rejects(register({ ...req, body: { ...req.body, password: 'abc' } }), { status: 422, authCode: 'WEAK_PASSWORD' });
  await register(req, {
    setHeader() { assert.equal(calls.at(-1), 'COMMIT'); },
    json({ user }) { assert.equal(user.role, 'user'); assert.equal(user.password_hash, undefined); },
  });
  assert.deepEqual(calls, ['BEGIN', 'SELECT', 'INSERT', 'INSERT', 'COMMIT']);
  process.env.AUTH_REGISTER_MODE = 'closed';
  for (let i = 0; i < 6; i++) await assert.rejects(register(req), { status: 403 });
  await assert.rejects(register(req), { status: 429 });
});

function handlers(db) {
  const routes = {};
  const record = (path, fn) => { routes[path] = fn; };
  mountAuth({ post: record, delete: record, patch: record, get: record, use() {} }, db);
  return routes;
}

test('登录失败仅内存计数，连续五次锁定，IP 三十次限流', async () => {
  let reads = 0;
  const login = handlers({ async query(sql) {
    assert.match(sql, /^SELECT/);
    reads++;
    return { rows: [] };
  } })['/api/auth/login'];
  const req = { ip: 'local', body: { email: 'nobody@a.cn', password: 'wrong' } };
  for (let i = 0; i < 30; i++) await assert.rejects(login(req), { status: 401, authCode: 'INVALID_CREDENTIALS' });
  assert.equal(reads, 5);
  await assert.rejects(login(req), { status: 429 });
});

test('临时密码可重复登录，强制换密后失效并在同一事务撤销旧会话、签发新会话', async () => {
  const user = { id: 'id', role: 'user', username: null, email: 'test@a.cn', must_change_password: true };
  const password = temporaryPassword();
  let hash = await hashPassword(password);
  let currentCookie;
  const sessions = new Set();
  const mustChange = [];
  const events = [];
  const db = {
    connect: async () => db, release() {},
    async query(sql, args) {
      const result = row => ({ rows: row ? [row] : [] });
      if (sql.includes('lower(email)')) return result({ ...user, status: 'active', password_hash: hash });
      if (sql.startsWith('SELECT password_hash')) return result({ password_hash: hash });
      if (sql.includes('JOIN app_private.users')) return result(sessions.has(args[0]) && { ...user, valid: true });
      if (sql.startsWith('UPDATE')) {
        if (sql.includes('last_login_at')) {
          assert.match(sql, /SET last_login_at=now\(\)\s+WHERE id=\$1 AND password_hash=\$2 AND status='active'/);
          assert.deepEqual(args, [user.id, hash]);
        } else {
          assert.equal(args[2], hash);
          assert.match(sql, /must_change_password=false/);
          hash = args[0];
          user.must_change_password = false;
          sessions.clear(); // 模拟敏感字段变化触发器
        }
        events.push('update');
        return result({ ...user });
      }
      if (sql.startsWith('INSERT INTO app_private.sessions')) {
        if (!user.must_change_password) assert.equal(sessions.size, 0);
        events.push('issue');
        sessions.add(args[0]);
      }
      if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) events.push(sql);
    },
  };
  const routes = handlers(db);
  const res = {
    setHeader(name, value) { assert.equal(events.at(-1), 'COMMIT'); currentCookie = value.split(';')[0]; },
    json(data) {
      assert.deepEqual(data.user, user);
      mustChange.push(data.user.must_change_password);
    },
  };
  const req = { ip: 'local', body: { email: user.email, password }, headers: {} };
  await routes['/api/auth/login'](req, res);
  const first = readToken({ headers: { cookie: currentCookie } });
  await routes['/api/auth/login'](req, res);
  const second = readToken({ headers: { cookie: currentCookie } });
  assert.deepEqual(mustChange, [true, true]);
  assert.notEqual(first, second);
  assert.deepEqual(await lookupSession(db, first), user);
  assert.deepEqual(await lookupSession(db, second), user);
  const change = routes['/api/auth/change-password'];
  const body = { newPassword: 'new-password1' };
  await change({ ...req, body, user, headers: { cookie: currentCookie } }, res);
  assert.deepEqual(mustChange, [true, true, false]);
  await assert.rejects(routes['/api/auth/login'](req, res), { status: 401, authCode: 'INVALID_CREDENTIALS' });
  assert.equal(await lookupSession(db, first), null);
  assert.equal(await lookupSession(db, second), null);
  assert.deepEqual(await lookupSession(db, readToken({ headers: { cookie: currentCookie } })), user);
  const transaction = ['BEGIN', 'update', 'issue', 'COMMIT'];
  assert.deepEqual(events, [...transaction, ...transaction, ...transaction]);
  assert.ok(await verifyPassword(body.newPassword, hash));
  await assert.rejects(change({ ...req, user, body }, res), { status: 403 });
});

test('管理员不能删除自己，失败回滚', async () => {
  const id = '12345678-1234-1234-1234-123456789012';
  let rollback = false;
  const db = { connect: async () => db, release() {}, async query(sql) {
    if (sql === 'ROLLBACK') rollback = true;
    assert.doesNotMatch(sql, /DELETE/);
    return { rows: [{ valid: true, id, role: 'admin' }] };
  } };
  const remove = handlers(db)['/api/admin/users/:id'];
  await assert.rejects(remove({ method: 'DELETE', params: { id }, headers: { cookie: cookie('a'.repeat(43)) } }),
    { status: 400, authCode: 'CANNOT_DELETE_SELF' });
  assert.equal(rollback, true);
});

test('用户名格式：中英文数字与指定常用符号，拒绝空格/超短超长/emoji/尖括号', () => {
  assert.equal(normalizeUsername('  季风_07  '), '季风_07');
  assert.equal(normalizeUsername('a#b@c!d$e'), 'a#b@c!d$e');
  assert.equal(normalizeUsername('中文字符测试ok-123.'), '中文字符测试ok-123.');
  assert.equal(normalizeUsername('ab'), 'ab');
  assert.equal(normalizeUsername('A'.repeat(20)), 'A'.repeat(20));
  assert.equal(normalizeUsername(' lead '), 'lead');
  for (const bad of ['', 'a', 'A'.repeat(21), '带 空格', 'a b', '<script>', '名字💡', 'name/with', 'a"b', "a'b", null, undefined, 123]) {
    assert.equal(normalizeUsername(bad), null, JSON.stringify(bad));
  }
});

test('用户名配额：首设免费不占额度、修改满 6 次拒绝、改同名拒绝、过期恢复额度', async () => {
  assert.equal(permissionFor('GET', '/api/user/username'), 'user');
  assert.equal(permissionFor('POST', '/api/user/username'), 'user');
  assert.equal(permissionFor('GET', '/api/admin/strategy-overview'), 'admin');
  assert.equal((await check('GET', '/user/username')).n, 401);
  assert.equal((await check('GET', '/user/username', { cookie: cookie('a'.repeat(43)) }, { role: 'user', must_change_password: true })).n, 403);
  assert.equal((await check('GET', '/user/username', { cookie: cookie('a'.repeat(43)) }, { role: 'user' })).n, 200);

  const uid = '12345678-1234-1234-1234-123456789012';
  const state = { username: null, changes: [] }; // changes: epoch ms
  const now = Date.now();
  const db = {
    connect: async () => db, release() {},
    async query(sql, args = []) {
      if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql) || sql.includes('pg_advisory_xact_lock')) return { rows: [] };
      if (sql.includes('SELECT username FROM app_private.users')) return { rows: [{ username: state.username }] };
      if (sql.includes('FROM app_private.username_changes')) {
        const cutoff = now - 365 * 86400000;
        const recent = state.changes.filter(t => t > cutoff);
        return { rows: [{ n: recent.length, oldest: recent.length ? new Date(Math.min(...recent)) : null }] };
      }
      if (sql.startsWith('UPDATE app_private.users SET username=')) {
        state.username = args[0];
        return { rows: [{ id: uid, email: 'u@a.cn', username: state.username, role: 'user', must_change_password: false }] };
      }
      if (sql.startsWith('INSERT INTO app_private.username_changes')) {
        state.changes.push(now);
        return { rows: [] };
      }
      throw new Error('unexpected SQL: ' + sql);
    },
  };
  const routes = handlers(db);
  const resWrap = () => { const r = { statusCode: 200, json(d) { r.data = d; } }; return r; };
  const callPost = async body => {
    const res = resWrap();
    try { await routes['/api/user/username']({ user: { id: uid }, body }, res); return { status: 200, data: res.data }; }
    catch (e) { return { status: e.status, code: e.authCode, error: e.message }; }
  };

  // 首设成功且不写历史表
  const first = await callPost({ username: '首设昵称' });
  assert.equal(first.status, 200);
  assert.equal(first.data.user.username, '首设昵称');
  assert.equal(first.data.used, 0);
  assert.equal(first.data.remaining, 6);
  assert.equal(state.changes.length, 0);

  // 非法与同名直接拒绝
  assert.equal((await callPost({ username: '带 空格' })).status, 422);
  assert.equal((await callPost({ username: '首设昵称' })).code, 'USERNAME_UNCHANGED');

  // 连续改 6 次全部成功，第 7 次 429
  for (let i = 1; i <= 6; i++) {
    const r = await callPost({ username: '昵称' + i });
    assert.equal(r.status, 200, `第${i}次修改失败`);
    assert.equal(r.data.remaining, 6 - i);
  }
  const seventh = await callPost({ username: '第七次' });
  assert.equal(seventh.status, 429);
  assert.equal(seventh.code, 'USERNAME_LIMIT');
  assert.equal(state.username, '昵称6');
  const quotaRes = resWrap();
  let getUsername;
  mountAuth({ post() {}, patch() {}, delete() {}, use() {}, get: (p, fn) => { if (p === '/api/user/username') getUsername = fn; } }, db);
  await getUsername({ user: { id: uid, username: state.username } }, quotaRes);
  assert.equal(quotaRes.data.remaining, 0);
  assert.ok(quotaRes.data.nextChangeAt);
  // 最早一次修改滚出 365 天窗口后释放 1 次额度，可再改 1 次
  state.changes[0] = now - 366 * 86400000;
  const freed = await callPost({ username: '滚动恢复' });
  assert.equal(freed.status, 200);
  assert.equal(freed.data.remaining, 0);
});
