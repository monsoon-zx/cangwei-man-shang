/** 期权模块共用的 Binance 公开行情请求。 */
const KLINE_HOSTS = [
  'data-api.binance.vision', 'api1.binance.com', 'api2.binance.com',
  'api3.binance.com', 'api4.binance.com', 'api-gcp.binance.com'
];
const EAPI = 'eapi.binance.com';
const cooldowns = new Map();
const cache = new Map();
const pending = new Map();

async function requestHost(host, path) {
  const blocked = cooldowns.get(host);
  if (blocked?.until > Date.now()) throw blocked.error;

  const response = await fetch(`https://${host}${path}`, { signal: AbortSignal.timeout(4000) });
  const { status } = response;
  if (!response.ok) {
    const error = Object.assign(new Error(`${host} HTTP ${status}`), { status });
    if (status === 429 || status === 418) {
      const retry = response.headers.get('retry-after');
      const delay = retry && /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
      const until = Date.now() + (delay > 0 ? delay : status === 418 ? 120000 : 60000);
      if (until > (cooldowns.get(host)?.until || 0)) cooldowns.set(host, { until, error });
    }
    await response.body?.cancel?.();
    throw error;
  }
  return { data: await response.json(), timestamp: new Date(Date.now()).toISOString(), status };
}

// 相同请求合并。先试完备用域名，再允许调用者使用旧数据。
async function binanceGet(hosts, path, ttl = 30000, valid = () => true) {
  const key = hosts.join(',') + path + ':' + ttl;
  const previous = cache.get(key);
  if (previous && Date.now() - Date.parse(previous.timestamp) < ttl) return previous;
  if (pending.has(key)) return pending.get(key);

  const load = async () => {
    let lastError;
    for (const host of hosts) {
      try {
        const result = await requestHost(host, path);
        if (!valid(result.data)) throw new Error(`${host} 行情数据无效`);
        if (cache.size >= 128) cache.delete(cache.keys().next().value);
        cache.set(key, result);
        return result;
      } catch (error) { lastError = error; }
    }
    if (previous) return { ...previous, stale: true, error: lastError };
    throw lastError;
  };
  const promise = load().finally(() => pending.delete(key));
  pending.set(key, promise);
  return promise;
}

async function diagnoseBinance() {
  const hosts = [EAPI, KLINE_HOSTS[0], 'api.binance.com', ...KLINE_HOSTS.slice(1)];
  return Promise.all(hosts.map(async host => {
    const path = host === EAPI ? '/eapi/v1/index?underlying=BTCUSDT' : '/api/v3/klines?symbol=BTCUSDT&interval=1d&limit=1';
    try {
      const blocked = cooldowns.get(host);
      if (blocked?.until > Date.now()) throw blocked.error;
      const result = await binanceGet([host], path, 10000);
      if (result.error) throw result.error;
      return { host, status: result.status, error: null };
    } catch (error) {
      return { host, status: error.status || null, error: error.message };
    }
  }));
}

async function klineBatch(symbol, interval, limit, startTime, endTime) {
  const params = new URLSearchParams({ symbol, interval, limit });
  if (startTime != null) params.set('startTime', startTime);
  if (endTime != null) params.set('endTime', endTime);
  const result = await binanceGet(KLINE_HOSTS, '/api/v3/klines?' + params, 600000,
    data => Array.isArray(data) && (endTime != null || data.length > 0) && data.every(k => Array.isArray(k) && k[4] > 0));
  const klines = result.data.map(k => ({
    timestamp: k[0], open: Number(k[1]), high: Number(k[2]), low: Number(k[3]),
    close: Number(k[4]), volume: Number(k[5]), closeTime: k[6]
  }));
  return { klines, stale: !!result.stale, timestamp: result.timestamp };
}

async function getKlines(symbol = 'BTCUSDT', interval = '1d', limit = 500, startTime = null, endTime = null) {
  return (await klineBatch(symbol, interval, limit, startTime, endTime)).klines;
}

/**
 * 获取历史波动率 (从K线计算)
 * @param {Array} klines
 * @param {number} period - 计算周期
 * @returns {number} 年化波动率
 */
function calcHistoricalVolatility(klines, period = 30) {
  if (klines.length < period + 1) return 0.6; // 默认60%

  const returns = [];
  for (let i = klines.length - period; i < klines.length; i++) {
    const ret = Math.log(klines[i].close / klines[i - 1].close);
    returns.push(ret);
  }

  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const variance = returns.reduce((sum, r) => sum + (r - mean) ** 2, 0) / returns.length;
  const dailyVol = Math.sqrt(variance);
  return dailyVol * Math.sqrt(365); // 年化
}

async function getHistoricalSnapshot(symbol = 'BTCUSDT', interval = '1d', days = 365) {
  const klines = [];
  const msPerInterval = interval === '1d' ? 86400000 : interval === '4h' ? 14400000 : 3600000;
  const needed = Math.min(days * (86400000 / msPerInterval), 10000);
  // 首批不带滚动的 Date.now()，不同回测天数共享最近 1000 根。
  let endTime;
  let timestamp;
  let stale = false;
  while (klines.length < needed) {
    const batch = await klineBatch(symbol, interval, 1000, null, endTime);
    timestamp ??= batch.timestamp;
    stale ||= batch.stale;
    klines.unshift(...batch.klines);
    if (batch.klines.length < 1000) break;
    endTime = batch.klines[0].timestamp - 1;
  }
  if (!klines.length) throw new Error('暂无标的 K 线');
  return { klines: klines.slice(-needed), stale, timestamp };
}

async function getHistoricalKlines(...args) {
  return (await getHistoricalSnapshot(...args)).klines;
}

module.exports = {
  EAPI, binanceGet, diagnoseBinance, getKlines, getHistoricalKlines, getHistoricalSnapshot, calcHistoricalVolatility
};
