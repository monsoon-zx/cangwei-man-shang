/**
 * 期权策略回测引擎（Binance 日线 + BS 合成，无前视）
 *
 * 支持策略:
 * 1. 买入持有 (Buy & Hold 基准)
 * 2. Covered Call 备兑看涨 [卖方]
 * 3. Protective Put 保护性看跌 [对冲]
 * 4. Gamma Explosion 末日轮 [买方]
 * 5. Long Straddle 双买 [买方]
 * 6. Short Strangle 双卖 [卖方]
 *
 * 波动率用法: 每个时点只用该日及之前 30 根的已实现波动率(rollingVol)，
 * 不再用整段样本的波动率(旧版把「最后 30 根」套到全段历史，属前视)。
 */

const { priceOption } = require('./pricing');

function simulateOptionPrice({ S, K, daysToExpiry, iv, type, r = 0 }) {
  const T = Math.max(daysToExpiry, 0) / 365.25;
  return priceOption(type, S, K, T, r, iv);
}

function intrinsic(type, S, K) {
  return type === 'call' ? Math.max(S - K, 0) : Math.max(K - S, 0);
}

/**
 * 时点 i 的已实现波动率：只用 klines[0..i] 的日对数收益，不含未来数据。
 */
function rollingVol(klines, i, lookback = 30, fallback = 0.6) {
  if (i < 2) return fallback;
  const start = Math.max(1, i - lookback + 1);
  const rets = [];
  for (let j = start; j <= i; j++) rets.push(Math.log(klines[j].close / klines[j - 1].close));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const v = rets.reduce((s, x) => s + (x - mean) ** 2, 0) / rets.length;
  const annual = Math.sqrt(v) * Math.sqrt(365);
  return Math.min(Math.max(annual, 0.15), 3);
}

function backtestBuyAndHold(klines) {
  if (klines.length < 2) return { returns: 0, trades: 0 };
  const startPrice = klines[0].close;
  const endPrice = klines[klines.length - 1].close;
  return {
    strategy: 'Buy & Hold',
    style: 'bench',
    returns: ((endPrice - startPrice) / startPrice) * 100,
    startPrice,
    endPrice,
    maxDrawdown: calcMaxDrawdown(klines.map(k => k.close)),
    trades: 0
  };
}

// 历史快照相对价差中位数 10.1%，按中间价两侧各 5.05% 模拟成交。
const HALF_SPREAD = 0.101 / 2;

function fmtReturns(finalValue, initialValue) {
  const returns = (finalValue / initialValue - 1) * 100;
  return { returns: returns.toFixed(2) + '%', returnsPct: returns };
}

// 持有一单位标的，按周期卖 Call 或买 Put。波动率取开仓日的滚动已实现波动率。
function backtestHedge(klines, params, type, period) {
  const { otmPercent = 0.1, r = 0, iv: fallbackIv = 0.6 } = params;
  if (klines.length < 30) return { error: '需要至少30天数据' };

  const covered = type === 'call';
  const sign = covered ? -1 : 1;
  const initialValue = klines[0].close;
  const equity = [initialValue];
  let cash = 0;
  let trades = 0;
  let K;
  let entryIv = fallbackIv;
  for (let i = 0; i < klines.length; i++) {
    const S = klines[i].close;
    const daysLeft = period - i % period;
    if (daysLeft === period) {
      if (i > 0) cash += sign * intrinsic(type, S, K);
      if (i === klines.length - 1) {
        equity.push(S + cash);
        break;
      }
      K = S * (1 - sign * otmPercent);
      entryIv = rollingVol(klines, i, 30, fallbackIv);
      trades++;
    }
    const mid = simulateOptionPrice({ S, K, daysToExpiry: daysLeft, iv: entryIv, type, r }).price;
    if (daysLeft === period) cash -= sign * mid * (1 + sign * HALF_SPREAD);
    const value = i === klines.length - 1 ? mid * (1 - sign * HALF_SPREAD) : mid;
    equity.push(S + cash + sign * value);
  }

  const finalValue = equity[equity.length - 1];
  return {
    strategy: covered ? 'Covered Call' : 'Protective Put',
    style: covered ? 'seller' : 'hedge',
    ...fmtReturns(finalValue, initialValue),
    maxDrawdown: calcMaxDrawdown(equity),
    trades,
    finalValue,
    initialValue
  };
}

function backtestCoveredCall(klines, params = {}) {
  return backtestHedge(klines, params, 'call', 7);
}

