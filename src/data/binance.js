/**
 * 加密货币数据源 - Binance公开API
 * 无需API Key
 *
 * 域名必须是官方行情镜像 data-api.binance.vision，不是 api.binance.com：
 * 后者对部分地区/机房出口（含 Render 的美国节点、本机）直接连不通或被 451 拦掉，
 * 而 getTicker/getKlines 又是 catch 后返回 null/[]，于是整页「暂无数据」但没有任何报错。
 * 镜像只提供现货行情（/api/v3/*），本模块要的接口它全有；Python 侧打分/回测早就用的它。
 * 可用 BINANCE_BASE 覆盖。
 */
const axios = require('axios');
const dayjs = require('dayjs');

const BINANCE_BASE = process.env.BINANCE_BASE || 'https://data-api.binance.vision';

// 生产环境（Render）出口 IP 被币安 WAF 拦：data-api.binance.vision 一律 HTTP 418、
// api.binance.com 连不通，回落直连只会逐币白等超时（10 币最坏 2–5 分钟）。
// 所以默认关闭直连，只读本机中继快照；本地开发/调试要直连时显式 CRYPTO_ALLOW_DIRECT=1。
const DIRECT_ALLOWED_VALUES = ['1', 'true', 'yes', 'on'];
function directAllowed() {
  return DIRECT_ALLOWED_VALUES.includes(String(process.env.CRYPTO_ALLOW_DIRECT || '').trim().toLowerCase());
}

const Binance = axios.create({
  baseURL: BINANCE_BASE,
  timeout: 15000,
  headers: { 'User-Agent': 'Mozilla/5.0' },
});

// 最近一次取数失败的原因（上游把这些 catch 吞掉了，页面只能看到空表，这里留个钩子给 SSE 报出来）
let lastError = null;
function noteError(symbol, action, e) {
  const status = e?.response?.status;
  lastError = {
    symbol,
    action,
    status: status || null,
    message: status ? `HTTP ${status}` : (e?.code || e?.message || 'unknown'),
    at: new Date().toISOString(),
  };
}
function getLastError() { return lastError; }


/**
 * 行情快照输入（本机中继）
 *
 * Render 的出口 IP 被币安 WAF 拦（data-api.binance.vision 一律 HTTP 418），线上直连取不到数。
 * 本机中继（scripts/cron/publish_crypto_market.py，每小时）把原始 ticker + 日线/4H K 线
 * 推到 crypto-feed 分支 crypto/market.json（单提交快照，推送不触发部署），server 侧加载后
 * 调 setMarketFeed(feed)：getTicker / getKlines 只读快照；快照里没有的符号直接返回空，
 * 不再回落直连（除非 CRYPTO_ALLOW_DIRECT=1）。打分/校验逻辑仍只有这一份实现。
 */
let marketFeed = null;
// 快照生成时刻（ms）。已收盘判定用它，不用服务器读取时的当前时间 —— 见 analyzeSymbol。
function feedTimeMs(feed = marketFeed) {
  const raw = feed?.generated_at_ms ?? (feed?.generated_at ? Date.parse(feed.generated_at) : NaN);
  const ms = Number(raw);
  return Number.isFinite(ms) ? ms : null;
}
function setMarketFeed(feed) {
  // 没有有效生成时间的快照不可用：已收盘判定没有可信的截止时刻就会把盘中 K 线算进去。
  const ok = feed && typeof feed === 'object' && feed.tickers && feed.klines && feedTimeMs(feed) != null;
  marketFeed = ok ? feed : null;
  return marketFeed;
}
function getMarketFeed() { return marketFeed; }


// 主流币种USDT交易对
//
// 币池维护纪律：换符号之前必须先确认该符号的日线还在更新。
// 下面三个都是踩过的坑 —— 接口一律返回 200，K 线却永久冻结，照旧算分会得到一个
// 看起来完全正常的分数，而价格是几个月甚至几年前的：
//   MATICUSDT → 迁 POL（2024-09，K 线停在迁移日）
//   RNDRUSDT  → 迁 RENDER（2024-07）
//   TONUSDT   → 僵尸盘（ticker 仍有 4000 笔/日，日线停在 2026-06-30）
// analyzeSymbol 的 data_ok 会兜住这类符号（标停更、退出排名），但别依赖它兜。
// 【同步点】本机中继 scripts/cron/publish_crypto_market.py 里的 HOT_PAIRS 必须与这里一致。
const HOT_PAIRS = [
  'BTCUSDT','ETHUSDT','SOLUSDT','LINKUSDT','BNBUSDT','XRPUSDT','DOGEUSDT',
  'ADAUSDT','DOTUSDT','LTCUSDT',
];

