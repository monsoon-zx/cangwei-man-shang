const { permissionFor } = require('./registry');
const { secretMatches } = require('./password');
const { readToken, lookupSession } = require('./session');

function isAdminRole(role) {
  return role === 'admin' || role === 'super_admin';
}

// Render 会自动注入 RENDER_EXTERNAL_URL（https://topupup.onrender.com），
// 未显式配 APP_ORIGIN 时用它兜底，否则所有浏览器写请求（含登录/注册）会被 403 BAD_ORIGIN 挡死。
function originAllowed(headers, machine = false, expected = process.env.APP_ORIGIN || process.env.RENDER_EXTERNAL_URL) {
  if (headers.origin !== undefined) return !!expected && headers.origin !== 'null' && headers.origin === expected;
  if (headers.referer !== undefined) {
    try { return new URL(headers.referer).origin === expected; }
    catch { return false; }
  }
  return machine;
}

function createGate(db) {
  return async function authGate(req, res, next) {
    // 挂载于 /api，req.path 不再包含挂载点。
    const path = '/api' + req.path;
    const policy = permissionFor(req.method, path);
    res.set('Cache-Control', 'private, no-store');
    if (!policy) {
      console.warn('[auth] 未登记路由', req.method, path);
      return res.status(403).json({ error: '未登记路由' });
    }
    if (policy === 'removed') return res.status(404).json({ error: '接口不存在' });
    const headers = req.headers;
    const machine = headers['x-admin-secret'] !== undefined;
    if (machine) {
      if (!['machine', 'admin_or_machine', 'user_or_machine'].includes(policy) ||
          ['cookie', 'origin', 'authorization'].some(k => headers[k] !== undefined)) {
        return res.status(403).json({ error: '禁止使用机器凭证' });
      }
      if (!process.env.ADMIN_SECRET) return res.status(503).json({ error: '机器密钥未配置' });
      if (!secretMatches(headers['x-admin-secret'], process.env.ADMIN_SECRET)) {
        return res.status(401).json({ error: '机器凭证无效' });
      }
      req.machine = true;
    }
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      if (!originAllowed(headers, machine)) {
        return res.status(403).json({ code: 'BAD_ORIGIN', error: '请求来源不合法' });
      }
      if (!/^\/api\/klines\/upload\/?$/i.test(path) &&
          !/^application\/json\s*(;|$)/i.test(headers['content-type'] || '')) {
        return res.status(415).json({ error: '请使用 application/json' });
      }
    }
    if (machine) return next();
    if (policy === 'machine') return res.status(403).json({ error: '仅限机器请求' });
    const auth = /^\/api\/auth\//i.test(path);
    if (policy === 'public' && !auth) return next();
    if (!db && (auth || readToken(req))) return res.status(503).json({ error: '认证服务未配置' });
    if (auth && !/\/(me|change-password)\/?$/i.test(path)) return next();
    try {
      req.user = await lookupSession(db, readToken(req), res);
    } catch {
      return res.status(503).json({ error: '认证服务暂不可用' });
    }
    if (auth) return next();
    if (!req.user) return res.status(401).json({ error: '请先登录' });
    if (req.user.must_change_password) return res.status(403).json({ error: '请先修改密码' });
    if (policy.startsWith('admin') && !isAdminRole(req.user.role)) {
      return res.status(403).json({ error: '仅管理员可访问' });
    }
    if (/^\/api\/(sync\/progress|crypto\/market)\/?$/i.test(path)) {
      const timer = setInterval(async () => {
        const current = await lookupSession(db, readToken(req)).catch(() => null);
        if (!current || current.must_change_password || current.role !== req.user.role) res.end();
      }, 30000);
      res.on('close', () => clearInterval(timer));
    }
    next();
  };
}

module.exports = { createGate, originAllowed, isAdminRole };
