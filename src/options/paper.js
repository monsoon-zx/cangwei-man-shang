// 单一共享虚拟账户。每日行情采样与策略记账分开。
const INITIAL = 10000;
const beijingTime = now => new Date(now + 8 * 3600000).toISOString();
const money = value => Math.round(value * 100) / 100;

// 选约、开仓、退出和结算的唯一入口。待定期间只采样，不推进账户。
const rule = {
  status: 'pending',
  apply() {
    return { cash: INITIAL, equity: INITIAL, position: null, trade: null };
  },
};

function sample(previous, chain, now) {
  const spot = chain?.indexPrice;
  if (chain?.currency !== 'BTC' || !Number.isFinite(spot) || spot <= 0) return null;
  return {
    day: beijingTime(now).slice(0, 10), at: new Date(now).toISOString(), spot,
    ruleStatus: rule.status,
    ...rule.apply(previous?.ruleStatus === rule.status ? previous : null, chain, now),
  };
}

function report(samples, notice) {
  // 旧规则的账本原样保留。待定期的行情采样不计入业绩。
  const days = rule.status === 'pending' ? [] : samples.filter(d => d.ruleStatus === rule.status);
  const last = days.at(-1);
  const equity = last?.equity ?? INITIAL;
  const trades = days.filter(d => d.trade).map(d => ({ at: d.at, spot: d.spot, ...d.trade }));
  const closed = trades.filter(t => t.action !== 'buy');
  return {
    notice, ruleStatus: rule.status, initial: INITIAL,
    asOf: samples.at(-1)?.at ?? null, cash: last?.cash ?? INITIAL, equity, nav: equity / INITIAL,
    pnl: last ? money(last.equity - INITIAL) : null,
    position: last?.position ?? null, trades: trades.reverse(),
    closed: closed.length,
    winRate: closed.length ? closed.filter(t => t.pnl > 0).length / closed.length : null,
    curve: days.map(d => ({ date: d.day, nav: d.equity / INITIAL })),
  };
}

function createOptionsPaper(db, loadChain) {
  let pending;
  let retryAt = 0;

  async function update() {
    await db.dbIsReady();
    const rows = await db.dbAll('SELECT state FROM option_paper_daily ORDER BY day');
    const days = rows.map(row => JSON.parse(row.state));
    const last = days.at(-1);
    const now = beijingTime(Date.now());
    const day = now.slice(0, 10);
    if (last?.day === day) return report(days);
    if (now.slice(11, 16) < '16:05') {
      return report(days, '今日尚未采样，每天北京时间 16:05 起更新。');
    }
    if (Date.now() >= retryAt) {
      let chain;
      try {
        chain = await loadChain();
      } catch (error) {
        console.warn('[options-paper] 读取期权链失败', error.message);
      }
      const state = sample(last, chain, Date.now());
      if (state && state.day === day) {
        const result = await db.dbRun(
          'INSERT INTO option_paper_daily (day, state) VALUES (?, ?) ON CONFLICT (day) DO NOTHING',
          [day, JSON.stringify(state)]
        );
        // 其他实例可能先写入，只展示最终入库的那一笔。
        if (!result.changes) return update();
        days.push(state);
        return report(days);
      }
      retryAt = Date.now() + 5 * 60000;
    }
    return report(days, '今日缺少有效 BTC 指数，暂未采样，稍后重试。');
  }

  return () => {
    if (!pending) pending = update().finally(() => { pending = null; });
    return pending;
  };
}

module.exports = { createOptionsPaper };
