/**
 * 期权全链快照留存
 * 每次拉取期权链时，按自然日(UTC)落一份完整快照到 option_snapshot 表；
 * 一天只写一次，供日后重建历史 IV 曲面 / 期限结构做真实回测。
 */
const { dbRun, dbAll } = require('../data/db');

const savedKeys = new Set();

function utcDate(ts) {
  return new Date(ts || Date.now()).toISOString().slice(0, 10);
}

/**
 * @param {string} currency
 * @param {Object} chainResult - getOptionChainSummary 的返回 (chains 里需含全部到期)
 */
async function recordOptionsSnapshot(currency, chainResult) {
  if (!chainResult || !Array.isArray(chainResult.chains) || !chainResult.chains.length) {
    return { saved: false, reason: 'empty' };
  }
  const snapshotTs = chainResult.timestamp || Date.now();
  const date = utcDate(snapshotTs);
  const key = currency + ':' + date;
  if (savedKeys.has(key)) return { saved: false, reason: 'already' };

  const options = [];
  for (const c of chainResult.chains) {
    for (const o of c.options || []) {
      options.push({
        expiry: c.expiryDate, type: o.type, strike: o.strike,
        bid: o.bidPrice, ask: o.askPrice, mark: o.markPrice, markIV: o.markIV,
        delta: o.delta, gamma: o.gamma, theta: o.theta, vega: o.vega,
        volume: o.volume, oi: o.openInterest
      });
    }
  }
  if (!options.length) return { saved: false, reason: 'empty' };

  await dbRun(
    'INSERT OR REPLACE INTO option_snapshot (currency, snapshot_date, snapshot_ts, index_price, option_count, payload) VALUES (?,?,?,?,?,?)',
    [currency, date, new Date(snapshotTs).toISOString(), chainResult.indexPrice ?? null, options.length, JSON.stringify(options)]
  );
  savedKeys.add(key);
  return { saved: true, date, count: options.length };
}

async function listOptionSnapshots(currency, limit = 60) {
  return dbAll(
    'SELECT currency, snapshot_date, snapshot_ts, index_price, option_count FROM option_snapshot WHERE currency = ? ORDER BY snapshot_date DESC LIMIT ?',
    [currency, limit]
  );
}

module.exports = { recordOptionsSnapshot, listOptionSnapshots };
