/**
 * 期权策略信号模块（Binance USDT 线性期权）
 *
 * 买方策略: 买方单买 Call/Put 比较(buyerCandidates)、Long Straddle 双买、Gamma Explosion 末日期权
 * 对冲策略: Protective Put 保护性看跌
 * 卖方策略: Covered Call 备兑、Short Strangle 做空波动率
 *
 * 选腿规则: 先过流动性(双边有报价、相对价差 ≤ MAX_SPREAD)，
 * 再用 Greeks / markIV 相对同到期平值的溢价定价，不再只看行权价距离。
 */

const MAX_SPREAD = 0.25;      // 相对价差上限(中间价两侧)
const MAX_IV_PREMIUM = 0.25;  // 同到期同侧相对平值 IV 的溢价上限
const TARGET_MOVE = 0.10;     // 买方单买的默认情景目标价: ±10%

// 优先窗口内最近一期，无可成交合约时再按剩余天数回退。
function rankedExpiries(chain, min, max) {
  return chain.filter(c => c.daysToExpiry > 0).map(c => ({
    ...c, expiryFallback: c.daysToExpiry < min || c.daysToExpiry > max
  })).sort((a, b) => a.expiryFallback - b.expiryFallback || a.daysToExpiry - b.daysToExpiry);
}

function expiryInfo({ expiryDate, daysToExpiry, expiryFallback }) {
  return { expiryDate, daysToExpiry, expiryFallback };
}

// markIV 按小数(0.55)处理，兼容百分数(55)写法。
function normIv(v) {
  if (!(v > 0)) return null;
  return v > 3 ? v / 100 : v;
}

function relSpread(o) {
  const b = o.bidPrice, a = o.askPrice;
  if (!(b > 0) || !(a > 0)) return null;
  const mid = (a + b) / 2;
  return (a - b) / mid;
}

// 同到期平值附近的 IV，作为「贵不贵」的参照。
function atmIv(expiry, currentPrice) {
  const withIv = expiry.options.filter(o => normIv(o.markIV) != null);
  if (!withIv.length) return null;
  const near = withIv.slice().sort((a, b) => Math.abs(a.strike - currentPrice) - Math.abs(b.strike - currentPrice)).slice(0, 2);
  return near.reduce((s, o) => s + normIv(o.markIV), 0) / near.length;
}

function legQuality(option, expiry, currentPrice) {
  const iv = normIv(option.markIV);
  const atm = atmIv(expiry, currentPrice);
  const spread = relSpread(option);
  return {
    delta: option.delta ?? null,
    iv,
    atmIV: atm,
    ivVsAtm: iv != null && atm != null ? +((iv / atm - 1) * 100).toFixed(1) : null,
    spreadPct: spread != null ? +(spread * 100).toFixed(1) : null,
    volume: option.volume ?? null,
    openInterest: option.openInterest ?? null
  };
}

// 双边有报价且价差可接受；若全都不合格则退回「双边有报价」的集合，避免整块无信号。
function liquid(options, side) {
  const priced = options.filter(o => side === 'sell' ? o.bidPrice > 0 : o.askPrice > 0);
  const tight = priced.filter(o => { const s = relSpread(o); return s != null && s <= MAX_SPREAD; });
  return tight.length ? tight : priced;
}

// 有 Greeks 时按 |delta| 选腿，否则退回行权价距离(原逻辑)。
function pickByDelta(options, targetAbsDelta, targetStrike) {
  if (!options || !options.length) return null;
  const withDelta = options.filter(o => Math.abs(o.delta || 0) > 0);
  if (withDelta.length >= 2) {
    return withDelta.reduce((best, o) =>
      Math.abs(Math.abs(o.delta) - targetAbsDelta) < Math.abs(Math.abs(best.delta) - targetAbsDelta) ? o : best, withDelta[0]);
  }
  return findNearestOption(options, targetStrike);
}

function expiryFor(expiry) {
  return expiryInfo({ expiryDate: expiry.expiryDate, daysToExpiry: expiry.daysToExpiry, expiryFallback: expiry.expiryFallback });
}