function backtestProtectivePut(klines, params = {}) {
  return backtestHedge(klines, params, 'put', 30);
}

// 振幅超过前期平均值 1.5 倍时买入 3 天期虚值期权。
function backtestGammaExplosion(klines, params = {}) {
  const { otmPercent = 0.15, allocationPct = 0.02, r = 0, volLookback = 20, iv: fallbackIv = 0.6 } = params;
  if (klines.length < volLookback + 5) return { error: '数据不足' };

  let cash = 0;
  const holdings = 1;
  let trades = 0;
  let wins = 0;
  let losses = 0;
  const equity = [klines[volLookback].close];
  let openOptions = [];

  for (let i = volLookback; i < klines.length; i++) {
    const k = klines[i];
    const S = k.close;
    // 当日之前 30 根的滚动波动率(不含当日之后的任何信息)
    const iv = rollingVol(klines, i - 1, 30, fallbackIv);

    let atr = 0;
    for (let j = i - volLookback; j < i; j++) {
      atr += klines[j].high - klines[j].low;
    }
    atr /= volLookback;
    const dailyRange = k.high - k.low;

    openOptions = openOptions.filter(opt => {
      opt.daysLeft--;
      if (opt.daysLeft <= 0) {
        const settle = intrinsic(opt.type, S, opt.K);
        const pnl = (settle - opt.cost) * opt.quantity;
        cash += settle * opt.quantity;
        trades++;
        if (pnl > 0) wins++;
        else losses++;
        return false;
      }
      return true;
    });

    if (dailyRange > 1.5 * atr && i < klines.length - 1) {
      const isUp = k.close > klines[i - 1].close;
      const K = isUp ? S * (1 + otmPercent) : S * (1 - otmPercent);
      const type = isUp ? 'call' : 'put';
      const premium = simulateOptionPrice({ S, K, daysToExpiry: 3, iv: iv * 1.2, type, r }).price * (1 + HALF_SPREAD);

      const positionValue = (cash + holdings * S) * allocationPct;
      const quantity = premium > 0 ? positionValue / premium : 0;

      if (quantity > 0) {
        cash -= premium * quantity;
        openOptions.push({ type, K, cost: premium, quantity, daysLeft: 3 });
      }
    }

    let optionValue = 0;
    for (const opt of openOptions) {
      const optVal = simulateOptionPrice({ S, K: opt.K, daysToExpiry: opt.daysLeft, iv: iv * 1.2, type: opt.type, r });
      if (i === klines.length - 1) {
        const bid = optVal.price * (1 - HALF_SPREAD);
        cash += bid * opt.quantity;
        trades++;
        if (bid > opt.cost) wins++;
        else losses++;
      } else {
        optionValue += optVal.price * opt.quantity;
      }
    }

    equity.push(cash + holdings * S + optionValue);
  }

  const finalValue = equity[equity.length - 1];
  const initialValue = klines[volLookback].close;
  return {
    strategy: 'Gamma Explosion (末日期权)',
    style: 'buyer',
    ...fmtReturns(finalValue, initialValue),
    maxDrawdown: calcMaxDrawdown(equity),
    trades,
    wins,
    losses,
    winRate: trades > 0 ? (wins / trades * 100).toFixed(1) + '%' : 'N/A',
    finalValue,
    initialValue
  };
}

function roundStrike(S) {
  if (S >= 1000) return Math.round(S / 100) * 100;
  if (S >= 10) return Math.round(S * 2) / 2;
  return Number(S.toPrecision(4));
}

/**
 * 双买(Long Straddle) / 双卖(Short Strangle) 的周期性回测
 * - 双买: 每 period 天按平值买一份 call + 一份 put，付对手价；到期按内在价值结算
 * - 双卖: 每 period 天卖 8% 虚值 call + 8% 虚值 put，收对手价；规模按「20% 逆向波动耗尽 2% 风险预算」定
 */
