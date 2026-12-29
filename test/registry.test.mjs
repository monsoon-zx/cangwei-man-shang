import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { ROUTE_POLICIES } from '../src/auth/registry.js';

const require = createRequire(import.meta.url);

test('Express 5 实际路由与 49 条基线及新增账号路由逐项一致', async t => {
  // 隔离数据库与导入时的行情探测，保留真实 Express 和全部路由装配。
  process.env.NODE_ENV = 'localdev';
  process.env.DISABLE_LEGACY_SCORING = 'true';
  delete process.env.SUPABASE_DB_URL;
  delete process.env.DATABASE_URL;
  for (const path of ['../src/data/db', '../src/data/datasources']) {
    const id = require.resolve(path);
    require.cache[id] = { id, filename: id, loaded: true, exports: {} };
  }
  const writes = [];
  require('../src/data/db').dbBatch = async batch => writes.push(batch.map(item => item.args[0]));
  const app = require('../server.js');
  const actual = app.router.stack.filter(layer => layer.route).flatMap(({ route }) =>
    Object.keys(route.methods).map(method => method.toUpperCase() + ' ' + route.path));
  const key = r => r.method + ' ' + r.path;
  const added = r => /^\/api\/(auth\/|admin\/users|admin\/strategy-overview$|user\/username$)/.test(r.path);
  const baseline = ROUTE_POLICIES.filter(r => !added(r));
  assert.equal(baseline.length, 49);
  assert.equal(baseline.filter(r => String(r.path).startsWith('/api/')).length, 47);
  assert.equal(ROUTE_POLICIES.filter(added).length, 13);
  const removed = baseline.filter(r => r.policy === 'removed').map(key);
  assert.deepEqual(removed.sort(), ['POST /api/admin/claim-secret', 'POST /api/admin/reset-data']);
  assert.equal(new Set(actual).size, actual.length);
  assert.equal(actual.length, 60);
  assert.deepEqual(actual.sort(), ROUTE_POLICIES.filter(r => r.policy !== 'removed').map(key).sort());
  assert.deepEqual([...actual, ...removed].sort(), ROUTE_POLICIES.map(key).sort());

  await t.test('仅允许写本金等保留键，已退役的权重/阈值一律拒写且保留默认值', async () => {
    const layer = app.router.stack.find(l => l.route?.path === '/api/settings' && l.route.methods.post);
    const save = layer.route.stack.at(-1).handle;
    const res = { status(n) { this.code = n; return this; }, json(data) { this.data = data; } };
    for (const key of ['valWeight', 'qualWeight', 'techWeight', 'newEconBonus', 'oldPenalty',
                       'buyThreshold', 'watchThreshold', 'sellThreshold', 'stopLoss', 'takeProfit', 'topCount']) {
      res.code = undefined;
      await save({ body: { [key]: 42 } }, res);
      assert.equal(res.code, 400, `${key} 应被拒绝`);
    }
    await save({ body: { total_capital: '500000' } }, res);
    assert.equal(res.data.settings.total_capital, '500000');
    assert.equal(res.data.settings.valWeight, 35);
    await save({ body: { admin_secret: 'x' } }, res);
    assert.equal(res.code, 400);
    assert.deepEqual(writes, [['total_capital']]);
  });
});