function gammaExplosion(params) {
  const { currentPrice, chain, direction = 'up', confidence = 0.6 } = params;
  const signals = [];
  const otmPercent = 0.05 + confidence * 0.25;
  const targetDelta = 0.20;

  for (const expiry of rankedExpiries(chain, 1, 5)) {
    for (const type of ['call', 'put']) {
      const call = type === 'call';
      if (direction !== 'both' && direction !== (call ? 'up' : 'down')) continue;
      const target = currentPrice * (1 + (call ? otmPercent : -otmPercent));
      const strikes = expiry.options.filter(o => o.type === type && o.askPrice > 0 &&
        (call ? o.strike > currentPrice : o.strike < currentPrice));
      const option = pickByDelta(liquid(strikes, 'buy'), targetDelta, target);
      if (!option) continue;
      const q = legQuality(option, expiry, currentPrice);
      const cost = option.askPrice;
      const moveNeeded = (Math.abs(option.strike - currentPrice) + cost) / currentPrice * 100;
      const tooRich = q.ivVsAtm != null && q.ivVsAtm > MAX_IV_PREMIUM * 100;
      signals.push({
        strategy: 'Gamma Explosion', style: 'buyer', action: 'BUY', option,
        direction: call ? 'bullish' : 'bearish',
        ...expiryFor(expiry),
        costUSD: cost, maxLoss: cost,
        moveNeeded: moveNeeded.toFixed(1) + '%',
        quality: q,
        reason: `买入 ${option.strike} ${type}，每份支付 ${cost} USDT，到期需${call ? '上涨' : '下跌'}约 ${moveNeeded.toFixed(1)}% 才能回本，最多亏掉权利金` +
          (tooRich ? `（IV ${q.iv} 高于同到期平值 ${q.ivVsAtm}%，偏贵）` : ''),
        riskReward: { moveNeeded: moveNeeded.toFixed(1) + '%' },
        suggestedPositionPct: Math.min(0.02, confidence * 0.02),
        priority: tooRich ? 'low' : (confidence > 0.8 ? 'high' : 'medium')
      });
    }
    if (signals.length) break;
  }
  return signals;
}

/**
 * 买方单买比较：在同一方向上比较各档 Call/Put 的回本幅度与到目标价的收益成本比。
 * @param {Object} params
 * @param {number} params.targetMove - 情景目标价相对当前价的涨跌幅(默认 +10%/-10%)
 */