const SLEEP_MS = 100;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// 数据新鲜度门槛：最后一根「已收盘」K 线距今超过这个时长，就认为该币的数据不再更新。
// 日线给 36h（容忍周末/时区边界），4H 给 8h（容忍一次拉取延迟）。
const STALE_DAILY_MS = 36 * 3600 * 1000;
const STALE_4H_MS = 8 * 3600 * 1000;

// 只保留已收盘的 K 线。binance 的最后一根是进行中的，它的 volume 只累积了一部分，
// 拿去和「完整日均量」相比会系统性偏低（UTC 上午跑尤其明显），突破也会变成「盘中触及」。
function closedOnly(klines, now = Date.now()) {
  return klines.filter(k => k.close_time < now);
}

// 价格按量级取小数位。原来一律 toFixed(4)，PEPE(3.6e-6)/SHIB(3.2e-6) 这种会被舍成 0。
function roundPrice(p) {
  if (!isFinite(p) || p <= 0) return null;
  if (p >= 1000) return +p.toFixed(2);
  if (p >= 1) return +p.toFixed(4);
  if (p >= 0.01) return +p.toFixed(6);
  return +p.toFixed(10);
}

// K 线以 UTC 日界切分，所以数据截止时间也按 UTC 显示。
// 直接用本地时区格式化会显示成「2026-12-14 07:59」，看不出那是 12-13 的日线收盘。
function fmtUTC(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())} UTC`;
}

function normalizeTicker(symbol, d) {
  return {
    symbol,
    name: symbol.replace('USDT', ''),
    price: parseFloat(d.lastPrice),
    pct_change: parseFloat(d.priceChangePercent),
    high: parseFloat(d.highPrice),
    low: parseFloat(d.lowPrice),
    volume: parseFloat(d.volume),
    quote_volume: parseFloat(d.quoteVolume),
    trades: parseInt(d.count),
  };
}

/**
 * 获取交易对Ticker(24h行情)
 */
async function getTicker(symbol) {
  const raw = marketFeed?.tickers?.[symbol];
  if (raw) return normalizeTicker(symbol, raw);
  if (!directAllowed()) return null;
  try {
    const res = await Binance.get('/api/v3/ticker/24hr', { params: { symbol } });
    return normalizeTicker(symbol, res.data);
  } catch(e) { noteError(symbol, 'ticker', e); return null; }
}

/**
 * 批量获取所有主流币Ticker
 */
async function getAllTickers() {
  const results = [];
  for (let i = 0; i < HOT_PAIRS.length; i++) {
    const t = await getTicker(HOT_PAIRS[i]);
    if (t) results.push(t);
    await sleep(SLEEP_MS);
  }
  return results;
}

function normalizeKlines(rows) {
  return rows.map(k => ({
    time: k[0],
    open: parseFloat(k[1]),
    high: parseFloat(k[2]),
    low: parseFloat(k[3]),
    close: parseFloat(k[4]),
    volume: parseFloat(k[5]),
    close_time: k[6],
    quote_volume: parseFloat(k[7]),
    trades: k[8],
  }));
}

/**
 * 获取K线
 * @param {string} symbol
 * @param {string} interval 1d/4h/1h
 * @param {number} limit
 */
async function getKlines(symbol, interval = '1d', limit = 100) {
  const cached = marketFeed?.klines?.[symbol]?.[interval];
  if (Array.isArray(cached) && cached.length) return normalizeKlines(cached).slice(-limit);
  if (!directAllowed()) return [];
  try {
    const res = await Binance.get('/api/v3/klines', {
      params: { symbol, interval, limit }
    });
    return normalizeKlines(res.data);
  } catch(e) { noteError(symbol, 'klines', e); return []; }
}

/**
 * 计算加密货币的技术指标
 */
function calcIndicators(klines) {
  const closes = klines.map(k => k.close);
  const highs = klines.map(k => k.high);
  const lows = klines.map(k => k.low);
  const volumes = klines.map(k => k.volume);
  const n = closes.length;

  const SMA = (period) => {
    if (n < period) return null;
    return closes.slice(-period).reduce((a,b)=>a+b,0) / period;
  };
  const EMA = (period) => {
    if (n < period) return null;
    const k = 2 / (period + 1);
    let ema = closes.slice(0, period).reduce((a,b)=>a+b,0)/period;
    for (let i = period; i < n; i++) ema = closes[i]*k + ema*(1-k);
    return ema;
  };
  const STD = (period) => {
    const m = SMA(period);
    if (m == null) return null;
    const v = closes.slice(-period).reduce((a,b)=>a+Math.pow(b-m,2),0)/period;
    return Math.sqrt(v);
  };
  const RSI = (period=14) => {
    if (n < period+1) return null;
    let gains=0, losses=0;
    for (let i = n-period; i < n; i++) {
      const diff = closes[i] - closes[i-1];
      if (diff > 0) gains += diff; else losses -= diff;
    }
    const avgGain = gains/period, avgLoss = losses/period;
    if (avgLoss === 0) return 100;
    const rs = avgGain/avgLoss;
    return 100 - 100/(1+rs);
  };

  const sma5 = SMA(5), sma10 = SMA(10), sma20 = SMA(20), sma60 = SMA(60);
  const ema12 = EMA(12), ema26 = EMA(26);
  const macdDif = ema12 && ema26 ? ema12 - ema26 : null;
  // 计算MACD DEA（标准9日EMA of DIF）
  let macdDea = null, macdBar = null;
  if (ema12 && ema26 && n >= 35) {
    // 需要完整DIF序列来计算DEA（9日EMA of DIF）
    const difSeries = [];
    for (let i = 26; i < n; i++) {
      // 递归计算到i位置的EMA12和EMA26
      const k12 = 2/13, k26 = 2/27;
      let e12 = closes.slice(0,12).reduce((a,b)=>a+b,0)/12;
      let e26 = closes.slice(0,26).reduce((a,b)=>a+b,0)/26;
      for (let j = 26; j <= i; j++) {
        e12 = closes[j]*k12 + e12*(1-k12);
        e26 = closes[j]*k26 + e26*(1-k26);
      }
      difSeries.push(e12 - e26);
    }
    if (difSeries.length >= 9) {
      const k9 = 2/10;
      let dea = difSeries.slice(0,9).reduce((a,b)=>a+b,0)/9;
      for (let i = 9; i < difSeries.length; i++) {
        dea = difSeries[i]*k9 + dea*(1-k9);
      }
      macdDea = dea;
      macdBar = 2*(macdDif - macdDea);
    }
  }
  const rsi = RSI(14);
  const bollMid = sma20;
  const bollStd = STD(20);
  const bollUpper = bollMid && bollStd ? bollMid + 2*bollStd : null;
  const bollLower = bollMid && bollStd ? bollMid - 2*bollStd : null;

  // 成交量均线
  const volMA5 = volumes.length >= 5 ? volumes.slice(-5).reduce((a,b)=>a+b,0)/5 : null;
  const volMA20 = volumes.length >= 20 ? volumes.slice(-20).reduce((a,b)=>a+b,0)/20 : null;

  return {
    sma5, sma10, sma20, sma60,
    ema12, ema26, macd_dif: macdDif, macd_dea: macdDea, macd_bar: macdBar,
    rsi14: rsi, rsi6: RSI(6),
    boll_upper: bollUpper, boll_mid: bollMid, boll_lower: bollLower,
    vol_ma5: volMA5, vol_ma20: volMA20,
  };
}

/**
 * 单币种技术面条件统计
 *
 * 口径约定（改这里之前先读）：
 * - 所有日线/4H 因子只用**已收盘**的 K 线，不用进行中的那根；
 * - 实时价用 ticker，与指标口径不同源，所以必须同时返回 data_asof（数据截止时间）；
 * - 数据停更的币照常出面，但 data_ok=false、退出排名 —— 旧符号（如迁移前的 MATIC/RNDR）
 *   接口仍返回 200、K 线永久冻结，不校验就会拿两年前的数据算出一个看起来正常的分数；
 * - 只输出「条件统计」，不输出杠杆、止损止盈、仓位或操作指令。
 */
async function analyzeSymbol(symbol) {
  const [ticker, klinesDRaw, klines4HRaw] = await Promise.all([
    getTicker(symbol),
    getKlines(symbol, '1d', 100),
    getKlines(symbol, '4h', 100),
  ]);
  const now = Date.now();
  // 已收盘判定用「快照生成时刻」，不是读取时的服务器当前时间：快照生成时还在进行中的
  // bar，过几分钟服务器再来读会被误判成已收盘，把盘中成交量/未定收盘价带进打分。
  // 停更时长（daysStale / h4Stale）仍按当前时间算。没有快照（直连）时才退回 now。
  const cutoff = feedTimeMs() ?? now;
  const klinesD = closedOnly(klinesDRaw, cutoff);
  const klines4H = closedOnly(klines4HRaw, cutoff);
  if (!ticker || klinesD.length < 60) return null;

  const lastD = klinesD[klinesD.length - 1];
  const daysStale = (now - lastD.close_time) / 86400000;
  const dataOk = daysStale * 86400000 <= STALE_DAILY_MS;

  const dataIssues = [];
  if (!dataOk) dataIssues.push(`日线最后一根停在 ${fmtUTC(lastD.close_time).slice(0, 10)}（停更 ${Math.floor(daysStale)} 天）`);
  if (klines4H.length === 0) {
    dataIssues.push('4H 无已收盘数据，4H 因子未计入');
  } else {
    const h4Stale = (now - klines4H[klines4H.length - 1].close_time) / 3600000;
    if (h4Stale * 3600000 > STALE_4H_MS) dataIssues.push(`4H 停更 ${Math.floor(h4Stale)} 小时`);
    else if (klines4H.length < 60) dataIssues.push('4H 不足 60 根，4H 因子未计入');
  }

  const ind = calcIndicators(klinesD);
  const latest = lastD;
  const score = { total: 50, bull: 0, bear: 0, bull_conditions: [], bear_conditions: [] };
  // 当日 bar 自身的涨跌幅，和日线因子同口径（ticker.pct_change 是滚动 24h，另算）
  const barPct = latest.open > 0 ? (latest.close / latest.open - 1) * 100 : 0;

  // === 趋势判断 ===
  if (ind.sma5 && ind.sma20 && ind.sma60) {
    if (ind.sma5 > ind.sma20 && ind.sma20 > ind.sma60) {
      score.bull += 15;
      score.bull_conditions.push('均线多头排列（日）');
    } else if (ind.sma5 < ind.sma20 && ind.sma20 < ind.sma60) {
      score.bear += 15;
      score.bear_conditions.push('均线空头排列（日）');
    }
  }

  // 4H级别均线
  if (klines4H.length >= 60) {
    const ind4h = calcIndicators(klines4H);
    if (ind4h.sma5 && ind4h.sma20 && ind4h.sma5 > ind4h.sma20) {
      score.bull += 8;
      score.bull_conditions.push('4H均线多头');
    } else if (ind4h.sma5 && ind4h.sma20 && ind4h.sma5 < ind4h.sma20) {
      score.bear += 8;
      score.bear_conditions.push('4H均线空头');
    }
  }

  // === MACD ===
  // 只比当根 DIF 与 DEA，说明不了「刚金叉/刚死叉」，条件文本按实际含义写。
  if (ind.macd_dif != null && ind.macd_dea != null && ind.macd_dif > ind.macd_dea) {
    score.bull += 8;
    score.bull_conditions.push(ind.macd_dif > 0 ? 'MACD 零轴上多头' : 'MACD 零轴下金叉');
  } else if (ind.macd_dif != null && ind.macd_dea != null && ind.macd_dif < ind.macd_dea) {
    score.bear += 8;
    score.bear_conditions.push(ind.macd_dif < 0 ? 'MACD 零轴下空头' : 'MACD 零轴上死叉');
  }

  // === RSI ===
  // 显示保留一位小数：判定用原值、显示用取整会出现「RSI超卖(30)」这种自相矛盾的标签。
  if (ind.rsi14 != null) {
    const r = ind.rsi14.toFixed(1);
    if (ind.rsi14 < 30) { score.bull += 12; score.bull_conditions.push(`RSI超卖(${r})`); }
    else if (ind.rsi14 > 75) { score.bear += 12; score.bear_conditions.push(`RSI超买(${r})`); }
    else if (ind.rsi14 > 50 && ind.rsi14 < 65) { score.bull += 4; score.bull_conditions.push(`RSI偏强(${r})`); }
  }

  // === 突破（已收盘收盘价 vs 已收盘的前 20 根，附加条件用同一根 bar 的涨幅）===
  const high20 = Math.max(...klinesD.slice(-21,-1).map(k=>k.high));
  if (latest.close > high20 && barPct > 2) {
    score.bull += 10;
    score.bull_conditions.push('收盘突破20日新高');
  }
  const low20 = Math.min(...klinesD.slice(-21,-1).map(k=>k.low));
  if (latest.close < low20 && barPct < -3) {
    score.bear += 10;
    score.bear_conditions.push('收盘跌破20日新低');
  }

  // === 成交量（分母不含 latest 自己，两边都是已收盘的完整日线）===
  const volPrev20 = klinesD.slice(-21, -1).map(k => k.volume);
  if (volPrev20.length >= 20) {
    const volAvg20 = volPrev20.reduce((a,b)=>a+b,0) / volPrev20.length;
    const volRatio = volAvg20 > 0 ? latest.volume / volAvg20 : null;
    if (volRatio && volRatio > 2 && barPct > 3) { score.bull += 8; score.bull_conditions.push(`放量上涨(量比${volRatio.toFixed(1)})`); }
    else if (volRatio && volRatio > 2 && barPct < -5) { score.bear += 8; score.bear_conditions.push(`放量下跌(量比${volRatio.toFixed(1)})`); }
  }

  // === BOLL ===
  if (ind.boll_upper && latest.close > ind.boll_upper) { score.bear += 5; score.bear_conditions.push('突破BOLL上轨（超买）'); }
  if (ind.boll_lower && latest.close < ind.boll_lower) { score.bull += 5; score.bull_conditions.push('跌破BOLL下轨（超卖）'); }

  // === 24h涨跌幅极端值（滚动 24h 窗口，与日线不同源，条件文本里写明 24h）===
  if (ticker.pct_change > 10) { score.bear += 8; score.bear_conditions.push(`24h涨${ticker.pct_change.toFixed(1)}%（过热）`); }
  if (ticker.pct_change < -10) { score.bull += 6; score.bull_conditions.push(`24h跌${ticker.pct_change.toFixed(1)}%（恐慌）`); }

  // 计算综合方向
  score.total = 50 + score.bull - score.bear;
  score.total = Math.max(0, Math.min(100, score.total));

  // 档位只描述技术面条件的偏向，不含操作指令。阈值沿用原值，方便和历史快照对照。
  let signal;
  if (score.total >= 72) signal = 'strong_bull';
  else if (score.total >= 60) signal = 'bull';
  else if (score.total >= 41) signal = 'neutral';
  else if (score.total >= 29) signal = 'bear';
  else signal = 'strong_bear';

  return {
    symbol: ticker.name,
    pair: symbol,
    price: ticker.price,                       // 实时价（ticker）
    bar_close: roundPrice(latest.close),       // 最后一根已收盘日线
    pct_24h: ticker.pct_change,
    volume_24h: ticker.quote_volume,
    score: Math.round(score.total),
    bull_score: score.bull,
    bear_score: score.bear,
    signal,
    bull_conditions: score.bull_conditions,
    bear_conditions: score.bear_conditions,
    rsi: ind.rsi14 != null ? +ind.rsi14.toFixed(1) : null,
    macd: ind.macd_dif != null ? +ind.macd_dif.toFixed(6) : null,
    sma20: roundPrice(ind.sma20),
    sma60: roundPrice(ind.sma60),
    data_asof: fmtUTC(lastD.close_time),
    data_ok: dataOk,
    data_issues: dataIssues,
    computed_at: dayjs().format('YYYY-MM-DD HH:mm'),
  };
}

/**
 * 分析所有主流币
 * 排序：数据正常的在前，正常内部按偏离中性的幅度降序；数据停更的沉底 ——
 * 否则一个停更两年的币会凭过期行情排到最前面（改之前 RNDR 就是这么拿到 70 分并列最高）。
 */
async function analyzeAll() {
  const results = [];
  for (const pair of HOT_PAIRS) {
    try {
      const r = await analyzeSymbol(pair);
      if (r) results.push(r);
    } catch(e) {}
    await sleep(150);
  }
  return results.sort((a, b) => {
    if (a.data_ok !== b.data_ok) return a.data_ok ? -1 : 1;
    return Math.abs(50 - b.score) - Math.abs(50 - a.score);
  });
}

module.exports = {
  getTicker, getAllTickers, getKlines, calcIndicators,
  analyzeSymbol, analyzeAll, HOT_PAIRS,
  BINANCE_BASE, getLastError, roundPrice, closedOnly,
  setMarketFeed, getMarketFeed, feedTimeMs, directAllowed,
};
