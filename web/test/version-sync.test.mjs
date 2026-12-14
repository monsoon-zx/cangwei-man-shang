// 版本同步（web/src/version.js）的状态机回归测试：无依赖，node test/version-sync.test.mjs
// 断言的核心是一条纪律：页面可见时绝不 reload，只有切到后台那一刻才换版本。
import fs from 'node:fs';

const src = fs.readFileSync(new URL('../src/version.js', import.meta.url), 'utf8')
  .replace(/^export /gm, '')
  .replace(/__APP_VERSION__/g, '"v1.12.6"')
  .replace(/import\.meta\.env/g, '({ DEV: true })');

const tick = () => new Promise((r) => setTimeout(r, 30));

function makeEnv({ remoteVersion, initialVisibility = 'visible' }) {
  const env = {
    reloads: 0,
    fetched: [],
    prefetched: [],
    store: new Map(),
    sess: new Map(),
    handlers: {},
    visibility: initialVisibility,
  };

  const doc = {
    head: { appendChild: (el) => env.prefetched.push(el.href) },
    createElement: () => ({ rel: '', href: '', setAttribute() {} }),
    addEventListener: (ev, fn) => { env.handlers[ev] = fn; },
    get documentElement() { return { scrollHeight: 5000 }; },
    get visibilityState() { return env.visibility; },
  };
  const mkStorage = (map) => ({
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    get length() { return map.size; },
    key: (i) => [...map.keys()][i],
  });
  const fakeFetch = (url) => {
    env.fetched.push(url);
    if (url === '/api/version') {
      return Promise.resolve({ json: () => Promise.resolve({ version: remoteVersion }) });
    }
    return Promise.resolve({
      text: () => Promise.resolve(
        '<script type="module" src="/assets/index-abc.js?v=1"></script>'
        + '<link rel="stylesheet" href="/assets/index-abc.css?v=1">'
        + '<link rel="icon" href="/favicon.ico">'
      ),
    });
  };

  env.ls = mkStorage(env.store);
  env.ss = mkStorage(env.sess);

  const factory = new Function(
    'document', 'localStorage', 'sessionStorage', 'fetch', 'performance',
    'location', 'history', 'window', 'setInterval', 'setTimeout', 'console',
    src + '\nreturn { APP_VERSION, initVersionSync };'
  );

  const api = factory(
    doc, env.ls, env.ss, fakeFetch,
    { now: () => 1000, getEntriesByType: () => [] },
    { pathname: '/crypto', search: '', reload: () => { env.reloads += 1; } },
    {}, {
      scrollY: 420, innerHeight: 800, scrollTo: () => {},
      location: { reload: () => { env.reloads += 1; } },
    },
    () => 0, () => 0, { info() {}, warn() {} }
  );

  env.api = api;
  env.doc = doc;
  env.hide = () => { env.visibility = 'hidden'; env.handlers.visibilitychange(); };
  env.show = () => { env.visibility = 'visible'; env.handlers.visibilitychange(); };
  return env;
}

const results = [];
function check(name, cond, extra = '') {
  results.push({ name, pass: !!cond, extra });
}

// 场景 A：服务端有新版本 —— 前台不准刷新，切后台才换
{
  const e = makeEnv({ remoteVersion: 'v9.9.9' });
  e.api.initVersionSync();
  await tick();
  check('A1 注入的 APP_VERSION 正确', e.api.APP_VERSION === 'v1.12.6', e.api.APP_VERSION);
  check('A2 发现新版后前台未刷新', e.reloads === 0, `reloads=${e.reloads}`);
  check('A3 只预取了 js+css（不含 favicon）', e.prefetched.length === 2, JSON.stringify(e.prefetched));
  check('A4 预取的是带 hash 的 /assets/ 资源',
    e.prefetched.every((u) => u.startsWith('/assets/')), JSON.stringify(e.prefetched));
  check('A4b 抓 HTML 用的是 /（带点的 /index.html 会被 SPA 路由 404）',
    e.fetched.includes('/') && !e.fetched.includes('/index.html'), JSON.stringify(e.fetched));
  e.show();
  check('A5 仍在前台时切回可见也不刷新', e.reloads === 0, `reloads=${e.reloads}`);
  e.hide();
  check('A6 切到后台后刷新一次', e.reloads === 1, `reloads=${e.reloads}`);
  const saved = JSON.parse(e.ss.getItem('cwms_scroll_restore') || 'null');
  check('A7 刷新前记录了滚动位置与路由', saved && saved.y === 420 && saved.u === '/crypto',
    JSON.stringify(saved));
}

// 场景 B：前后端版本一致（根治后的常态）—— 任何情况下都不刷新
{
  const e = makeEnv({ remoteVersion: 'v1.12.6' });
  e.api.initVersionSync();
  await tick();
  e.show();
  e.hide();
  await tick();
  check('B1 版本一致时切后台也不刷新', e.reloads === 0, `reloads=${e.reloads}`);
  check('B2 版本一致时不预取任何资源', e.prefetched.length === 0, JSON.stringify(e.prefetched));
}

// 场景 C：连续多轮轮询同一新版 —— 只预取一次（preparedFor 去重）
{
  const e = makeEnv({ remoteVersion: 'v9.9.9' });
  e.api.initVersionSync();
  await tick();
  const first = e.prefetched.length;
  e.hide();
  const reloadsAfterHide = e.reloads;
  check('C1 新版只预取一轮资源', first === 2, `prefetched=${first}`);
  check('C2 隐藏状态只刷新一次', reloadsAfterHide === 1, `reloads=${reloadsAfterHide}`);
}

// 场景 D：旧实现的 localStorage 标记会被清掉
{
  const e = makeEnv({ remoteVersion: 'v1.12.6' });
  e.store.set('cwms_app_version', 'v1.4.0');
  e.api.initVersionSync();
  await tick();
  check('D1 遗留的 cwms_app_version 被清除', e.ls.getItem('cwms_app_version') === null,
    String(e.ls.getItem('cwms_app_version')));
}

const failed = results.filter((r) => !r.pass);
results.forEach((r) => console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.name}${r.pass ? '' : '  → ' + r.extra}`));
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