function buyerCandidates(params) {
  const { currentPrice, chain, direction = 'up', targetMove = TARGET_MOVE, minDays = 7, maxDays = 45 } = params;
  const isCall = direction === 'up';
  const targetPrice = currentPrice * (1 + (isCall ? targetMove : -targetMove));
  const rows = [];

  for (const expiry of rankedExpiries(chain, minDays, maxDays)) {
    // 优先 7~45 天窗口内的最近一期；窗口内没有挂牌时才用最近可用期限(expiryFallback 会标出来)
    const legs = expiry.options.filter(o => o.type === (isCall ? 'call' : 'put') && o.askPrice > 0 &&
      (isCall ? o.strike > currentPrice : o.strike < currentPrice));
    for (const option of liquid(legs, 'buy')) {
      const q = legQuality(option, expiry, currentPrice);
      if (q.ivVsAtm != null && q.ivVsAtm > MAX_IV_PREMIUM * 100) continue; // 同到期比平值贵太多，不买
      if (option.delta != null && Math.abs(option.delta) < 0.08) continue;  // 到期几乎回不来的深度虚值
      const cost = option.askPrice;
      const breakeven = isCall ? option.strike + cost : option.strike - cost;
      const moveToBreakeven = (isCall ? breakeven / currentPrice - 1 : 1 - breakeven / currentPrice) * 100;
      const payoff = isCall ? Math.max(targetPrice - option.strike, 0) : Math.max(option.strike - targetPrice, 0);
      const roiAtTarget = payoff > 0 ? (payoff - cost) / cost : -1;
      if (roiAtTarget <= 0) continue; // 到情景目标价还亏的档位，不给买方列出来
      // 到目标价的收益/成本，扣掉价差惩罚后再排序
      const rank = roiAtTarget * (1 - Math.min(q.spreadPct ?? 50, 50) / 100);
      rows.push({ option, expiry, q, cost, breakeven, moveToBreakeven, targetPrice, payoff, roiAtTarget, rank });
    }
    if (rows.length) break;
  }

  rows.sort((a, b) => b.rank - a.rank);
  return rows.slice(0, 3).map(r => ({
    strategy: isCall ? '买方单买 Call' : '买方单买 Put',
    style: 'buyer',
    action: 'BUY',
    option: r.option,
    direction: isCall ? 'bullish' : 'bearish',
    ...expiryFor(r.expiry),
    costUSD: r.cost,
    maxLoss: r.cost,
    breakeven: +r.breakeven.toFixed(2),
    moveToBreakeven: r.moveToBreakeven.toFixed(1) + '%',
    targetPrice: +r.targetPrice.toFixed(2),
    roiAtTarget: (r.roiAtTarget * 100).toFixed(0) + '%',
    quality: r.q,
    reason: `花 ${r.cost} USDT 买 1 份 ${r.option.strike} ${isCall ? 'Call' : 'Put'}，到期需${isCall ? '涨' : '跌'}约 ${r.moveToBreakeven.toFixed(1)}% 回本` +
      `；若到期到目标价 ${r.targetPrice.toFixed(0)}，内在价值 ${r.payoff.toFixed(2)}，${r.roiAtTarget >= 0 ? '净赚' : '净亏'} ${(r.roiAtTarget * 100).toFixed(0)}%`,
    suggestedPositionPct: 0.02,
    priority: r.roiAtTarget >= 1 && (r.q.spreadPct == null || r.q.spreadPct <= 15) ? 'high'
      : r.roiAtTarget > 0 ? 'medium' : 'low'
  }));
}

function coveredCall(params) {
  const { currentPrice, chain, targetPrice, holdings = 1 } = params;
  const signals = [];
  const target = targetPrice || currentPrice * 110 / 100;

  for (const expiry of rankedExpiries(chain, 7, 30)) {
    const calls = liquid(expiry.options.filter(o => o.type === 'call' && o.bidPrice > 0 && o.strike >= target), 'sell')
      .sort((a, b) => a.strike - b.strike);
    if (calls.length === 0) continue;
    const selectedCall = calls[0];
    const q = legQuality(selectedCall, expiry, currentPrice);
    const premiumPct = selectedCall.bidPrice / currentPrice * 100;
    const annualizedReturn = (premiumPct / expiry.daysToExpiry) * 365;

    signals.push({
      strategy: 'Covered Call',
      style: 'seller',
      action: 'SELL',
      option: selectedCall,
      ...expiryFor(expiry),
      premium: selectedCall.bidPrice,
      premiumUSD: selectedCall.bidPrice,
      premiumPct: premiumPct.toFixed(2) + '%',
      annualizedReturn: annualizedReturn.toFixed(1) + '%',
      maxProfitPoint: selectedCall.strike,
      quality: q,
      reason: `卖出${expiry.daysToExpiry}天${selectedCall.strike}Call，收权利金${premiumPct.toFixed(2)}%（年化${annualizedReturn.toFixed(0)}%），到期高于行权价时以 USDT 支付差额，持仓上行收益封顶`,
      quantity: holdings,
      priority: premiumPct > 2 ? 'high' : 'medium'
    });
    break;
  }
  return signals;
}

