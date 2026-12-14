// 版本同步：后台静默升级，不打断正在看盘的页面。
//
// 旧实现（v1.12.5 及之前，写在 main.jsx 里）有两个坑，都在这里修掉：
//   1) 版本号手写在源码里（停在 v1.4.0），和后端 VERSION（v1.12.5）永久脱节；启动时又把
//      这个旧值写回 localStorage 标记，把「每个版本只刷一次」的闸门自己拆了 →
//      每 5 分钟无限整页刷新，且每轮连刷两次。
//   2) 一命中新版本就立刻 window.location.reload()，正在填表单 / 看图表的用户被打断。
//
// 现在的做法：
//   - APP_VERSION 由 vite 构建时从仓库根 VERSION 注入（见 web/vite.config.js），两边同源；
//   - 发现新版本只在后台把新包 prefetch 下来，**不动当前页面**；
//   - 真正的切换只发生在页面切到后台（document.hidden）那一刻，用户看不到闪烁；
//   - 切换前记滚动位置，换完恢复，回到前台几乎无感。
//
// 已知边界：页面一直保持可见时不会升级（宁可不刷也不打断）；切走再回来即完成切换。

export const APP_VERSION = __APP_VERSION__;

const POLL_MS = 5 * 60 * 1000;
const SCROLL_KEY = 'cwms_scroll_restore';
const LEGACY_KEY = 'cwms_app_version';

let pendingVersion = null;   // 已发现、尚未生效的远端版本
let preparedFor = null;      // 已经预取过资源的版本（避免重复预取）
let applying = false;        // 已经进入升级流程
let applyRetries = 0;        // 因近期有 API 请求在飞而推迟的次数

function log(...args) {
  try {
    if (import.meta.env && import.meta.env.DEV) console.info('[version]', ...args);
  } catch (e) { /* 忽略 */ }
}

// 把新版本的 JS/CSS 先抓进 HTTP 缓存，等真正 reload 时几乎瞬时完成。
// 注意必须取 '/'：服务端的 SPA 回退路由是 /^\/(?!api|assets)[^.]*$/，带点的
// /index.html 匹配不上会直接 404（Cannot GET /index.html），预取就静默失败了。
function prefetchBuild() {
  return fetch('/', { cache: 'no-store' })
    .then((r) => r.text())
    .then((html) => {
      const urls = [...html.matchAll(/(?:src|href)="([^"]+)"/g)]
        .map((m) => m[1])
        .filter((u) => u.startsWith('/assets/') && /\.(js|css)(\?|$)/.test(u));
      if (!urls.length) {
        log('预取兜底：页面 HTML 里没解析到 /assets/ 资源，改为直接 reload 时下载');
        return 0;
      }
      urls.forEach((u) => {
        const link = document.createElement('link');
        link.rel = 'prefetch';
        link.href = u;
        document.head.appendChild(link);
      });
      log('已预取新版资源', urls);
      return urls.length;
    })
    .catch(() => 0);
}

// 最近 ms 毫秒内有没有 /api/ 请求刚结束 —— 有就先别刷，避免打断用户刚发出的写操作
function recentApiActivity(ms = 3000) {
  try {
    const now = performance.now();
    return performance.getEntriesByType('resource').some((e) => (
      typeof e.name === 'string' && e.name.includes('/api/') && now - e.responseEnd < ms
    ));
  } catch (e) {
    return false;
  }
}

function saveScroll() {
  try {
    sessionStorage.setItem(SCROLL_KEY, JSON.stringify({
      y: window.scrollY,
      u: location.pathname + location.search,
    }));
  } catch (e) { /* 隐私模式下写不进去就算了 */ }
}

function restoreScroll() {
  let saved = null;
  try {
    const raw = sessionStorage.getItem(SCROLL_KEY);
    sessionStorage.removeItem(SCROLL_KEY);
    saved = raw ? JSON.parse(raw) : null;
  } catch (e) { return; }
  if (!saved || !saved.y || saved.u !== location.pathname + location.search) return;
  if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
  // 页面数据是异步来的，等高度长够了再滚；最多等 3 秒
  const deadline = Date.now() + 3000;
  const tick = () => {
    if (Date.now() > deadline) return;
    if (document.documentElement.scrollHeight - window.innerHeight >= saved.y - 4) {
      window.scrollTo(0, saved.y);
      return;
    }
    setTimeout(tick, 100);
  };
  setTimeout(tick, 30);
}

// 只在页面不可见时换版本；用户眼睛在页面上时一律不动
function maybeApply() {
  if (!pendingVersion || applying) return;
  if (document.visibilityState !== 'hidden') return;
  if (recentApiActivity() && applyRetries < 10) {
    applyRetries += 1;
    setTimeout(maybeApply, 3000);
    return;
  }
  applying = true;
  saveScroll();
  log('页面已切到后台，静默升级到', pendingVersion, '（原', APP_VERSION, '）');
  window.location.reload();
}

async function checkVersion() {
  try {
    const r = await fetch('/api/version', { cache: 'no-store' });
    const d = await r.json();
    const remote = d && d.version;
    if (!remote || remote === APP_VERSION) return;
    if (remote === preparedFor) {
      pendingVersion = remote;
      maybeApply();
      return;
    }
    preparedFor = remote;
    pendingVersion = remote;
    log('发现新版本', remote, '当前', APP_VERSION, '—— 等页面切后台再换');
    await prefetchBuild();
    maybeApply();
  } catch (e) {
    /* 网络抖动不处理，下一轮再说 */
  }
}

export function initVersionSync() {
  // 旧实现留下的标记（曾被当作「只刷一次」的闸门），清掉免得以后误读
  try { localStorage.removeItem(LEGACY_KEY); } catch (e) { /* 忽略 */ }

  restoreScroll();
  checkVersion();
  setInterval(checkVersion, POLL_MS);

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      maybeApply();
    } else {
      // 回到前台顺手确认一次：若已发现新版本，这次切走时生效
      checkVersion();
    }
  });
}
