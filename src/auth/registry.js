const ROUTE_POLICIES = [
  { method: 'GET', path: '/api/market/overview', policy: 'public' },
  { method: 'GET', path: '/api/stocks', policy: 'user_or_machine' },
  { method: 'GET', path: '/api/stocks/:code', policy: 'user_or_machine' },
  { method: 'GET', path: '/api/industries', policy: 'user' },
  { method: 'GET', path: '/api/sync/progress', policy: 'admin' },
  { method: 'POST', path: '/api/sync', policy: 'admin_or_machine' },
  { method: 'POST', path: '/api/sync/step', policy: 'machine' },
  { method: 'POST', path: '/api/cleanup/remove-stocks', policy: 'admin' },
  { method: 'GET', path: '/api/crypto/market', policy: 'user' },
  { method: 'GET', path: '/api/crypto/ticker/:symbol', policy: 'user' },
  { method: 'GET', path: '/api/db/stats', policy: 'admin' },
  { method: 'GET', path: '/api/monitor/health', policy: 'admin_or_machine' },
  { method: 'GET', path: '/api/settings', policy: 'admin' },
  { method: 'POST', path: '/api/settings', policy: 'admin' },
  { method: 'GET', path: '/api/version', policy: 'public' },
  { method: 'GET', path: '/api/health/db', policy: 'public' },
  { method: 'GET', path: '/api/options/paper', policy: 'user' },
  { method: 'GET', path: '/api/options/diag', policy: 'admin' },
  { method: 'GET', path: '/api/options/chain', policy: 'user_or_machine' },
  { method: 'GET', path: '/api/options/signals', policy: 'user' },
  { method: 'GET', path: '/api/options/snapshots', policy: 'user' },
  { method: 'POST', path: '/api/options/greeks', policy: 'user' },
  { method: 'POST', path: '/api/options/calculator', policy: 'user' },
  { method: 'GET', path: '/api/options/backtest', policy: 'user' },
  { method: 'GET', path: '/api/options/price', policy: 'user' },
  { method: 'GET', path: '/api/datasource', policy: 'admin' },
  { method: 'POST', path: '/api/datasource', policy: 'admin' },
  { method: 'GET', path: '/api/stock-pool', policy: 'admin_or_machine' },
  { method: 'POST', path: '/api/stock-pool/refresh', policy: 'admin_or_machine' },
  { method: 'POST', path: '/api/universe/refresh', policy: 'admin_or_machine' },
  { method: 'GET', path: '/api/universe/stats', policy: 'admin' },
  { method: 'POST', path: '/api/universe/upload-batch', policy: 'machine' },
  { method: 'POST', path: '/api/universe/reset', policy: 'admin' },
  { method: 'POST', path: '/api/klines/upload', policy: 'machine' },
  { method: 'POST', path: '/api/scores/upload', policy: 'machine' },
  { method: 'POST', path: '/api/admin/claim-secret', policy: 'removed' },
  { method: 'POST', path: '/api/admin/reset-data', policy: 'removed' },
  { method: 'POST', path: '/api/stock-pool/add', policy: 'admin' },
  { method: 'GET', path: '/api/portfolio', policy: 'admin' },
  { method: 'POST', path: '/api/portfolio', policy: 'admin' },
  { method: 'DELETE', path: '/api/portfolio/:code', policy: 'admin' },
  { method: 'GET', path: '/api/portfolio/closed', policy: 'admin' },
  { method: 'GET', path: '/api/paper/ashare', policy: 'user' },
  { method: 'GET', path: '/api/paper/crypto', policy: 'user' },
  { method: 'GET', path: '/api/ops/status', policy: 'admin' },
  { method: 'GET', path: '/api/jobs', policy: 'admin' },
  { method: 'POST', path: '/api/jobs/:name/run', policy: 'admin_or_machine' },
  // 快照的另两条路由负责 SPA，不参与 /api 的匹配。
  { method: 'GET', path: '/', policy: 'public' },
  { method: 'GET', path: /^\/(?!api|assets)[^.]*$/, policy: 'public' },

  { method: 'POST', path: '/api/auth/register', policy: 'public' },
  { method: 'POST', path: '/api/auth/login', policy: 'public' },
  { method: 'GET', path: '/api/auth/me', policy: 'public' },
  { method: 'POST', path: '/api/auth/logout', policy: 'public' },
  { method: 'POST', path: '/api/auth/change-password', policy: 'public' },
  { method: 'GET', path: '/api/admin/users', policy: 'admin' },
  { method: 'PATCH', path: '/api/admin/users/:id/role', policy: 'admin' },
  { method: 'PATCH', path: '/api/admin/users/:id/status', policy: 'admin' },
  { method: 'POST', path: '/api/admin/users/:id/reset-password', policy: 'admin' },
  { method: 'DELETE', path: '/api/admin/users/:id', policy: 'admin' },
];

const api = ROUTE_POLICIES.filter(r => String(r.path).startsWith('/api/')).map(r => ({
  ...r, pattern: new RegExp('^' + r.path.replace(/:\w+/g, '[^/]+') + '/?$', 'i'),
}));

function permissionFor(method, path) {
  const verb = method.toUpperCase();
  return api.find(r => r.method === verb && r.pattern.test(path))?.policy ?? null;
}

module.exports = { ROUTE_POLICIES, permissionFor };