function protectivePut(params) {
  const { currentPrice, chain, maxLossPct = 0.15, holdings = 1 } = params;
  const signals = [];
  const targetStrike = currentPrice * (1 - maxLossPct);

  for (const expiry of rankedExpiries(chain, 15, 60)) {
    const puts = liquid(expiry.options.filter(o => o.type === 'put' && o.askPrice > 0 && o.strike <= currentPrice), 'buy')
      .sort((a, b) => b.strike - a.strike);
    const selectedPut = findNearestOption(puts, targetStrike);
    if (!selectedPut) continue;
    const q = legQuality(selectedPut, expiry, currentPrice);
    const costPct = selectedPut.askPrice / currentPrice * 100;
    const protectedPrice = selectedPut.strike;
    const maxLoss = currentPrice - protectedPrice + selectedPut.askPrice;
    const lossPct = maxLoss / currentPrice * 100;

    signals.push({
      strategy: 'Protective Put',
      style: 'hedge',
      action: 'BUY',
      option: selectedPut,
      ...expiryFor(expiry),
      costPct: costPct.toFixed(2) + '%',
      costUSD: selectedPut.askPrice,
      protectedBelow: protectedPrice,
      maxLoss,
      maxLossPct: lossPct.toFixed(2) + '%',
      quality: q,
      reason: `买入${expiry.daysToExpiry}天${selectedPut.strike}Put作为保护，成本${costPct.toFixed(2)}%，跌破${protectedPrice}后put收益对冲持仓亏损，最大亏损约${lossPct.toFixed(1)}%`,
      quantity: holdings,
      priority: costPct < 3 ? 'high' : 'medium'
    });
    break;
  }
  return signals;
}

function shortStrangle(params) {
  const { currentPrice, chain, upperBound, lowerBound } = params;
  const signals = [];
  if (!upperBound || !lowerBound) return signals;

  for (const expiry of rankedExpiries(chain, 7, 21)) {
    const calls = liquid(expiry.options.filter(o => o.type === 'call'), 'sell').sort((a, b) => a.strike - b.strike);
    const puts = liquid(expiry.options.filter(o => o.type === 'put'), 'sell').sort((a, b) => b.strike - a.strike);
    const shortCall = calls.find(o => o.bidPrice > 0 && o.strike >= upperBound);
    const shortPut = puts.find(o => o.bidPrice > 0 && o.strike <= lowerBound);
    if (!shortCall || !shortPut) continue;

    const totalPremium = shortCall.bidPrice + shortPut.bidPrice;
    const totalPremiumPct = totalPremium / currentPrice * 100;

    signals.push({
      strategy: 'Short Strangle',
      style: 'seller',
      action: 'SELL',
      options: [
        { ...shortCall, side: 'short' },
        { ...shortPut, side: 'short' }
      ],
      ...expiryFor(expiry),
      totalPremium,
      totalPremiumPct: totalPremiumPct.toFixed(2) + '%',
      totalPremiumUSD: totalPremium,
      profitRange: `${shortPut.strike} - ${shortCall.strike}`,
      maxProfit: totalPremium,
      quality: legQuality(shortCall, expiry, currentPrice),
      reason: `判断${expiry.daysToExpiry}天内价格在${shortPut.strike}-${shortCall.strike}区间，卖出${shortCall.strike}Call+${shortPut.strike}Put，双收权利金${totalPremiumPct.toFixed(2)}%，区间内全赚。超过盈亏平衡点后开始亏损`,
      priority: totalPremiumPct > 3 ? 'high' : 'medium',
      warning: '裸卖看涨期权的潜在亏损无上限，需关注 USDT 保证金和强平风险'
    });
    break;
  }
  return signals;
}

function longStraddle(params) {
  const { currentPrice, chain } = params;
  const signals = [];

  for (const expiry of rankedExpiries(chain, 3, 14)) {
    const puts = new Map(expiry.options.filter(o => o.type === 'put' && o.askPrice > 0).map(o => [o.strike, o]));
    const pairCalls = expiry.options.filter(o => o.type === 'call' && o.askPrice > 0 && puts.has(o.strike));
    // 同一行权价 call/put 都在卖，且两腿价差都能接受
    const paired = pairCalls.filter(o => {
      const s1 = relSpread(o), s2 = relSpread(puts.get(o.strike));
      return s1 == null || s2 == null || (s1 <= MAX_SPREAD && s2 <= MAX_SPREAD);
    });
    const pool = paired.length ? paired : pairCalls;
    const atmCall = pickByDelta(pool, 0.5, currentPrice);
    if (!atmCall) continue;
    const atmPut = puts.get(atmCall.strike);
    const q = legQuality(atmCall, expiry, currentPrice);
    const totalCost = atmCall.askPrice + atmPut.askPrice;
    const totalCostPct = totalCost / currentPrice * 100;

    signals.push({
      strategy: 'Long Straddle',
      style: 'buyer',
      action: 'BUY',
      options: [
        { ...atmCall, side: 'long' },
        { ...atmPut, side: 'long' }
      ],
      ...expiryFor(expiry),
      totalCost,
      totalCostPct: totalCostPct.toFixed(2) + '%',
      totalCostUSD: totalCost,
      maxLoss: totalCost,
      moveNeeded: totalCostPct.toFixed(1) + '%',
      quality: q,
      reason: `买入${expiry.daysToExpiry}天平值(${atmCall.strike})Call+Put，成本${totalCostPct.toFixed(2)}%，到期涨跌超过约 ${totalCostPct.toFixed(1)}% 开始盈利，最多亏掉 ${totalCost} USDT`,
      priority: totalCostPct < 10 ? 'high' : 'medium'
    });
    break;
  }
  return signals;
}

