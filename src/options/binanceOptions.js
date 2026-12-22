/** Binance 欧式期权公开行情，报价已是 USDT。 */
const { EAPI, binanceGet } = require('./marketData');

const snapshots = new Map();

function underlying(currency) {
  if (!['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'BNB'].includes(currency)) {
    throw Object.assign(new Error('不支持该期权标的'), { status: 400 });
  }
  return currency + 'USDT';
}

function number(value) {
  return value == null || value === '' || !Number.isFinite(Number(value)) ? null : Number(value);
}

async function getIndexSnapshot(currency = 'BTC') {
  const symbol = underlying(currency.toUpperCase());
  const result = await binanceGet([EAPI], '/eapi/v1/index?underlying=' + symbol, 30000,
    data => number(data?.indexPrice) > 0);
  return { price: Number(result.data.indexPrice), stale: !!result.stale, timestamp: result.timestamp };
}

async function getIndexPrice(currency) {
  return (await getIndexSnapshot(currency)).price;
}

function joinOptions(symbols, marks, tickers, symbol) {
  const byMark = new Map(marks.map(m => [m.symbol, m]));
  const byTicker = new Map(tickers.map(t => [t.symbol, t]));
  return symbols.filter(s => s.underlying === symbol && s.quoteAsset === 'USDT' &&
    (!s.status || s.status === 'TRADING' || s.status === 'ACCEPT_TRADING') &&
    s.strikePrice > 0 && ['CALL', 'PUT'].includes(s.side) && s.expiryDate > Date.now()
  ).map(s => {
    const m = byMark.get(s.symbol) || {};
    const t = byTicker.get(s.symbol) || {};
    return {
      instrument: s.symbol, type: s.side.toLowerCase(), strike: Number(s.strikePrice),
      expiry: Number(s.expiryDate), unit: number(s.unit), minQty: number(s.minQty),
      bidPrice: number(t.bidPrice), askPrice: number(t.askPrice), markPrice: number(m.markPrice),
      markIV: number(m.markIV), bidIV: number(m.bidIV), askIV: number(m.askIV),
      delta: number(m.delta), theta: number(m.theta), gamma: number(m.gamma), vega: number(m.vega),
      volume: number(t.volume), openInterest: number(t.openInterest ?? m.openInterest)
    };
  });
}

async function getOptionChainSummary(currency = 'BTC', expiryTimestamp = null, maxExpiries = 3) {
  currency = currency.toUpperCase();
  const symbol = underlying(currency);
  const nonempty = rows => Array.isArray(rows) && rows.length > 0;
  let snapshot;
  let stale = false;
  try {
    const [info, marks, tickers, index] = await Promise.all([
      binanceGet([EAPI], '/eapi/v1/exchangeInfo', 30000, data => nonempty(data?.optionSymbols)),
      binanceGet([EAPI], '/eapi/v1/mark', 30000, nonempty),
      binanceGet([EAPI], '/eapi/v1/ticker', 30000, nonempty),
      getIndexSnapshot(currency)
    ]);
    // 任一接口降级时整链回退，避免新指数和旧报价拼成新信号。
    if (info.stale || marks.stale || tickers.stale || index.stale) throw new Error('期权行情暂不可用');
    const options = joinOptions(info.data.optionSymbols, marks.data, tickers.data, symbol);
    if (options.length && !options.some(o => o.markPrice != null && (o.bidPrice != null || o.askPrice != null))) {
      throw new Error('期权合约缺少匹配行情');
    }
    snapshot = {
      indexPrice: index.price, options,
      timestamp: [info, marks, tickers, index].map(r => r.timestamp).sort()[0]
    };
    snapshots.set(currency, snapshot);
  } catch (error) {
    snapshot = snapshots.get(currency);
    if (!snapshot) throw error;
    stale = true;
  }

  const now = Date.now();
  const groups = new Map();
  for (const option of snapshot.options) {
    const exp = option.expiry;
    if (exp <= now || (expiryTimestamp != null && exp !== expiryTimestamp)) continue;
    if (!groups.has(exp)) groups.set(exp, []);
    groups.get(exp).push(option);
  }
  const chains = [...groups.keys()].sort((a, b) => a - b).slice(0, maxExpiries).map(exp => ({
    expiryTimestamp: exp,
    expiryDate: new Date(exp).toISOString().slice(0, 10),
    daysToExpiry: Math.ceil((exp - now) / 86400000),
    options: groups.get(exp).sort((a, b) => a.strike - b.strike)
  }));
  return { currency, indexPrice: snapshot.indexPrice, chains, stale, timestamp: snapshot.timestamp };
}

const publicClient = { getIndexPrice, getIndexSnapshot, getOptionChainSummary };
module.exports = { publicClient, underlying };