function backtestVolTrade(klines, params, kind) {
  const { r = 0, allocationPct = 0.02, period = 7, iv: fallbackIv = 0.6 } = params;
  const isLong = kind === 'long-straddle';
  const name = isLong ? 'Long Straddle (双买)' : 'Short Strangle (双卖)';
  if (klines.length < 45) return { strategy: name, style: isLong ? 'buyer' : 'seller', error: '需要至少45天数据' };

  const holdings = 1;
  let cash = 0, trades = 0, wins = 0, losses = 0;
  let pos = null;
  const equity = [];

  for (let i = 30; i < klines.length; i++) {
    const S = klines[i].close;
    const iv = rollingVol(klines, i, 30, fallbackIv);

    if (pos) {
      pos.daysLeft -= 1;
      if (pos.daysLeft <= 0) {
        const settle = pos.legs.reduce((s, l) => s + (l.side === 'long' ? 1 : -1) * intrinsic(l.type, S, l.K), 0);
        cash += settle * pos.qty;
        const pnl = (isLong ? settle - pos.entryUnit : pos.entryUnit - settle) * pos.qty;
        trades++;
        if (pnl > 0) wins++; else losses++;
        pos = null;
      }
    }

    if (!pos && i < klines.length - 1) {
      const eq = cash + holdings * S;
      const legs = isLong
        ? [{ type: 'call', K: roundStrike(S), side: 'long' }, { type: 'put', K: roundStrike(S), side: 'long' }]
        : [{ type: 'call', K: roundStrike(S * 1.08), side: 'short' }, { type: 'put', K: roundStrike(S * 0.92), side: 'short' }];
      const mid = legs.reduce((s, l) => s + simulateOptionPrice({ S, K: l.K, daysToExpiry: period, iv, type: l.type, r }).price, 0);
      const entryUnit = mid * (isLong ? 1 + HALF_SPREAD : 1 - HALF_SPREAD);
      const qty = isLong
        ? (entryUnit > 0 ? (eq * allocationPct) / entryUnit : 0)
        : (eq * allocationPct) / Math.max(S * 0.20, 1e-9);
      if (qty > 0) {
        pos = { legs, entryUnit, qty, daysLeft: period };
        cash += (isLong ? -1 : 1) * entryUnit * qty;
      }
    }

    let optValue = 0;
    if (pos) {
      const mtm = pos.legs.reduce((s, l) => s + (l.side === 'long' ? 1 : -1) *
        simulateOptionPrice({ S, K: l.K, daysToExpiry: Math.max(pos.daysLeft, 0), iv, type: l.type, r }).price, 0) * pos.qty;
      // 最后一个观测日按对手价平仓
      const exitAdj = i === klines.length - 1 ? (isLong ? 1 - HALF_SPREAD : 1 + HALF_SPREAD) : 1;
      optValue = mtm * exitAdj;
    }
    equity.push(cash + holdings * S + optValue);
  }

  const initialValue = klines[30].close;
  const finalValue = equity[equity.length - 1];
  return {
    strategy: name,
    style: isLong ? 'buyer' : 'seller',
    ...fmtReturns(finalValue, initialValue),
    maxDrawdown: calcMaxDrawdown(equity),
    trades,
    wins,
    losses,
    winRate: trades > 0 ? (wins / trades * 100).toFixed(1) + '%' : 'N/A',
    finalValue,
    initialValue
  };
}

function backtestLongStraddle(klines, params = {}) {
  return backtestVolTrade(klines, params, 'long-straddle');
}

function backtestShortStrangle(klines, params = {}) {
  return backtestVolTrade(klines, params, 'short-strangle');
}

function calcMaxDrawdown(values) {
  if (values.length < 2) return 0;
  let peak = values[0];
  let maxDd = 0;
  for (const v of values) {
    if (v > peak) peak = v;
    const dd = (peak - v) / peak * 100;
    if (dd > maxDd) maxDd = dd;
  }
  return maxDd.toFixed(2) + '%';
}

/**
 * 运行全部策略回测对比
 * @param {Array} klines - K线数据
 * @param {Object} params - otmPercent 等
 */
function runAllBacktests(klines, params = {}) {
  const results = [
    backtestBuyAndHold(klines),
    backtestCoveredCall(klines, params),
    backtestProtectivePut(klines, params),
    backtestGammaExplosion(klines, params),
    backtestLongStraddle(klines, params),
    backtestShortStrangle(klines, params),
  ];

  return {
    period: klines.length > 0 ? {
      start: new Date(klines[0].timestamp).toISOString().split('T')[0],
      end: new Date(klines[klines.length - 1].timestamp).toISOString().split('T')[0],
      days: klines.length
    } : null,
    results
  };
}

module.exports = {
  simulateOptionPrice,
  rollingVol,
  backtestBuyAndHold,
  backtestCoveredCall,
  backtestProtectivePut,
  backtestGammaExplosion,
  backtestLongStraddle,
  backtestShortStrangle,
  runAllBacktests,
  calcMaxDrawdown
};