// --- 辅助函数 ---

function findNearestOption(options, targetStrike) {
  if (!options || options.length === 0) return null;
  return options.reduce((best, opt) => {
    if (!best) return opt;
    return Math.abs(opt.strike - targetStrike) < Math.abs(best.strike - targetStrike) ? opt : best;
  }, null);
}

const STYLE_RANK = { buyer: 0, hedge: 1, seller: 2 };
const PRIORITY_RANK = { high: 0, medium: 1, low: 2 };

function sortSignals(list) {
  // 注意用 ?? 而不是 ||：high 的序号是 0，`|| 1` 会把它误降成 medium。
  return list.sort((a, b) =>
    (PRIORITY_RANK[a.priority] ?? 1) - (PRIORITY_RANK[b.priority] ?? 1) ||
    (STYLE_RANK[a.style] ?? 1) - (STYLE_RANK[b.style] ?? 1));
}

/**
 * 综合策略扫描
 * @param {Object} params
 * @param {string} params.marketBias - 'buyer'(默认,买方视角) | 'bullish' | 'bearish' | 'neutral'
 */
function scanAllSignals(params) {
  const { currentPrice, chain, marketBias, volatilityRegime } = params;
  const allSignals = [];

  if (marketBias === 'buyer') {
    // 买方视角：不预设方向，只给可买入的单腿与双买，不推卖方策略
    allSignals.push(...buyerCandidates({ currentPrice, chain, direction: 'up' }));
    allSignals.push(...buyerCandidates({ currentPrice, chain, direction: 'down' }));
    allSignals.push(...longStraddle({ currentPrice, chain }));
    return sortSignals(allSignals);
  }

  if (marketBias === 'bullish') {
    allSignals.push(...buyerCandidates({ currentPrice, chain, direction: 'up' }));
    allSignals.push(...gammaExplosion({ currentPrice, chain, direction: 'up', confidence: 0.7 }));
    allSignals.push(...coveredCall({ currentPrice, chain, holdings: 1 }));
  }

  if (marketBias === 'bearish') {
    allSignals.push(...buyerCandidates({ currentPrice, chain, direction: 'down' }));
    allSignals.push(...gammaExplosion({ currentPrice, chain, direction: 'down', confidence: 0.7 }));
  }

  if (marketBias === 'neutral') {
    allSignals.push(...longStraddle({ currentPrice, chain }));
    const upper = currentPrice * 1.08;
    const lower = currentPrice * 0.92;
    allSignals.push(...shortStrangle({ currentPrice, chain, upperBound: upper, lowerBound: lower }));
  }

  if (volatilityRegime === 'high') {
    allSignals.push(...protectivePut({ currentPrice, chain, maxLossPct: 0.15, holdings: 1 }));
  }

  allSignals.push(...protectivePut({ currentPrice, chain, maxLossPct: 0.2, holdings: 1 }));

  return sortSignals(allSignals);
}

module.exports = {
  gammaExplosion,
  coveredCall,
  protectivePut,
  shortStrangle,
  longStraddle,
  buyerCandidates,
  scanAllSignals,
  legQuality
};
