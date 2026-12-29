/**
 * 仓位满上 Top Up - 后端API Server
 */
const express = require('express');
const { pool: authPool } = require('./src/auth/pool');
const { createGate } = require('./src/auth/gate');
const { mountAuth } = require('./src/auth/routes');
const { verifyPassword } = require('./src/auth/password');
const cron = require('node-cron');
const path = require('path');
const fs = require('fs');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');

// 本次进程的唯一标记（每进程一次）。用途：判断实例是否被重启过（部署/平台重启/OOM/休眠），
// 见启动日志；pid 会被复用，不能单独作为判据。
const BOOT_ID = randomBytes(8).toString('hex');

// ========== 启动前种子数据检查 ==========
if (process.env.NODE_ENV !== 'localdev' && !process.env.SUPABASE_DB_URL && !process.env.DATABASE_URL) {
  (function initSeed() {
    const dbPath = path.join(__dirname, 'data', 'stock_advisor.db');
    const seedPath = path.join(__dirname, 'data', 'seed.db');
    try {
      let needSeed = false;
      if (!fs.existsSync(dbPath)) needSeed = true;
      else { const stat = fs.statSync(dbPath); if (stat.size < 100 * 1024) needSeed = true; }
      if (needSeed && fs.existsSync(seedPath)) { fs.copyFileSync(seedPath, dbPath); console.log('[init] ✅ 已从 seed.db 恢复种子数据库'); }
      else if (needSeed) { console.log('[init] ⚠️ 数据库为空且无 seed.db'); }
    } catch(e) { console.log('[init] 种子检查失败:', e.message); }
  })();
}

const { dbGet, dbAll, dbRun, dbBatch, dbIsReady, usePostgres, useTurso } = require('./src/data/db');
const stockPool = require('./src/data/stock_pool');
const ds = require('./src/data/datasources');
const tq = ds;
// 东方财富K线数据源（含换手率字段，腾讯K线不返回换手率）
const emKline = require('./src/data/eastmoney');
const { calcAllIndicators } = require('./src/factors/indicators');
const { scoreAllStocks, classifyIndustry, syncFinancialData, calcQualityScore, calcValuationScore, calcTechnicalScore, calcTotalScore } = require('./src/strategies/value_score');
const { getMarketOverview, calcMarketConcentration } = require('./src/data/money_flow');
const dayjs = require('dayjs');

// 默认禁用站内旧三维 value_score 评分：线上每日评分由本机 Python（V55/E40/M5）计算上传，
// 旧引擎重算会往 stock_score(value) 写入旧池分数，覆盖或混入本机结果。仅显式设 'false' 才开启。
const legacyScoringDisabled = process.env.DISABLE_LEGACY_SCORING !== 'false';
const isAdminRole = role => role === 'admin' || role === 'super_admin';

const app = express();
if (process.env.RENDER) app.set('trust proxy', 1);
const authGate = createGate(authPool);
app.use('/api', authGate);
// 站点自抓 K 线默认停用（2026-12-10 起改由本机管线直传 POST /api/klines/upload）。
// 三个原因：① codes 硬取自 stock_pool（约 200 只），覆盖不了 600 只选股池；
// ② 靠 node-cron，Render 免费实例休眠即停，盘中/收盘时刻会整段错过；
//    （注：不要再拿「crowding_latest 停在 2026-08-28」当证据——拥挤度计算模块在 v1.8.0
//      就被删了、只剩调用点，无论 cron 多可靠都不可能更新，见 v1.12.5 清理记录。）
// ③ 它写 daily_kline 用 INSERT OR REPLACE，方言层会改写成无条件全列覆盖，
//    把直传补好的 volume/amount/turnover 抹成 NULL，两条链路并存时直传成果会被随时抹掉。
// 排障需要临时恢复自抓：设 KLINE_SYNC_LEGACY=1。
const KLINE_SYNC_LEGACY = process.env.KLINE_SYNC_LEGACY === '1';

// 先鉴权再解析。仅 K 线直传允许 256 KiB，账号接口限制 8 KiB。
const parseDefaultJson = express.json();
const parseAuthJson = express.json({ limit: '8kb' });
const parseKlineUploadJson = express.json({ limit: '256kb' });
app.use('/api', (req, res, next) => {
  if (req.method === 'GET') return next();
  if (/^\/klines\/upload\/?$/i.test(req.path)) return parseKlineUploadJson(req, res, next);
  if (/^\/(auth|admin\/users|user)\//i.test(req.path)) return parseAuthJson(req, res, next);
  return parseDefaultJson(req, res, next);
});
mountAuth(app, authPool);

// 认证表随启动自动建表（migrations/001_auth.sql 幂等）：线上没有手工贴 SQL 的机会，
// 缺表时 /api/health/db 会 503 使部署过不了健康检查。用咨询锁避免并发建表冲突。
let authSchemaReady = null;
function ensureAuthSchema() {
  if (!authPool) return Promise.resolve();
  if (!authSchemaReady) {
    authSchemaReady = (async () => {
      const client = await authPool.connect();
      try {
        await client.query('SELECT pg_advisory_lock(7805,2)');
        const { rows: [t] } = await client.query("SELECT to_regclass('app_private.users') AS t");
        if (!t.t) await client.query(fs.readFileSync(path.join(__dirname, 'migrations/001_auth.sql'), 'utf8'));
        // 002/003 为幂等迁移（角色约束升级 + 超管保护触发器 / 用户名列与改名记录表），每次启动检查，老库自动升级。
        await client.query(fs.readFileSync(path.join(__dirname, 'migrations/002_roles.sql'), 'utf8'));
        await client.query(fs.readFileSync(path.join(__dirname, 'migrations/003_username.sql'), 'utf8'));
      } finally {
        await client.query('SELECT pg_advisory_unlock(7805,2)').catch(() => {});
        client.release();
      }
    })().catch(err => { authSchemaReady = null; throw err; });
  }
  return authSchemaReady;
}

async function confirmAdmin(req, res, next) {
  const { password, confirm } = req.body || {};
  if (confirm !== true || typeof password !== 'string') return res.status(400).json({ error: '请确认并填写当前密码' });
  const { rows: [account] } = await authPool.query(
    "SELECT password_hash FROM app_private.users WHERE id=$1 AND role IN ('admin','super_admin') AND status='active'", [req.user.id]);
  if (!account || !await verifyPassword(password, account.password_hash)) {
    return res.status(403).json({ error: '当前密码不正确' });
  }
  next();
}

// ========== API 路由 ==========

app.get('/api/market/overview', async (req, res) => {
  try {
    const marketData = await getMarketOverview();
    const indices = (marketData.indices.length ? marketData.indices : await tq.getIndexQuotes()) || [];
    if (!indices.length) return res.status(503).json({ error: '指数行情暂不可用，请稍后重试' });
    let sectors = await dbAll(`SELECT sector_code, sector_name, change_pct, leader_name, leader_pct FROM sector_daily ORDER BY trade_date DESC, change_pct DESC LIMIT 40`);
    if (sectors.length === 0) {
      try { const live = await ds.getSectorList(); sectors = (live || []).slice(0, 40).map(s => ({ sector_code: s.sector_code, sector_name: s.sector_name, change_pct: s.change_pct, leader_name: s.leader_name || '', leader_pct: s.leader_pct || 0 })); } catch(e) {}
    }
    const sectorFlows = sectors.map(s => ({ name: s.sector_name, net_inflow: Math.round(s.change_pct * 12), leader_name: s.leader_name, leader_pct: s.leader_pct })).sort((a,b) => b.net_inflow - a.net_inflow);
    const concentration = calcMarketConcentration(sectorFlows);
    const latestDateRow = await dbGet('SELECT MAX(trade_date) as d FROM stock_score');
    const latestDate = latestDateRow?.d;
    const scores = await dbAll(`SELECT s.code, s.total_score, s.signal, s.quality_score, s.valuation_score, s.technical_score, v.pe, i.name, i.total_mv FROM stock_score s LEFT JOIN valuation v ON s.code = v.code AND v.trade_date = (SELECT MAX(trade_date) FROM valuation) LEFT JOIN stock_info i ON s.code = i.code WHERE s.trade_date = ? AND s.strategy = 'value'`, [latestDate]);
    const peValues = scores.map(s => s.pe).filter(v => v && v > 0 && v < 200);
    const medianPE = peValues.sort((a,b) => a-b)[Math.floor(peValues.length/2)] || 15;
    let valuationScore; if (medianPE < 10) valuationScore = 10; else if (medianPE < 14) valuationScore = 25; else if (medianPE < 20) valuationScore = 50; else if (medianPE < 28) valuationScore = 72; else valuationScore = 92;
    const totalAmount = marketData.total_amount_yi || 8000;
    const avgIdxPct = indices.reduce((a,b) => a + (b.pct_chg||0), 0) / indices.length;
    let moneyScore = 50; if (totalAmount < 6000) moneyScore = 20; else if (totalAmount < 8000) moneyScore = 35; else if (totalAmount < 10000) moneyScore = 50; else if (totalAmount < 12000) moneyScore = 62; else if (totalAmount < 15000) moneyScore = 72; else moneyScore = 80;
    if (totalAmount > 12000) { if (avgIdxPct > 1) moneyScore += 10; else if (avgIdxPct < -1) moneyScore -= 20; else if (avgIdxPct < -0.3) moneyScore -= 10; }
    moneyScore = Math.max(0, Math.min(100, moneyScore));
    const conc = concentration.concentration || 30;
    if (conc > 55) moneyScore = Math.min(95, moneyScore + 5); else if (conc < 20) moneyScore = Math.max(10, moneyScore - 5);
    let trendScore = 50;
    for (const idxCode of ['000001','000300']) {
      const kl = await dbAll(`SELECT close FROM daily_kline WHERE code=? ORDER BY trade_date DESC LIMIT 20`, [idxCode]);
      if (kl.length >= 20) { const ma20 = kl.reduce((a,b)=>a+b.close,0)/kl.length; const cur = kl[0].close; if (cur > ma20 * 1.02) trendScore += 15; else if (cur > ma20) trendScore += 5; else if (cur < ma20 * 0.98) trendScore -= 15; else trendScore -= 5; }
    }
    if (avgIdxPct > 1) trendScore += 15; else if (avgIdxPct > 0) trendScore += 5; else if (avgIdxPct < -2) trendScore -= 15; else if (avgIdxPct < -1) trendScore -= 8;
    trendScore = Math.max(0, Math.min(100, trendScore));
    const upIndices = indices.filter(i => i.pct_chg > 0).length;
    let sentimentScore = 50; if (avgIdxPct > 1.5) sentimentScore = 80; else if (avgIdxPct > 0.5) sentimentScore = 65; else if (avgIdxPct > -0.3) sentimentScore = 50; else if (avgIdxPct > -1) sentimentScore = 35; else if (avgIdxPct > -2) sentimentScore = 25; else sentimentScore = 15;
    const temp = Math.round(valuationScore * 0.30 + moneyScore * 0.35 + trendScore * 0.20 + sentimentScore * 0.15);
    let tempDesc, suggestedPos, tempColor;
    if (temp < 20) { tempDesc = '极度寒冷(地量见底)'; suggestedPos = '80-100%'; tempColor = '#2E9E7E'; } else if (temp < 35) { tempDesc = '偏冷(低估区间)'; suggestedPos = '60-80%'; tempColor = '#5FB58D'; } else if (temp < 55) { tempDesc = '温(估值合理)'; suggestedPos = '40-60%'; tempColor = '#D9A93F'; } else if (temp < 70) { tempDesc = '偏热(资金活跃)'; suggestedPos = '20-40%'; tempColor = '#DF8A52'; } else if (temp < 85) { tempDesc = '过热(警惕回调)'; suggestedPos = '10-20%'; tempColor = '#DC6359'; } else { tempDesc = '🔥亢奋泡沫(减仓)'; suggestedPos = '0-10%'; tempColor = '#C44545'; }
    const tempBreakdown = [
      { label: '估值', score: valuationScore, weight: '30%', detail: `PE中位数 ${medianPE.toFixed(1)}x`, color: '#2E9E7E' },
      { label: '资金', score: moneyScore, weight: '35%', detail: `成交${totalAmount}亿 抱团${conc}%`, color: '#4E7FE8' },
      { label: '趋势', score: trendScore, weight: '20%', detail: `均线位置`, color: '#DFA14A' },
      { label: '情绪', score: sentimentScore, weight: '15%', detail: `均涨${avgIdxPct?.toFixed(1)||0}% ${upIndices}涨`, color: '#8E7FD6' },
    ];
    const signalCounts = { buy: 0, watch: 0, hold: 0, sell: 0 };
    scores.forEach(s => { if (signalCounts[s.signal] !== undefined) signalCounts[s.signal]++; });
    const today = dayjs().format('YYYYMMDD');
    const topCandidates = scores.filter(s => s.signal === 'buy' || s.signal === 'watch').sort((a,b) => b.total_score - a.total_score).slice(0, 10);
    const topStocks = [];
    for (const s of topCandidates) {
      const val = await dbGet('SELECT pe, trade_date FROM valuation WHERE code = ? ORDER BY trade_date DESC LIMIT 1', [s.code]);
      const kline = await dbAll('SELECT close, pct_chg, trade_date FROM daily_kline WHERE code = ? ORDER BY trade_date DESC LIMIT 10', [s.code]);
      const todayClose = kline[0]?.close; const todayPct = kline[0]?.pct_chg;
      let pct7d = null; if (kline.length >= 5) { const ref = kline[kline.length - 1]?.close; if (ref && todayClose) pct7d = +((todayClose / ref - 1) * 100).toFixed(2); }
      topStocks.push({ code: s.code, name: s.name, total_score: s.total_score, signal: s.signal, quality: s.quality_score, valuation: s.valuation_score, technical: s.technical_score, pe: val?.pe, close: todayClose, pct_chg: todayPct, pct_7d: pct7d });
    }
    res.json({
      date: dayjs().format('YYYY-MM-DD HH:mm'),
      indices: indices.map(i => ({ name: i.name, code: i.code, close: i.close, pct_chg: i.pct_chg })),
      temperature: { value: temp, label: tempDesc, suggested_position: suggestedPos, median_pe: +medianPE.toFixed(1), color: tempColor, breakdown: tempBreakdown, total_amount: totalAmount, concentration: conc, top_flow_sectors: concentration.top_sectors, worst_flow_sectors: concentration.worst_sectors },
      signal_counts: signalCounts, top_stocks: topStocks, sectors: sectors.slice(0, 10), total_stocks: scores.length,
    });
  } catch (e) { console.warn('[market/overview]', e.message); res.status(503).json({ error: '市场数据暂不可用，请稍后重试' }); }
});

app.get('/api/stocks', async (req, res) => {
  try {
    const { signal, industry, sort = 'total_score', order = 'desc', page = 1, pageSize = 20, minScore, isNewEconomy, isOldman } = req.query;
    const latestDateRow = await dbGet('SELECT MAX(trade_date) as d FROM stock_score');
    const latestDate = latestDateRow?.d;
    let where = `WHERE s.trade_date = ? AND s.strategy = 'value'`;
    const params = [latestDate];
    if (signal) { where += ` AND s.signal = ?`; params.push(signal); }
    if (minScore) { where += ` AND s.total_score >= ?`; params.push(parseInt(minScore)); }
    let rows = await dbAll(`SELECT s.*, COALESCE(s.name,i.name) as _name, COALESCE(s.mktcap_yi, i.total_mv) as total_mv, COALESCE(s.pe, v.pe) as pe, COALESCE(s.pb, v.pb) as pb, COALESCE(s.current_price, k.close) as current_price, k.pct_chg as daily_pct_chg FROM stock_score s LEFT JOIN stock_info i ON s.code = i.code LEFT JOIN valuation v ON v.code = s.code AND v.trade_date = (SELECT MAX(trade_date) FROM valuation WHERE code = s.code) LEFT JOIN daily_kline k ON k.code = s.code AND k.trade_date = (SELECT MAX(trade_date) FROM daily_kline WHERE code = s.code) ${where}`, [...params]);
    rows = rows.map(r => {
      let ind = r.sw_l1 || r.industry || null;
      let isNE = null, isOM = null;
      if (!ind && r.quality_detail) { try { const qd = JSON.parse(r.quality_detail); ind = qd.industry; isNE = qd.isNewEconomy; isOM = qd.isOldman; } catch(e) {} }
      return { ...r, name: r._name || r.name, _industry: ind, _isNewEconomy: isNE, _isOldman: isOM };
    });
    if (industry && industry !== 'all') rows = rows.filter(r => r._industry && r._industry.includes(industry));
    if (isNewEconomy === 'true') rows = rows.filter(r => r._isNewEconomy);
    if (isOldman === 'true') rows = rows.filter(r => r._isOldman);
    const sortField = sort === 'pe' ? 'pe' : sort === 'total_mv' ? 'total_mv' : sort === 'quality' ? 'quality_score' : sort === 'valuation' ? 'valuation_score' : sort === 'technical' ? 'technical_score' : sort === 'crowding' ? 'crowding_score' : sort === 'pct_chg' ? 'pct_chg' : 'total_score';
    const sortOrder = order === 'asc' ? 1 : -1;
    rows.sort((a,b) => { const va = a[sortField] ?? -999, vb = b[sortField] ?? -999; return (va - vb) * sortOrder; });
    const total = rows.length; const p = parseInt(page), ps = parseInt(pageSize);
    const pageData = rows.slice((p-1)*ps, p*ps);
    res.json({ total, page: p, pageSize: ps, data: pageData.map(r => ({ code: r.code, name: r.name, total_score: r.total_score, signal: r.signal, quality_score: r.quality_score, valuation_score: r.valuation_score, technical_score: r.technical_score, crowding_score: r.crowding_score, crowding_level: r.crowding_level, pe: r.pe, total_mv: r.total_mv, current_price: r.current_price, target_price: r.target_price, stop_loss: r.stop_loss, pct_chg: r.daily_pct_chg, industry: r._industry, is_new_economy: r._isNewEconomy, is_oldman: r._isOldman, reason: r.reason ? JSON.parse(r.reason) : [] })) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/stocks/:code', async (req, res) => {
  try {
    const { code } = req.params;
    const info = await dbGet('SELECT * FROM stock_info WHERE code = ?', [code]);
    if (!info) return res.status(404).json({ error: '股票不存在' });
    const latestScore = await dbGet(`SELECT * FROM stock_score WHERE code = ? ORDER BY trade_date DESC LIMIT 1`, [code]);
    const val = await dbGet('SELECT * FROM valuation WHERE code = ? ORDER BY trade_date DESC LIMIT 1', [code]);
    const klines = (await dbAll(`SELECT k.trade_date, k.open, k.high, k.low, k.close, k.volume, k.pct_chg, t.ma5, t.ma10, t.ma20, t.ma60, t.macd_dif, t.macd_dea, t.macd_bar, t.rsi14, t.boll_upper, t.boll_mid, t.boll_lower FROM daily_kline k LEFT JOIN technical_indicators t USING(code, trade_date) WHERE k.code = ? ORDER BY k.trade_date DESC LIMIT 250`, [code])).reverse();
    const tech = klines[klines.length - 1];
    const financials = await dbAll(`SELECT * FROM financial_indicator WHERE code = ? ORDER BY report_date DESC LIMIT 8`, [code]);
    const valDetail = latestScore?.valuation_detail ? JSON.parse(latestScore.valuation_detail) : {};
    const qualityDetail = latestScore?.quality_detail ? JSON.parse(latestScore.quality_detail) : {};
    const qualityLatest = latestScore?.quality_latest ? JSON.parse(latestScore.quality_latest) : {};
    const techDetail = latestScore?.technical_detail ? JSON.parse(latestScore.technical_detail) : {};
    const industry = classifyIndustry(code, info.name);
    res.json({
      code, name: info.name, market: info.market, industry: industry.group.name, is_new_economy: industry.isNewEconomy, is_oldman: industry.isOldman, total_mv: info.total_mv,
      score: latestScore ? { total: latestScore.total_score, quality: latestScore.quality_score, valuation: latestScore.valuation_score, technical: latestScore.technical_score, signal: latestScore.signal, target_price: latestScore.target_price, stop_loss: latestScore.stop_loss, position_pct: latestScore.position_pct, quality_detail: qualityDetail, quality_latest: qualityLatest, valuation_detail: valDetail, technical_detail: techDetail, reason: latestScore.reason ? JSON.parse(latestScore.reason) : [] } : null,
      valuation: val ? { pe: val.pe, pe_ttm: val.pe_ttm, pb: val.pb, dv_ratio: val.dv_ratio, total_mv: val.total_mv } : null,
      klines: klines.map(k => ({ date: k.trade_date, open: k.open, close: k.close, high: k.high, low: k.low, volume: k.volume, pct_chg: k.pct_chg, ma5: k.ma5, ma10: k.ma10, ma20: k.ma20, ma60: k.ma60, macd_dif: k.macd_dif, macd_dea: k.macd_dea, macd_bar: k.macd_bar, boll_upper: k.boll_upper, boll_mid: k.boll_mid, boll_lower: k.boll_lower })),
      financials: financials.map(f => ({ report_date: f.report_date, report_type: f.report_type, roe: f.roe, gross_margin: f.gross_margin, net_margin: f.net_margin, revenue: f.revenue, revenue_yoy: f.revenue_yoy, net_profit: f.net_profit, net_profit_yoy: f.net_profit_yoy, debt_ratio: f.debt_ratio, current_ratio: f.current_ratio, eps: f.eps, roic: f.roic, ocf: f.ocf })),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/industries', async (req, res) => {
  try {
    const latestDateRow = await dbGet('SELECT MAX(trade_date) as d FROM stock_score');
    const latestDate = latestDateRow?.d;
    const rows = await dbAll(`SELECT s.code, s.quality_detail, s.total_score, s.signal FROM stock_score s WHERE s.trade_date = ? AND s.strategy = 'value'`, [latestDate]);
    const industries = {};
    rows.forEach(r => { try { const qd = JSON.parse(r.quality_detail); const ind = qd.industry || '通用'; if (!industries[ind]) industries[ind] = { name: ind, count: 0, avg_score: 0, buy: 0, scores: [] }; industries[ind].count++; industries[ind].scores.push(r.total_score); if (r.signal === 'buy' || r.signal === 'watch') industries[ind].buy++; } catch(e) {} });
    const result = Object.values(industries).map(i => ({ name: i.name, count: i.count, avg_score: Math.round(i.scores.reduce((a,b)=>a+b,0) / i.scores.length), opportunities: i.buy })).sort((a,b) => b.avg_score - a.avg_score);
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ========== 同步进度事件 ==========
const { EventEmitter } = require('events');
const syncEvents = new EventEmitter();
syncEvents.setMaxListeners(50);
let syncRunning = false;
let syncStartTime = 0;

function emitProgress(stage, message, percent, extra = {}) {
  const payload = JSON.stringify({ stage, message, percent, time: dayjs().format('HH:mm:ss'), ...extra });
  console.log('[sync]', payload);
  syncEvents.emit('progress', payload);
}

app.get('/api/sync/progress', (req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write(`retry: 3000\n`);
  res.write(`data: ${JSON.stringify({ type:'status', running: syncRunning, time: dayjs().format('HH:mm:ss') })}\n\n`);
  const onProgress = (data) => { res.write(`data: ${data}\n\n`); };
  syncEvents.on('progress', onProgress);
  res.on('close', () => { syncEvents.removeListener('progress', onProgress); });
});

app.post('/api/sync', async (req, res) => {
  // 如果上次同步超过15分钟还在running，强制重置（防止suspend导致死锁）
  if (syncRunning && syncStartTime > 0 && Date.now() - syncStartTime > 15 * 60 * 1000) {
    console.log('[sync] 检测到超时死锁，重置syncRunning');
    syncRunning = false;
  }
  if (syncRunning) return res.json({ status: 'running', message: '同步正在进行中' });
  syncRunning = true;
  syncStartTime = Date.now();
  const syncMode = req.body?.mode || req.query?.mode || 'incremental';
  const waitForComplete = req.body?.wait === true || req.query?.wait === '1';

  const doSync = (async () => {
    let result = { status: 'ok', klineCount: 0, indCount: 0, errors: 0 };
    let indCount = 0;
    try {
      const currentSettings = userSettings;
      emitProgress('init', syncMode === 'full' ? '开始全量数据同步（拉取2年历史K线）...' : '开始增量同步数据...', 0);
      let codes = await stockPool.getPoolCodes();
      if (codes.length === 0) { const infoRows = await dbAll('SELECT code FROM stock_info'); codes = infoRows.map(r => r.code).filter(c => /^\d{6}$/.test(c)); }
      if (codes.length === 0) {
        emitProgress('list', '数据库为空，加载热门股票池...', 5);
        codes = ['600519','000858','601318','600036','000333','600276','300750','601012','600900','601899','002594','601166','600030','000001','600887','601398','601288','600000','601988','600050','000725','600585','601668','601390','002475','300059','600438','002352','601888','600309','603288','000568','000596','600809','300124','002415','603501','688981','688012','688256','300760','002241','600048','601628','601601','600104','601857','600028','601088','600111','600547','601225','002460','300274'];
      }
      emitProgress('quote', `正在拉取 ${codes.length} 支股票实时行情...`, 5);
      let quotes = [];
      let klineErrors = 0;
      try { quotes = await tq.getQuickStockList(codes); } catch(e) { emitProgress('quote', `行情拉取失败: ${e.message}`, 8); }
      const nowStr = dayjs().format('YYYY-MM-DD HH:mm:ss');
      const today = dayjs().format('YYYYMMDD');
      const infoData = quotes.filter(q=>q.code&&q.name).map(q => ({ code:q.code, name:q.name, market:q.market||(q.code.startsWith('6')?'SH':'SZ'), is_st:q.is_st||(q.name&&q.name.includes('ST')?1:0), total_mv:q.total_mv, circ_mv:q.circ_mv }));
      await dbBatch(infoData.map(r => ({ sql: `INSERT OR REPLACE INTO stock_info (code,name,market,is_st,total_mv,circ_mv,updated_at) VALUES (?,?,?,?,?,?,?)`, args: [r.code, r.name, r.market, r.is_st, r.total_mv, r.circ_mv, nowStr] })));
      const valData = quotes.filter(q=>q.code&&q.pe!=null);
      await dbBatch(valData.map(q => ({ sql: `INSERT OR REPLACE INTO valuation (code,trade_date,pe) VALUES (?,?,?)`, args: [q.code, today, q.pe] })));
      emitProgress('quote', `行情更新完成：${quotes.length} 支`, 15);
      const klineHistoryDays = syncMode === 'full' ? 730 : 60;
      const klineStart = dayjs().subtract(klineHistoryDays,'day').format('YYYYMMDD');
      const klineEnd = dayjs().format('YYYYMMDD');
      emitProgress('kline', KLINE_SYNC_LEGACY ? `更新K线数据（${syncMode === 'full' ? '全量2年' : '近60天增量'}）...` : '站点自抓 K 线已停用，K 线由本机直传写入', 18);
      let klineCount = 0;
      for (let i = 0; KLINE_SYNC_LEGACY && i < codes.length; i++) {
        const code = codes[i];
        try {
          let klines = await emKline.getDailyKline(code, klineStart, klineEnd);
          // 东方财富失败则回退到腾讯+计算换手率
          if (!klines || klines.length === 0) {
            const info = await dbGet('SELECT circ_mv FROM stock_info WHERE code = ?', [code]);
            const tqKlines = await tq.getDailyKline(code, 
              dayjs(klineStart).format('YYYY-MM-DD'), 
              dayjs(klineEnd).format('YYYY-MM-DD')
            );
            if (tqKlines && tqKlines.length > 0) {
              klines = tqKlines.map(k => {
                let turnover = null;
                if (info && info.circ_mv && info.circ_mv > 0 && k.close > 0 && k.volume > 0) {
                  turnover = Math.round((k.volume * 100 * k.close / (info.circ_mv * 1e8) * 100) * 100) / 100;
                }
                return { ...k, turnover };
              });
            }
          }
          if (klines && klines.length > 0) {
            for (let j = 0; j < klines.length; j += 200) {
              await dbBatch(klines.slice(j, j+200).map(k => ({ sql: `INSERT OR REPLACE INTO daily_kline (code,trade_date,open,close,high,low,volume,amount,amplitude,pct_chg,chg,turnover) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, args: [k.code, k.trade_date, k.open, k.close, k.high, k.low, k.volume, k.amount, k.amplitude, k.pct_chg, k.chg, k.turnover] })));
            }
            klineCount += klines.length;
          }
        } catch(e) { klineErrors++; if (klineErrors <= 3) emitProgress('kline', `K线警告: ${code} 拉取失败(${e.message?.slice(0,30)})`, -1); }
        if (i % 5 === 0 || i === codes.length - 1) { const pct = syncMode === 'full' ? 18 + Math.floor((i / codes.length) * 45) : 18 + Math.floor((i / codes.length) * 35); emitProgress('kline', `K线: ${i+1}/${codes.length} (${klineCount}条${klineErrors > 0 ? `, ${klineErrors}个失败` : ''})`, pct); }
        await tq.sleep(syncMode === 'full' ? 120 : 80);
      }
      emitProgress('kline', `K线更新完成：${klineCount} 条${klineErrors > 0 ? `（${klineErrors}个失败）` : ''}`, syncMode === 'full' ? 63 : 53);

      if (syncMode === 'full' && KLINE_SYNC_LEGACY) {
        const indStartPct = 65;
        emitProgress('indicator', '计算技术指标（MA/MACD/RSI/KDJ/BOLL）...', indStartPct);
        const allCodeRows = await dbAll('SELECT DISTINCT code FROM daily_kline');
        const allCodes = allCodeRows.map(r => r.code);
        indCount = 0;
        for (let i = 0; i < allCodes.length; i++) {
          const code = allCodes[i];
          const ks = await dbAll(`SELECT trade_date,close,high,low,volume FROM daily_kline WHERE code = ? ORDER BY trade_date ASC`, [code]);
          if (ks.length < 25) continue;
          const inds = calcAllIndicators(ks);
          const validInds = inds.filter(r => r.ma5 !== null);
          for (let j = 0; j < validInds.length; j += 200) {
            await dbBatch(validInds.slice(j, j+200).map(r => ({ sql: `INSERT OR REPLACE INTO technical_indicators (code,trade_date,ma5,ma10,ma20,ma60,ma120,ma250,vol_ma5,vol_ma20,macd_dif,macd_dea,macd_bar,rsi6,rsi14,kdj_k,kdj_d,kdj_j,boll_upper,boll_mid,boll_lower) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, args: [code, r.trade_date, r.ma5, r.ma10, r.ma20, r.ma60, r.ma120, r.ma250, r.vol_ma5, r.vol_ma20, r.macd_dif, r.macd_dea, r.macd_bar, r.rsi6, r.rsi14, r.kdj_k, r.kdj_d, r.kdj_j, r.boll_upper, r.boll_mid, r.boll_lower] })));
          }
          indCount++;
          if (i % 20 === 0) { const pct = indStartPct + Math.floor((i / allCodes.length) * 12); emitProgress('indicator', `指标: ${i+1}/${allCodes.length}`, pct); }
        }
        emitProgress('indicator', `技术指标计算完成：${indCount} 支`, indStartPct + 12);
        result.indCount = indCount;

        emitProgress('score', '计算多因子评分...', 80);
        if (!legacyScoringDisabled) {
          await scoreAllStocks(true, currentSettings);
        } else {
          console.log('[sync] DISABLE_LEGACY_SCORING=true，跳过旧引擎全量评分');
        }
        emitProgress('score', '评分步骤完成', 87);
        try { emitProgress('pool', '更新关注池...', 97); await stockPool.updateStockPool(200); } catch(e) { console.log('pool update error:', e.message); }
      } else {
        // 增量模式：若禁用了旧打分引擎，则跳过本地评分（由外部 upload 灌入新打分）
        if (!legacyScoringDisabled) {
          emitProgress('score', '增量同步：快速评分中...', 60);
          await scoreAllStocks(false, currentSettings);
          emitProgress('score', '评分完成', 95);
        } else {
          emitProgress('score', 'DISABLE_LEGACY_SCORING=true，跳过本地旧引擎评分（等待外部新打分上传）', 95);
        }
      }

      emitProgress('done', `同步完成！${quotes.length}支行情 / ${klineCount}条K线${syncMode === 'full' ? ' / 全量指标评分' : '（增量快速模式）'}${klineErrors > 0 ? `（${klineErrors}个K线拉取失败）` : ''}`, 100);
      console.log('[' + dayjs().format('YYYY-MM-DD HH:mm') + '] 同步完成 (' + syncMode + ')');
      result = { status: 'completed', mode: syncMode, quotes: quotes.length, klines: klineCount, indicators: indCount, errors: klineErrors };
    } catch(e) {
      emitProgress('error', '同步失败: ' + e.message, -1);
      console.error('同步失败:', e);
      result = { status: 'error', message: e.message };
    } finally {
      syncRunning = false;
      syncStartTime = 0;
      setTimeout(() => syncEvents.emit('progress', JSON.stringify({ type:'done', time: dayjs().format('HH:mm:ss') })), 500);
    }
    return result;
  })();

  if (waitForComplete) {
    const result = await doSync;
    return res.json(result);
  } else {
    res.json({ status: 'started', message: syncMode === 'full' ? '全量数据同步已启动' : '数据同步已启动', mode: syncMode });
    doSync.catch(e => console.error('sync error:', e));
  }
});

// ========== 分步同步 API ==========
// 解决Render免费版suspend问题：每个step在50秒内完成一批，可反复调用
// 前端/GitHub Actions通过轮询逐步完成全量同步

const SYNC_STEP_TIMEOUT = 50000; // 50秒超时，留足Render响应时间
const SYNC_BATCH_SIZE = 20;      // 每批处理20只股票的K线

// 通用分步同步状态（内存中维护，进程重启后从DB推断）
let stepSyncState = {
  kline: { offset: 0, total: 0, codes: [], done: false },
  indicators: { offset: 0, total: 0, codes: [], done: false },
  finance: { offset: 0, total: 0, codes: [], done: false },
  score: { offset: 0, total: 0, codes: [], done: false },
};

function getTimeLeft(startTime) {
  return SYNC_STEP_TIMEOUT - (Date.now() - startTime);
}

function validStockCode(code) {
  return typeof code === 'string' && /^\d{6}$/.test(code);
}

function validUploadDate(date) {
  return typeof date === 'string' && /^(?:\d{8}|\d{4}-\d{2}-\d{2})$/.test(date);
}

function valuePlaceholders(rows, columns) {
  const tuple = '(' + columns.map(() => '?').join(',') + ')';
  return rows.map(() => tuple).join(',');
}

app.post('/api/sync/step', async (req, res) => {
  if (!req.body?.step && req.query?.step) console.warn('[sync/step] 请改用 JSON body 传 step');
  const step = req.body?.step || req.query?.step;
  const batchSize = parseInt(req.body?.batchSize || req.query?.batchSize) || SYNC_BATCH_SIZE;

  if (!step) return res.status(400).json({ error: '缺少step参数' });
  if (legacyScoringDisabled && ['score', 'score-codes', 'score-batch'].includes(step)) {
    return res.status(409).json({ error: '旧评分已关闭，请使用 /api/scores/upload' });
  }

  try {
    const startTime = Date.now();
    let result = {};

    if (step === 'kline') {
      if (!KLINE_SYNC_LEGACY) {
        return res.json({ step: 'kline', processed: 0, klineCount: 0, errors: 0, progress: 'skipped', progressPct: 100, done: true, skipped: true, reason: '站点自抓 K 线已停用，K 线由本机直传写入' });
      }
      // === K线分批同步 ===
      // 如果是第一次调用或codes为空，初始化
      if (stepSyncState.kline.codes.length === 0 || stepSyncState.kline.done) {
        let codes = await stockPool.getPoolCodes();
        if (codes.length === 0) {
          const infoRows = await dbAll('SELECT code FROM stock_info');
          codes = infoRows.map(r => r.code).filter(c => /^\d{6}$/.test(c));
        }
        if (codes.length === 0) {
          // 用内置热门列表
          codes = ['600519','000858','601318','600036','000333','600276','300750','601012','600900','601899','002594','601166','600030','000001','600887','601398','601288','600000','601988','600050','000725','600585','601668','601390','002475','300059','600438','002352','601888','600309','603288','000568','000596','600809','300124','002415','603501','688981','688012','688256','300760','002241','600048','601628','601601','600104','601857','600028','601088','600111','600547','601225','002460','300274'];
        }
        stepSyncState.kline = { offset: 0, total: codes.length, codes, done: false };
      }

      const state = stepSyncState.kline;
      const klineHistoryDays = req.body?.full ? 730 : 60;
      const klineStart = dayjs().subtract(klineHistoryDays, 'day').format('YYYYMMDD');
      const klineEnd = dayjs().format('YYYYMMDD');
      let processed = 0, klineCount = 0, errors = 0;

      // 先拉取本批的实时行情（full模式下跳过以节省时间给K线拉取）
      const isFullMode = req.body?.full === true;
      const batchCodes = isFullMode ? [] : state.codes.slice(state.offset, state.offset + batchSize * 5);
      if (batchCodes.length > 0) {
        try {
          const quotes = await tq.getQuickStockList(batchCodes);
          const nowStr = dayjs().format('YYYY-MM-DD HH:mm:ss');
          const today = dayjs().format('YYYYMMDD');
          const infoData = quotes.filter(q => q.code && q.name).map(q => ({
            code: String(q.code).replace(/^(sh|sz|bj)/, ''),
            name: q.name, market: q.market || (q.code.startsWith('6') ? 'SH' : 'SZ'),
            is_st: q.is_st || (q.name && q.name.includes('ST') ? 1 : 0),
            total_mv: q.total_mv, circ_mv: q.circ_mv
          }));
          await dbBatch(infoData.map(r => ({ sql: `INSERT OR REPLACE INTO stock_info (code,name,market,is_st,total_mv,circ_mv,updated_at) VALUES (?,?,?,?,?,?,?)`, args: [r.code, r.name, r.market, r.is_st, r.total_mv, r.circ_mv, nowStr] })));
          const valData = quotes.filter(q => q.code && q.pe != null).map(q => ({
            code: String(q.code).replace(/^(sh|sz|bj)/, ''), today, pe: q.pe
          }));
          if (valData.length > 0) await dbBatch(valData.map(r => ({ sql: `INSERT OR REPLACE INTO valuation (code,trade_date,pe) VALUES (?,?,?)`, args: [r.code, r.today, r.pe] })));
        } catch(e) { console.log('[step:kline] 行情拉取失败:', e.message); }
      }

      // 拉取K线（full模式并发拉取提升效率）
      // 策略：优先用东方财富（含turnover），失败则回退到腾讯+自行计算turnover
      const klineBatchSize = isFullMode ? 3 : batchSize;
      while (state.offset < state.total && processed < klineBatchSize && getTimeLeft(startTime) > 8000) {
        // 并发拉取本批K线（最多3只并发）
        const remaining = klineBatchSize - processed;
        const concurrentBatch = Math.min(3, remaining, state.total - state.offset);
        const batchCodes = [];
        for (let b = 0; b < concurrentBatch; b++) {
          batchCodes.push(state.codes[state.offset + b]);
        }
        
        // 优先尝试东方财富K线（含换手率）
        const emPromises = batchCodes.map(code =>
          emKline.getDailyKline(code, klineStart, klineEnd).catch(e => {
            errors++;
            console.error(`[step:kline] 东财失败 ${code}:`, e.message);
            return [];
          })
        );
        const emResults = await Promise.all(emPromises);
        
        // 对东方财富失败或数据不新鲜的股票，回退到腾讯K线并计算换手率
        const fallbackCodes = [];
        const freshCutoff = dayjs().subtract(2, 'day').format('YYYYMMDD'); // 最近2个自然日内必须有K线
        for (let i = 0; i < emResults.length; i++) {
          const kl = emResults[i];
          if (!kl || kl.length === 0) { fallbackCodes.push(batchCodes[i]); continue; }
          // 东财返回了数据但最新日期滞后(缺最近2个自然日以上)→视为不完整,用腾讯补齐
          const lastDate = kl[kl.length - 1]?.trade_date;
          if (lastDate && String(lastDate) < freshCutoff) {
            fallbackCodes.push(batchCodes[i]);
          }
        }
        
        let fallbackResults = [];
        if (fallbackCodes.length > 0) {
          // 获取流通市值用于计算换手率
          const circMvMap = {};
          for (const fc of fallbackCodes) {
            const info = await dbGet('SELECT circ_mv, total_mv FROM stock_info WHERE code = ?', [fc]);
            if (info) circMvMap[fc] = info;
          }
          
          const tqPromises = fallbackCodes.map(code =>
            tq.getDailyKline(code,
              dayjs(klineStart).format('YYYY-MM-DD'),
              dayjs(klineEnd).format('YYYY-MM-DD')
            ).catch(e => {
              errors++;
              console.error(`[step:kline] 腾讯回退失败 ${code}:`, e.message);
              return [];
            })
          );
          const tqResults = await Promise.all(tqPromises);
          
          // 为腾讯K线计算换手率: turnover = volume(手) * 100 * close / (circ_mv * 1e8) * 100
          fallbackResults = tqResults.map((klines, idx) => {
            const code = fallbackCodes[idx];
            const info = circMvMap[code];
            if (!klines || klines.length === 0) return [];
            return klines.map(k => {
              let turnover = null;
              if (info && info.circ_mv && info.circ_mv > 0 && k.close > 0 && k.volume > 0) {
                // circ_mv是亿元，volume是手(100股/手)
                // turnover(%) = volume(手) * 100(股/手) * close / (circ_mv * 1e8) * 100
                turnover = Math.round((k.volume * 100 * k.close / (info.circ_mv * 1e8) * 100) * 100) / 100;
              }
              return { ...k, turnover };
            });
          });
        }
        
        // 合并结果写入DB（回退的股票只用腾讯数据，避免与东财部分数据重复/复权不一致）
        const fallbackSet = new Set(fallbackCodes);
        const allKlines = [];
        for (let i = 0; i < emResults.length; i++) {
          if (emResults[i] && emResults[i].length > 0 && !fallbackSet.has(batchCodes[i])) {
            allKlines.push(...emResults[i]);
          }
        }
        for (const fr of fallbackResults) {
          if (fr && fr.length > 0) allKlines.push(...fr);
        }
        
        if (allKlines.length > 0) {
          for (let j = 0; j < allKlines.length; j += 200) {
            await dbBatch(allKlines.slice(j, j + 200).map(k => ({ sql: `INSERT OR REPLACE INTO daily_kline (code,trade_date,open,close,high,low,volume,amount,amplitude,pct_chg,chg,turnover) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, args: [k.code, k.trade_date, k.open, k.close, k.high, k.low, k.volume, k.amount, k.amplitude, k.pct_chg, k.chg, k.turnover] })));
          }
          klineCount += allKlines.length;
        }
        
        state.offset += concurrentBatch;
        processed += concurrentBatch;
      }

      state.done = state.offset >= state.total;
      result = {
        step: 'kline', processed, klineCount, errors,
        progress: `${state.offset}/${state.total}`,
        progressPct: Math.round(state.offset / state.total * 100),
        done: state.done,
        timeElapsed: Date.now() - startTime,
      };

      if (state.done) {
        stepSyncState.kline = { offset: 0, total: 0, codes: [], done: false };
      }
    } else if (step === 'fix-turnover') {
      // === 用DB中已有数据批量计算换手率 ===
      // 单条SQL批量更新，避免逐条UPDATE太慢
      const startTimeFT = Date.now();
      
      // 使用子查询批量更新（PostgreSQL语法）
      await dbRun(`
        UPDATE daily_kline SET turnover = sub.turnover
        FROM (
          SELECT k.code, k.trade_date,
            ROUND(CAST(k.volume * 100 * k.close / (i.circ_mv * 100000000) * 100 AS numeric), 2) as turnover
          FROM daily_kline k
          JOIN stock_info i ON k.code = i.code
          WHERE (k.turnover IS NULL OR k.turnover = 0)
            AND i.circ_mv > 0 AND k.volume > 0 AND k.close > 0
          LIMIT 5000
        ) sub
        WHERE daily_kline.code = sub.code AND daily_kline.trade_date = sub.trade_date
      `);
      
      const totalNull = (await dbGet(`SELECT COUNT(*) as c FROM daily_kline k JOIN stock_info i ON k.code = i.code WHERE (k.turnover IS NULL OR k.turnover = 0) AND i.circ_mv > 0`))?.c || 0;
      
      result = {
        step: 'fix-turnover', remaining: totalNull,
        done: totalNull === 0,
        timeElapsed: Date.now() - startTime,
      };
    } else if (step === 'indicators') {
      if (!KLINE_SYNC_LEGACY) {
        return res.json({ step: 'indicators', processed: 0, done: true, skipped: true, reason: '技术指标由直传端点按增量重算，站点不再全库重算' });
      }
      // === 技术指标分批计算 ===
      if (stepSyncState.indicators.codes.length === 0 || stepSyncState.indicators.done) {
        const allCodeRows = await dbAll('SELECT DISTINCT code FROM daily_kline');
        stepSyncState.indicators = { offset: 0, total: allCodeRows.length, codes: allCodeRows.map(r => r.code), done: false };
      }

      const state = stepSyncState.indicators;
      const indBatchSize = batchSize * 3; // 指标计算是本地操作，可以快一些
      let processed = 0, indCount = 0;

      while (state.offset < state.total && processed < indBatchSize && getTimeLeft(startTime) > 5000) {
        const code = state.codes[state.offset];
        try {
          // 只查必要字段，减少远程DB传输量
          const ks = await dbAll(`SELECT trade_date,close,high,low,volume FROM daily_kline WHERE code = ? ORDER BY trade_date ASC`, [code]);
          if (ks.length >= 25) {
            const inds = calcAllIndicators(ks);
            // 只写入最近250天的指标，减少DB写入量
            const recentInds = inds.slice(-250).filter(r => r.ma5 !== null);
            // 使用多行VALUES单一INSERT，减少DB往返
            if (recentInds.length > 0) {
              const valuesStr = recentInds.map(r =>
                `('${code}','${r.trade_date}',${r.ma5 ?? 'NULL'},${r.ma10 ?? 'NULL'},${r.ma20 ?? 'NULL'},${r.ma60 ?? 'NULL'},${r.ma120 ?? 'NULL'},${r.ma250 ?? 'NULL'},${r.vol_ma5 ?? 'NULL'},${r.vol_ma20 ?? 'NULL'},${r.macd_dif ?? 'NULL'},${r.macd_dea ?? 'NULL'},${r.macd_bar ?? 'NULL'},${r.rsi6 ?? 'NULL'},${r.rsi14 ?? 'NULL'},${r.kdj_k ?? 'NULL'},${r.kdj_d ?? 'NULL'},${r.kdj_j ?? 'NULL'},${r.boll_upper ?? 'NULL'},${r.boll_mid ?? 'NULL'},${r.boll_lower ?? 'NULL'})`
              ).join(',');
              await dbRun(`INSERT INTO technical_indicators (code,trade_date,ma5,ma10,ma20,ma60,ma120,ma250,vol_ma5,vol_ma20,macd_dif,macd_dea,macd_bar,rsi6,rsi14,kdj_k,kdj_d,kdj_j,boll_upper,boll_mid,boll_lower) VALUES ${valuesStr} ON CONFLICT (code,trade_date) DO UPDATE SET ma5=EXCLUDED.ma5,ma10=EXCLUDED.ma10,ma20=EXCLUDED.ma20,ma60=EXCLUDED.ma60,ma120=EXCLUDED.ma120,ma250=EXCLUDED.ma250,vol_ma5=EXCLUDED.vol_ma5,vol_ma20=EXCLUDED.vol_ma20,macd_dif=EXCLUDED.macd_dif,macd_dea=EXCLUDED.macd_dea,macd_bar=EXCLUDED.macd_bar,rsi6=EXCLUDED.rsi6,rsi14=EXCLUDED.rsi14,kdj_k=EXCLUDED.kdj_k,kdj_d=EXCLUDED.kdj_d,kdj_j=EXCLUDED.kdj_j,boll_upper=EXCLUDED.boll_upper,boll_mid=EXCLUDED.boll_mid,boll_lower=EXCLUDED.boll_lower`);
            }
            indCount++;
          }
        } catch(e) { console.log(`[indicators] ${code} error:`, e.message); }
        state.offset++;
        processed++;
      }

      state.done = state.offset >= state.total;
      result = {
        step: 'indicators', processed, indCount,
        progress: `${state.offset}/${state.total}`,
        progressPct: Math.round(state.offset / state.total * 100),
        done: state.done,
        timeElapsed: Date.now() - startTime,
      };

      if (state.done) {
        stepSyncState.indicators = { offset: 0, total: 0, codes: [], done: false };
      }
    } else if (step === 'score') {
      // === 评分（含财务数据补全）===
      // 评分本身是一步完成，但可以限制只处理部分股票
      const fullScore = req.body?.full !== false;
      await scoreAllStocks(fullScore, userSettings);
      result = { step: 'score', done: true, timeElapsed: Date.now() - startTime };


    } else if (step === 'score-codes') {
      // === 指定股票列表评分（客户端控制进度，不依赖服务器内存state）===
      const codesParam = req.query.codes || req.body?.codes;
      const codeList = (codesParam || '').split(',').map(s => s.trim()).filter(s => /^\d{6}$/.test(s));
      if (codeList.length === 0) {
        result = { step: 'score-codes', error: 'no codes provided', processed: 0 };
      } else {
        const today = dayjs().format('YYYYMMDD');
        let processed = 0, scoreCount = 0;
        const results = [];
        for (const code of codeList) {
          if (getTimeLeft(startTime) < 5000) break;
          try {
            const info = await dbGet('SELECT name FROM stock_info WHERE code = ?', [code]);
            const name = info?.name || code;
            const quality = await calcQualityScore(code);
            if (quality) {
              const valuation = await calcValuationScore(code);
              const technical = await calcTechnicalScore(code);
              const total = calcTotalScore(code, quality, valuation, technical, null, userSettings);
              const latestKline = await dbGet('SELECT close FROM daily_kline WHERE code = ? ORDER BY trade_date DESC LIMIT 1', [code]);
              const currentPrice = latestKline?.close;
              let targetPrice = null, stopLoss = null;
              if (currentPrice) {
                const industry = classifyIndustry(code, name);
                if (total.signal === 'buy') { const upside = industry.isNewEconomy?0.4:industry.isOldman?0.2:0.3; targetPrice = +(currentPrice*(1+upside)).toFixed(2); stopLoss = +(currentPrice*(industry.isOldman?0.92:0.85)).toFixed(2); }
                else { stopLoss = +(currentPrice*(industry.isOldman?0.92:0.85)).toFixed(2); }
              }
              let positionPct = 5;
              if (total.signal === 'buy') positionPct = total.total_score >= 75 ? 15 : 10;
              else positionPct = 0;
              results.push({ code, name, trade_date: today, strategy: 'value',
                quality_score: quality.score, valuation_score: valuation.score,
                technical_score: technical.score, total_score: total.total_score,
                signal: total.signal, current_price: currentPrice, target_price: targetPrice, stop_loss: stopLoss, position_pct: positionPct,
                quality_detail: JSON.stringify({ ...quality.breakdown, industry: quality.industry, isNewEconomy: quality.isNewEconomy, isOldman: quality.isOldman, isDistressed: quality.isDistressed }),
                quality_latest: null,
                valuation_detail: JSON.stringify(valuation),
                technical_detail: JSON.stringify({ signals: technical.signals, rsi14: technical.rsi14 }),
                reason: JSON.stringify(total.reason),
                crowding_score: null, crowding_level: null,
              });
              scoreCount++;
            }
          } catch(e) { console.error(`[score-codes] ${code} error:`, e.message); }
          processed++;
        }
        if (results.length > 0) {
          const cols = ['code','name','trade_date','strategy','quality_score','valuation_score','technical_score','total_score','signal','current_price','target_price','stop_loss','position_pct','quality_detail','quality_latest','valuation_detail','technical_detail','reason','fund_score','sentiment_score','crowding_score','crowding_level'];
          // 用 ? 占位符让db.js自动转换为$N（与score-batch保持一致）
          const placeholders = results.map(() => '(' + cols.map(() => '?').join(',') + ')').join(',');
          const flatVals = [];
          results.forEach(r => cols.forEach(c => flatVals.push(r[c] ?? null)));
          const updateSet = cols.filter(c => c !== 'code' && c !== 'trade_date' && c !== 'strategy').map(c => `${c} = EXCLUDED.${c}`).join(', ');
          await dbRun(`INSERT INTO stock_score (${cols.join(',')}) VALUES ${placeholders}
            ON CONFLICT (code, trade_date, strategy) DO UPDATE SET ${updateSet}`, flatVals);
        }
        result = { step: 'score-codes', processed, scoreCount, remaining: codeList.length - processed, timeElapsed: Date.now() - startTime };
      }
    } else if (step === 'score-list') {
      // 返回当前stock_pool中的所有code（让客户端控制分批）
      const rows = await dbAll('SELECT code FROM stock_pool WHERE in_pool = 1 ORDER BY code');
      result = { step: 'score-list', total: rows.length, codes: rows.map(r => r.code) };

    } else if (step === 'score-batch') {
      // === 分批评分（解决50秒超时问题）===
      if (stepSyncState.score.codes.length === 0 || stepSyncState.score.done) {
        const allCodeRows = await dbAll('SELECT code, name FROM stock_pool WHERE in_pool = 1');
        stepSyncState.score = { offset: 0, total: allCodeRows.length, codes: allCodeRows, done: false };
      }
      const state = stepSyncState.score;
      const today = dayjs().format('YYYYMMDD');
      let processed = 0, scoreCount = 0;
      const results = [];

      while (state.offset < state.total && processed < batchSize && getTimeLeft(startTime) > 5000) {
        const { code, name } = state.codes[state.offset];
        try {
          const quality = await calcQualityScore(code);
          if (quality) {
            const valuation = await calcValuationScore(code);
            const technical = await calcTechnicalScore(code);
            const total = calcTotalScore(code, quality, valuation, technical, null, userSettings);

            const latestKline = await dbGet('SELECT close FROM daily_kline WHERE code = ? ORDER BY trade_date DESC LIMIT 1', [code]);
            const currentPrice = latestKline?.close;
            let targetPrice = null, stopLoss = null;
            if (currentPrice) {
              const industry = classifyIndustry(code, name);
              if (total.signal === 'buy') {
                const upside = industry.isNewEconomy ? 0.4 : industry.isOldman ? 0.2 : 0.3;
                targetPrice = +(currentPrice * (1 + upside)).toFixed(2);
                stopLoss = +(currentPrice * (industry.isOldman ? 0.92 : 0.85)).toFixed(2);
              } else {
                stopLoss = +(currentPrice * (industry.isOldman ? 0.92 : 0.85)).toFixed(2);
              }
            }
            let positionPct = 5;
            if (total.signal === 'buy') positionPct = total.total_score >= 75 ? 15 : 10;
            else if (total.signal === 'watch' || total.signal === 'sell') positionPct = 0;

            results.push({
              code, name, trade_date: today, strategy: 'value',
              quality_score: quality.score, valuation_score: valuation.score,
              technical_score: technical.score, total_score: total.total_score,
              signal: total.signal, current_price: currentPrice,
              target_price: targetPrice, stop_loss: stopLoss, position_pct: positionPct,
              quality_detail: JSON.stringify({ ...quality.breakdown, industry: quality.industry, isNewEconomy: quality.isNewEconomy, isOldman: quality.isOldman, isDistressed: quality.isDistressed }),
              quality_latest: null,
              valuation_detail: JSON.stringify(valuation),
              technical_detail: JSON.stringify({ signals: technical.signals, rsi14: technical.rsi14 }),
              reason: JSON.stringify(total.reason),
              crowding_score: null, crowding_level: null,
            });
            scoreCount++;
          }
        } catch(e) { console.error(`  [score-batch] ${code} error:`, e.message); }
        state.offset++;
        processed++;
      }

      // 批量写入本批结果
      if (results.length > 0) {
        const cols = ['code','name','trade_date','strategy','quality_score','valuation_score','technical_score','total_score','signal','current_price','target_price','stop_loss','position_pct','quality_detail','quality_latest','valuation_detail','technical_detail','reason','fund_score','sentiment_score','crowding_score','crowding_level'];
        const valuesStr = results.map(r =>
          `('${(r.code||'').replace(/'/g,"''")}','${(r.name||'').replace(/'/g,"''")}','${r.trade_date}','${r.strategy}',${r.quality_score ?? 'NULL'},${r.valuation_score ?? 'NULL'},${r.technical_score ?? 'NULL'},${r.total_score ?? 'NULL'},'${r.signal || ''}',${r.current_price ?? 'NULL'},${r.target_price ?? 'NULL'},${r.stop_loss ?? 'NULL'},${r.position_pct ?? 'NULL'},'${(r.quality_detail||'').replace(/'/g,"''")}',NULL,'${(r.valuation_detail||'').replace(/'/g,"''")}','${(r.technical_detail||'').replace(/'/g,"''")}','${(r.reason||'').replace(/'/g,"''")}',0,0,${r.crowding_score ?? 'NULL'},${r.crowding_level ? `'${r.crowding_level}'` : 'NULL'})`
        ).join(',');
        await dbRun(`INSERT INTO stock_score (${cols.join(',')}) VALUES ${valuesStr} ON CONFLICT (code,trade_date,strategy) DO UPDATE SET quality_score=EXCLUDED.quality_score,valuation_score=EXCLUDED.valuation_score,technical_score=EXCLUDED.technical_score,total_score=EXCLUDED.total_score,signal=EXCLUDED.signal,current_price=EXCLUDED.current_price,target_price=EXCLUDED.target_price,stop_loss=EXCLUDED.stop_loss,position_pct=EXCLUDED.position_pct,quality_detail=EXCLUDED.quality_detail,quality_latest=EXCLUDED.quality_latest,valuation_detail=EXCLUDED.valuation_detail,technical_detail=EXCLUDED.technical_detail,reason=EXCLUDED.reason`);
      }

      state.done = state.offset >= state.total;
      result = {
        step: 'score-batch', processed, scoreCount,
        progress: `${state.offset}/${state.total}`,
        progressPct: Math.round(state.offset / state.total * 100),
        done: state.done,
        timeElapsed: Date.now() - startTime,
      };
      if (state.done) {
        stepSyncState.score = { offset: 0, total: 0, codes: [], done: false };
      }

    } else if (step === 'finance') {
      // === 财务数据分批拉取 ===
      if (stepSyncState.finance.codes.length === 0 || stepSyncState.finance.done) {
        const allCodeRows = await dbAll('SELECT code FROM stock_pool WHERE in_pool=1');
        stepSyncState.finance = { offset: 0, total: allCodeRows.length, codes: allCodeRows.map(r => r.code), done: false };
      }
      const state = stepSyncState.finance;
      let processed = 0, finCount = 0, errors = 0;
      while (state.offset < state.total && processed < batchSize * 2 && getTimeLeft(startTime) > 5000) {
        const code = state.codes[state.offset];
        try {
          const hasFin = (await dbGet('SELECT COUNT(*) as c FROM financial_indicator WHERE code = ?', [code]))?.c || 0;
          if (hasFin === 0) {
            const ok = await syncFinancialData(code);
            if (ok) finCount++;
            else { errors++; console.log(`[finance] ${code} returned false`); }
          }
        } catch(e) { errors++; }
        state.offset++;
        processed++;
        await new Promise(r => setTimeout(r, 150));
      }
      state.done = state.offset >= state.total;
      result = {
        step: 'finance', processed, finCount, errors,
        progress: `${state.offset}/${state.total}`,
        progressPct: Math.round(state.offset / state.total * 100),
        done: state.done,
        timeElapsed: Date.now() - startTime,
      };
      if (state.done) {
        stepSyncState.finance = { offset: 0, total: 0, codes: [], done: false };
      }

    } else if (step === 'finance-upload' || step === 'valuation-upload') {
      // === 从POST body直接写入财务/估值数据（绕过Render无法访问东方财富API的问题）===
      const records = req.body?.records ?? [];
      if (!Array.isArray(records)) return res.status(400).json({ error: 'records 必须为数组', index: 0, field: 'records' });
      if (!records.length) return res.json({ step, error: 'no records', written: 0 });

      const finance = step === 'finance-upload';
      const table = finance ? 'financial_indicator' : 'valuation';
      const dateField = finance ? 'report_date' : 'trade_date';
      const numeric = finance
        ? ['roe', 'roa', 'gross_margin', 'net_margin', 'revenue', 'revenue_yoy', 'net_profit',
          'net_profit_yoy', 'debt_ratio', 'current_ratio', 'ocf', 'eps', 'bps', 'ocf_per_share', 'roic']
        : ['pe', 'pe_ttm', 'pb', 'ps', 'dv_ratio', 'total_mv', 'circ_mv'];
      const columns = ['code', dateField, ...numeric];
      if (finance) columns.push('report_type');
      const args = [];
      for (const [index, r] of records.entries()) {
        let field;
        if (!validStockCode(r?.code)) field = 'code';
        else if (!validUploadDate(r[dateField])) field = dateField;
        else field = numeric.find(c => r[c] != null && !Number.isFinite(r[c]));
        if (field) return res.status(400).json({ error: '记录字段非法', index, field });
        // 日期统一存 8 位：表里既有数据是 YYYYMMDD，带横杠入库会让 MAX(trade_date) 与 join 失配
        args.push(r.code, r[dateField].replace(/-/g, ''), ...numeric.map(c => r[c] ?? null));
        if (finance) args.push(r.report_type ?? '');
      }
      const updateSet = columns.slice(2).map(c => `${c}=EXCLUDED.${c}`).join(',');
      await dbRun(`INSERT INTO ${table} (${columns.join(',')}) VALUES ${valuePlaceholders(records, columns)}
        ON CONFLICT (code,${dateField}) DO UPDATE SET ${updateSet}`, args);
      if (!finance) {
        // 同时更新stock_score的pe字段（最新的）
        for (const r of records) {
          if (r.pe != null) {
            try { await dbRun(`UPDATE stock_score SET pe = ? WHERE code = ? AND strategy = 'value' AND trade_date = (SELECT MAX(trade_date) FROM stock_score WHERE code = ? AND strategy='value')`, [r.pe, r.code, r.code]); } catch(e) {}
          }
        }
      }
      result = { step, written: records.length, timeElapsed: Date.now() - startTime };

    } else if (step === 'pool') {
      // === 股票池刷新（分批拉行情）===
      const r = await stockPool.updateStockPoolBatch(200, startTime);
      result = { step: 'pool', done: r.done, ...r, timeElapsed: Date.now() - startTime };

    } else if (step === 'status') {
      // 查询当前同步状态
      const poolCount = (await dbGet('SELECT COUNT(*) as c FROM stock_pool WHERE in_pool=1'))?.c || 0;
      const stockCount = (await dbGet('SELECT COUNT(*) as c FROM stock_info'))?.c || 0;
      const klineCount = (await dbGet('SELECT COUNT(*) as c FROM daily_kline'))?.c || 0;
      const indCount = (await dbGet('SELECT COUNT(*) as c FROM technical_indicators'))?.c || 0;
      const scoreCount = (await dbGet('SELECT COUNT(DISTINCT code) as c FROM stock_score'))?.c || 0;
      const crowdCount = (await dbGet('SELECT COUNT(DISTINCT code) as c FROM crowding_score'))?.c || 0;
      const financeCount = (await dbGet('SELECT COUNT(DISTINCT code) as c FROM financial_indicator'))?.c || 0;
      result = {
        step: 'status',
        pool: poolCount, stocks: stockCount, klines: klineCount,
        indicators: indCount, scores: scoreCount, crowding: crowdCount,
        finance: financeCount,
        klineSync: stepSyncState.kline.done ? 'idle' : `${stepSyncState.kline.offset}/${stepSyncState.kline.total}`,
        indicatorSync: stepSyncState.indicators.done ? 'idle' : `${stepSyncState.indicators.offset}/${stepSyncState.indicators.total}`,
        financeSync: stepSyncState.finance.done ? 'idle' : `${stepSyncState.finance.offset}/${stepSyncState.finance.total}`,
      };

    } else if (step === 'full-pipeline') {
      // === 一键全流程（前端轮询调用，每次返回下一步）===
      // 检查各模块状态，自动执行下一步
      const status = await getSyncStatus();
      let nextStep = null;
      let stepResult = null;

      if (status.pool < 100) {
        // 先确保股票池有数据
        const r = await stockPool.updateStockPoolBatch(200, startTime);
        nextStep = r.done ? 'kline' : 'pool';
        stepResult = { subStep: 'pool', ...r };
      } else if (status.indicators === 0 && status.klines > 0) {
        // 有K线但没指标→先算指标
        nextStep = 'indicators';
        // 执行一批指标计算
        const r = await runStepIndicators(startTime, batchSize * 3);
        stepResult = r;
      } else if (status.klineLatest !== dayjs().format('YYYYMMDD')) {
        // K线最新日期落后于今天：按新鲜度补增量，不能再用累计行数判断。
        nextStep = 'kline';
        // full-pipeline 是定时增量任务：固定走 60 天窗口，避免工作流传 full:true
        // 时拉 730 天导致单次 HTTP 超时。730 天历史补数仍通过 step:kline 手动执行。
        const r = await runStepKline(startTime, batchSize, false);
        stepResult = r;
      } else if (status.indicatorLatest !== status.klineLatest) {
        // 指标落后于K线：补算指标，不能只看累计指标总量。
        nextStep = 'indicators';
        const r = await runStepIndicators(startTime, batchSize * 3);
        stepResult = r;
      } else if (status.finance < status.pool * 0.5) {
        // 财务数据不够→拉财务
        nextStep = 'finance';
        const r = await runStepFinance(startTime, batchSize * 2);
        stepResult = r;
      } else if (status.scores < status.pool && !legacyScoringDisabled) {
        // 评分不够→评分（旧引擎，可通过 DISABLE_LEGACY_SCORING=true 关闭）
        nextStep = 'score';
        await scoreAllStocks(false, userSettings);
        stepResult = { subStep: 'score', done: true };
      } else if (status.scores < status.pool) {
        // 线上评分已关闭（新打分由本地 Phase1.5 引擎经 /api/scores/upload 上传）
        nextStep = null;
        stepResult = { subStep: 'score-disabled', done: true, note: '线上评分已关闭，等待本地上传' };
      } else {
        // 全部完成
        nextStep = null;
        stepResult = { subStep: 'all-done', done: true };
      }

      result = { step: 'full-pipeline', nextStep, ...stepResult, status, timeElapsed: Date.now() - startTime };

    } else {
      return res.status(400).json({ error: `未知的step: ${step}` });
    }

    res.json(result);
  } catch(e) {
    console.error('[step-sync] 错误:', e);
    res.status(500).json({ error: e.message, step: req.body?.step || req.query?.step });
  }
});

// 清理退市/无效股票：从所有相关表删除指定code
app.post('/api/cleanup/remove-stocks', confirmAdmin, async (req, res) => {
  try {
    const codes = (req.body?.codes || []).map(c => String(c).replace(/^(sh|sz|bj)/, '')).filter(c => /^\d{6}$/.test(c));
    if (codes.length === 0) return res.status(400).json({ error: 'codes 必须是非空6位数字数组', given: req.body?.codes });
    const tables = ['stock_info', 'stock_score', 'stock_universe', 'valuation', 'crowding_score', 'financial_indicator', 'daily_kline', 'technical_indicators'];
    const summary = {};
    for (const t of tables) {
      try {
        const ph = codes.map((_, i) => `$${i + 1}`).join(',');
        const r = await dbRun(`DELETE FROM ${t} WHERE code IN (${ph})`, codes);
        summary[t] = r?.rowCount ?? r?.changes ?? 'ok';
      } catch (e) { summary[t] = 'ERR:' + e.message.substring(0, 80); }
    }
    res.json({ removed: codes, summary, time: new Date().toISOString() });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// 辅助函数：获取同步状态摘要
async function getSyncStatus() {
  const poolCount = parseInt((await dbGet('SELECT COUNT(*) as c FROM stock_pool WHERE in_pool=1'))?.c || 0, 10);
  const stockCount = parseInt((await dbGet('SELECT COUNT(*) as c FROM stock_info'))?.c || 0, 10);
  const klineCount = parseInt((await dbGet('SELECT COUNT(*) as c FROM daily_kline'))?.c || 0, 10);
  const indCount = parseInt((await dbGet('SELECT COUNT(*) as c FROM technical_indicators'))?.c || 0, 10);
  const scoreCount = parseInt((await dbGet('SELECT COUNT(DISTINCT code) as c FROM stock_score'))?.c || 0, 10);
  let crowdCount = 0;
  try { crowdCount = parseInt((await dbGet('SELECT COUNT(DISTINCT code) as c FROM crowding_score'))?.c || 0, 10); } catch(e) { /* 表可能已删除 */ }
  const financeCount = parseInt((await dbGet('SELECT COUNT(DISTINCT code) as c FROM financial_indicator'))?.c || 0, 10);
  const klineLatest = (await dbGet('SELECT MAX(trade_date) as d FROM daily_kline'))?.d || null;
  const indicatorLatest = (await dbGet('SELECT MAX(trade_date) as d FROM technical_indicators'))?.d || null;
  return {
    pool: poolCount, stocks: stockCount, klines: klineCount, indicators: indCount,
    scores: scoreCount, crowding: crowdCount, finance: financeCount,
    klineLatest, indicatorLatest,
  };
}

// 辅助函数：执行一批K线同步
async function runStepKline(startTime, batchSize, full) {
  if (!KLINE_SYNC_LEGACY) return { done: true, processed: 0, klineCount: 0, skipped: true };
  if (stepSyncState.kline.codes.length === 0 || stepSyncState.kline.done) {
    let codes = await stockPool.getPoolCodes();
    if (codes.length === 0) {
      const infoRows = await dbAll('SELECT code FROM stock_info');
      codes = infoRows.map(r => r.code).filter(c => /^\d{6}$/.test(c));
    }
    if (codes.length === 0) return { done: true, processed: 0, klineCount: 0 };
    stepSyncState.kline = { offset: 0, total: codes.length, codes, done: false };
  }

  const state = stepSyncState.kline;
  const klineHistoryDays = full ? 730 : 60;
  const klineStart = dayjs().subtract(klineHistoryDays, 'day').format('YYYYMMDD');
  const klineEnd = dayjs().format('YYYYMMDD');
  let processed = 0, klineCount = 0, errors = 0;

  // 行情
  const batchCodes = state.codes.slice(state.offset, state.offset + batchSize * 5);
  if (batchCodes.length > 0) {
    try {
      const quotes = await tq.getQuickStockList(batchCodes);
      const nowStr = dayjs().format('YYYY-MM-DD HH:mm:ss');
      const today = dayjs().format('YYYYMMDD');
      const infoData = quotes.filter(q => q.code && q.name).map(q => ({
        code: String(q.code).replace(/^(sh|sz|bj)/, ''),
        name: q.name, market: q.market || (q.code.startsWith('6') ? 'SH' : 'SZ'),
        is_st: q.is_st || (q.name && q.name.includes('ST') ? 1 : 0),
        total_mv: q.total_mv, circ_mv: q.circ_mv
      }));
      await dbBatch(infoData.map(r => ({ sql: `INSERT OR REPLACE INTO stock_info (code,name,market,is_st,total_mv,circ_mv,updated_at) VALUES (?,?,?,?,?,?,?)`, args: [r.code, r.name, r.market, r.is_st, r.total_mv, r.circ_mv, nowStr] })));
      const valData = quotes.filter(q => q.code && q.pe != null).map(q => ({
        code: String(q.code).replace(/^(sh|sz|bj)/, ''), today, pe: q.pe
      }));
      if (valData.length > 0) await dbBatch(valData.map(r => ({ sql: `INSERT OR REPLACE INTO valuation (code,trade_date,pe) VALUES (?,?,?)`, args: [r.code, r.today, r.pe] })));
    } catch(e) { console.log('[runStepKline] 行情拉取失败:', e.message); }
  }

  while (state.offset < state.total && processed < batchSize && getTimeLeft(startTime) > 5000) {
    // 并发拉取3只股票的K线，减少网络等待
    const concurrency = Math.min(3, batchSize - processed, state.total - state.offset);
    const batchCodes = [];
    for (let c = 0; c < concurrency; c++) {
      batchCodes.push(state.codes[state.offset + c]);
    }
    
    // 优先用东方财富K线（含换手率）
          const emPromises = batchCodes.map(code =>
            emKline.getDailyKline(code, klineStart, klineEnd).catch(e => {
              errors++;
              console.error(`[step:kline] 东财失败 ${code}:`, e.message);
              return [];
            })
          );
    const emResults = await Promise.all(emPromises);
    
    // 对东方财富失败的，回退到腾讯+计算换手率
    const allKlines = [];
    for (let i = 0; i < emResults.length; i++) {
      if (emResults[i] && emResults[i].length > 0) {
        allKlines.push(...emResults[i]);
      } else {
        // 回退到腾讯
        const code = batchCodes[i];
        try {
          const info = await dbGet('SELECT circ_mv FROM stock_info WHERE code = ?', [code]);
          const tqKlines = await tq.getDailyKline(code, 
            dayjs(klineStart).format('YYYY-MM-DD'), 
            dayjs(klineEnd).format('YYYY-MM-DD')
          );
          if (tqKlines && tqKlines.length > 0) {
            for (const k of tqKlines) {
              let turnover = null;
              if (info && info.circ_mv && info.circ_mv > 0 && k.close > 0 && k.volume > 0) {
                turnover = Math.round((k.volume * 100 * k.close / (info.circ_mv * 1e8) * 100) * 100) / 100;
              }
              allKlines.push({ ...k, turnover });
            }
          }
        } catch(e) { errors++; }
      }
      state.offset++;
      processed++;
    }
    
    if (allKlines.length > 0) {
      for (let j = 0; j < allKlines.length; j += 500) {
        await dbBatch(allKlines.slice(j, j + 500).map(k => ({ sql: `INSERT OR REPLACE INTO daily_kline (code,trade_date,open,close,high,low,volume,amount,amplitude,pct_chg,chg,turnover) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, args: [k.code, k.trade_date, k.open, k.close, k.high, k.low, k.volume, k.amount, k.amplitude, k.pct_chg, k.chg, k.turnover] })));
      }
      klineCount += allKlines.length;
    }
    await tq.sleep(50);
  }

  state.done = state.offset >= state.total;
  const r = { subStep: 'kline', processed, klineCount, errors, progress: `${state.offset}/${state.total}`, progressPct: Math.round(state.offset / state.total * 100), done: state.done };
  if (state.done) stepSyncState.kline = { offset: 0, total: 0, codes: [], done: false };
  return r;
}

// 辅助函数：执行一批指标计算
async function runStepIndicators(startTime, batchSize) {
  if (stepSyncState.indicators.codes.length === 0 || stepSyncState.indicators.done) {
    const allCodeRows = await dbAll('SELECT DISTINCT code FROM daily_kline');
    stepSyncState.indicators = { offset: 0, total: allCodeRows.length, codes: allCodeRows.map(r => r.code), done: false };
  }
  const state = stepSyncState.indicators;
  let processed = 0, indCount = 0;
  while (state.offset < state.total && processed < batchSize && getTimeLeft(startTime) > 5000) {
    const code = state.codes[state.offset];
    try {
      const ks = await dbAll(`SELECT trade_date,close,high,low,volume FROM daily_kline WHERE code = ? ORDER BY trade_date ASC`, [code]);
      if (ks.length >= 25) {
        const inds = calcAllIndicators(ks);
        const recentInds = inds.slice(-250).filter(r => r.ma5 !== null);
        for (let j = 0; j < recentInds.length; j += 200) {
          await dbBatch(recentInds.slice(j, j + 200).map(r => ({ sql: `INSERT OR REPLACE INTO technical_indicators (code,trade_date,ma5,ma10,ma20,ma60,ma120,ma250,vol_ma5,vol_ma20,macd_dif,macd_dea,macd_bar,rsi6,rsi14,kdj_k,kdj_d,kdj_j,boll_upper,boll_mid,boll_lower) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, args: [code, r.trade_date, r.ma5, r.ma10, r.ma20, r.ma60, r.ma120, r.ma250, r.vol_ma5, r.vol_ma20, r.macd_dif, r.macd_dea, r.macd_bar, r.rsi6, r.rsi14, r.kdj_k, r.kdj_d, r.kdj_j, r.boll_upper, r.boll_mid, r.boll_lower] })));
        }
        indCount++;
      }
    } catch(e) {}
    state.offset++;
    processed++;
  }
  state.done = state.offset >= state.total;
  const r = { subStep: 'indicators', processed, indCount, progress: `${state.offset}/${state.total}`, progressPct: Math.round(state.offset / state.total * 100), done: state.done };
  if (state.done) stepSyncState.indicators = { offset: 0, total: 0, codes: [], done: false };
  return r;
}

// 辅助函数：执行一批财务数据拉取
async function runStepFinance(startTime, batchSize) {
  if (stepSyncState.finance.codes.length === 0 || stepSyncState.finance.done) {
    const allCodeRows = await dbAll('SELECT code FROM stock_pool WHERE in_pool=1');
    if (allCodeRows.length === 0) return { done: true, processed: 0, finCount: 0 };
    stepSyncState.finance = { offset: 0, total: allCodeRows.length, codes: allCodeRows.map(r => r.code), done: false };
  }
  const state = stepSyncState.finance;
  let processed = 0, finCount = 0, errors = 0;
  while (state.offset < state.total && processed < batchSize && getTimeLeft(startTime) > 5000) {
    const code = state.codes[state.offset];
    try {
      const hasFin = (await dbGet('SELECT COUNT(*) as c FROM financial_indicator WHERE code = ?', [code]))?.c || 0;
      if (hasFin === 0) {
        const ok = await syncFinancialData(code);
        if (ok) finCount++;
      }
    } catch(e) { errors++; }
    state.offset++;
    processed++;
    await new Promise(r => setTimeout(r, 150));
  }
  state.done = state.offset >= state.total;
  const r = { subStep: 'finance', processed, finCount, errors, progress: `${state.offset}/${state.total}`, progressPct: Math.round(state.offset / state.total * 100), done: state.done };
  if (state.done) stepSyncState.finance = { offset: 0, total: 0, codes: [], done: false };
  return r;
}

// ========== 加密货币 API ==========
const binance = require('./src/data/binance');

// 行情快照（本机中继）
// Render 的出口 IP 被币安 WAF 拦：data-api.binance.vision 一律 HTTP 418、api.binance.com 连不通，
// 线上直连 10 个币全空。本机能直连，本机中继每小时把原始行情（ticker + 日线/4H K 线）
// 推到 crypto-feed 分支 crypto/market.json（单提交快照，推送不触发部署），这里读进来喂给 binance.js。
// 打分/新鲜度校验仍是同一套实现；Render 出口直连必 418，所以默认不回直连，
// 只有显式 CRYPTO_ALLOW_DIRECT=1（本地开发/调试）才允许直连兜底。
const CRYPTO_FEED_URL = process.env.CRYPTO_FEED_URL
  || 'https://raw.githubusercontent.com/monsoon-zx/cangwei-man-shang/crypto-feed/crypto/market.json';
const CRYPTO_FEED_CACHE_MS = 10 * 60 * 1000;
const CRYPTO_FEED_MAX_AGE_MIN = 90;
let cryptoFeedCache = { at: 0, feed: null, error: null };

async function loadCryptoFeed() {
  const now = Date.now();
  if (now - cryptoFeedCache.at < CRYPTO_FEED_CACHE_MS) return cryptoFeedCache;
  try {
    const response = await fetch(CRYPTO_FEED_URL, {
      signal: AbortSignal.timeout(12000),
      headers: { 'Cache-Control': 'no-cache', 'User-Agent': 'cangwei-man-shang' },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const feed = await response.json();
    if (!feed || typeof feed !== 'object' || !feed.tickers || !feed.klines) throw new Error('快照格式不符');
    const feedMs = Number(feed.generated_at_ms ?? (feed.generated_at ? Date.parse(feed.generated_at) : NaN));
    if (!Number.isFinite(feedMs)) throw new Error('快照缺少有效的 generated_at_ms');
    cryptoFeedCache = { at: now, feed, error: null };
  } catch (e) {
    // 保留上一次成功的快照，错误留着在彻底无数据时报出来
    cryptoFeedCache = { at: now, feed: cryptoFeedCache.feed, error: e.message };
  }
  return cryptoFeedCache;
}

function cryptoFeedAgeSec(feed) {
  const ms = Number(feed?.generated_at_ms || (feed?.generated_at ? Date.parse(feed.generated_at) : NaN));
  if (!Number.isFinite(ms)) return null;
  return Math.max(0, Math.round((Date.now() - ms) / 1000));
}

async function streamCryptoMarket(res) {
  const results = [];
  for (let i = 0; i < binance.HOT_PAIRS.length; i++) {
    try {
      const r = await binance.analyzeSymbol(binance.HOT_PAIRS[i]);
      if (r) { results.push(r); res.write(`data: ${JSON.stringify({type:'data', item:r, done:i+1, total: binance.HOT_PAIRS.length})}\n\n`); }
    } catch(e) {}
    await new Promise(r=>setTimeout(r,80));
  }
  return results;
}

app.get('/api/crypto/market', async (req, res) => {
  try {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();
    res.write(`data: ${JSON.stringify({type:'start', total: binance.HOT_PAIRS.length})}\n\n`);

    const { feed, error: feedError } = await loadCryptoFeed();
    let results = [];
    if (feed) {
      binance.setMarketFeed(feed);
      const age = cryptoFeedAgeSec(feed);
      res.write(`data: ${JSON.stringify({
        type: 'feed',
        generated_at: feed.generated_at || null,
        age_sec: age,
        pairs: Object.keys(feed.tickers || {}).length,
        total: binance.HOT_PAIRS.length,
        stale: age != null && age > CRYPTO_FEED_MAX_AGE_MIN * 60,
        errors: feed.errors || {},
      })}\n\n`);
      results = await streamCryptoMarket(res);
    }
    if (results.length === 0 && binance.directAllowed()) {
      // 快照没发布/读不到，或快照里一个可用币都没有 → 直连兜底。
      // 仅 CRYPTO_ALLOW_DIRECT=1 时走：Render 出口直连必 418，回落只会逐币白等超时。
      binance.setMarketFeed(null);
      results = await streamCryptoMarket(res);
    }

    const PRIORITY = ['BTC', 'ETH', 'SOL'];
    // 数据停更的一律沉底（它们的分数来自过期行情，不该参与任何排序）
    results.sort((a,b) => {
      if (!!a.data_ok !== !!b.data_ok) return a.data_ok ? -1 : 1;
      const aIdx = PRIORITY.indexOf(a.symbol); const bIdx = PRIORITY.indexOf(b.symbol);
      if (aIdx !== -1 && bIdx !== -1) return aIdx - bIdx;
      if (aIdx !== -1) return -1; if (bIdx !== -1) return 1;
      return Math.abs(50-b.score) - Math.abs(50-a.score);
    });
    // 一个都没成 → 上游把异常吞成了 null，这里必须报出原因，否则前端只能显示「暂无数据」
    if (results.length === 0) {
      const err = binance.getLastError();
      const detail = [
        err ? `${err.symbol} ${err.action}: ${err.message}` : null,
        feedError ? `行情快照拉取失败：${feedError}` : (feed ? '行情快照里没有可用币种' : '行情快照未发布'),
        binance.directAllowed() ? null : '生产已关闭直连兜底（CRYPTO_ALLOW_DIRECT≠1）',
      ].filter(Boolean).join('；');
      res.write(`data: ${JSON.stringify({
        type: 'error',
        message: '行情源不可用',
        source: CRYPTO_FEED_URL,
        detail,
      })}\n\n`);
    }
    res.write(`data: ${JSON.stringify({type:'done', data:results})}\n\n`);
    res.end();
  } catch(e) { res.status(500).json({error: e.message}); }
});

app.get('/api/crypto/ticker/:symbol', async (req, res) => {
  try {
    const { feed } = await loadCryptoFeed();
    binance.setMarketFeed(feed);
    const t = await binance.getTicker(req.params.symbol.toUpperCase()+'USDT');
    const klines = await binance.getKlines(req.params.symbol.toUpperCase()+'USDT','1d',100);
    // 指标只用已收盘 K 线，与 /api/crypto/market 同口径：截止时刻取快照生成时间
    const closed = binance.closedOnly(klines, binance.feedTimeMs() ?? Date.now());
    const ind = binance.calcIndicators(closed);
    res.json({ticker: t, indicators: ind, klines: closed.slice(-60)});
  } catch(e) { res.status(500).json({error: e.message}); }
});

// 数据库统计
app.get('/api/db/stats', async (req, res) => {
  try {
    const stocks = (await dbGet('SELECT COUNT(*) as c FROM stock_info')).c;
    const klines = (await dbGet('SELECT COUNT(*) as c FROM daily_kline')).c;
    const indicators = (await dbGet('SELECT COUNT(*) as c FROM technical_indicators')).c;
    const finance = (await dbGet('SELECT COUNT(*) as c FROM financial_indicator')).c;
    const latest = (await dbGet('SELECT MAX(trade_date) as d FROM daily_kline')).d;
    res.json({ stocks, klines, indicators, finance, latest_date: latest });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// 策略配置页只读总览（A股库与上传新鲜度 + 加密简报/行情快照状态），全部容错降级不 500。
let overviewBriefCache = { at: 0, brief: null };
async function loadOverviewBrief() {
  if (overviewBriefCache.brief && Date.now() - overviewBriefCache.at < 60000) return overviewBriefCache.brief;
  try {
    const brief = await loadCryptoBrief();
    overviewBriefCache = { at: Date.now(), brief };
    return brief;
  } catch {
    return overviewBriefCache.brief;
  }
}

app.get('/api/admin/strategy-overview', async (req, res) => {
  const num = v => Number(v || 0);
  const count = sql => dbGet(sql).then(r => num(r?.c));
  const ashare = { stocks: 0, pool: 0, klines: 0, indicators: 0, finance: 0, klineDate: null, scoreDate: null, scoreCount: 0 };
  const crypto = { feed: { available: false, generatedAt: null, ageSec: null, stale: true, pairs: 0, error: null }, brief: { available: false } };
  try {
    const [stocks, pool, klines, indicators, finance, krow, srow] = await Promise.all([
      count('SELECT COUNT(*) as c FROM stock_info'),
      count('SELECT COUNT(*) as c FROM stock_pool WHERE in_pool=1'),
      count('SELECT COUNT(*) as c FROM daily_kline'),
      count('SELECT COUNT(*) as c FROM technical_indicators'),
      count('SELECT COUNT(*) as c FROM financial_indicator'),
      dbGet('SELECT MAX(trade_date) as d FROM daily_kline'),
      dbGet('SELECT MAX(trade_date) as d FROM stock_score'),
    ]);
    const scoreDate = srow?.d || null;
    const scoreCount = scoreDate
      ? num((await dbGet('SELECT COUNT(DISTINCT code) as c FROM stock_score WHERE trade_date = ?', [scoreDate]))?.c)
      : 0;
    Object.assign(ashare, { stocks, pool, klines, indicators, finance, klineDate: krow?.d || null, scoreDate, scoreCount });
  } catch (e) { ashare.error = e.message; }
  try {
    const { feed, error } = await loadCryptoFeed();
    const ageSec = cryptoFeedAgeSec(feed);
    crypto.feed = {
      available: Boolean(feed),
      generatedAt: feed?.generated_at || null,
      ageSec,
      stale: ageSec == null || ageSec > CRYPTO_FEED_MAX_AGE_MIN * 60,
      pairs: feed ? Object.keys(feed.tickers || {}).length : 0,
      error: error || null,
    };
  } catch (e) { crypto.feed.error = e.message; }
  try {
    const b = await loadOverviewBrief();
    if (b && typeof b === 'object') {
      const perf = b.performance || {};
      crypto.brief = {
        available: true,
        generatedAt: b.generated_at || null,
        asOfBarUtc: b.as_of_bar_utc || null,
        lagBars: b.data_lag_bars ?? null,
        name: b.strategy?.name || null,
        version: b.strategy?.version || null,
        versionFrom: b.strategy?.version_from || null,
        pairs: Array.isArray(b.strategy?.pairs) ? b.strategy.pairs : [],
        timeframe: b.strategy?.timeframe || '4h',
        navIndex: perf.nav_index ?? null,
        indexBase: perf.index_base ?? 100,
        returnPct: perf.return_pct ?? null,
        drawdownPct: perf.drawdown_pct ?? null,
        closedTrades: perf.closed_trades ?? null,
        winRatePct: perf.win_rate_pct ?? null,
        basisNote: perf.note || null,
        positions: b.exposure?.positions ?? (Array.isArray(b.positions) ? b.positions.length : null),
        notionalLev: b.exposure?.notional_x_equity ?? null,
        brakeActive: b.risk?.dd_brake_active ?? null,
        alerts: Array.isArray(b.alerts) ? b.alerts.slice(0, 5) : [],
        market: Array.isArray(b.market) ? b.market.map(m => ({
          coin: m.coin, close: m.close ?? null, dir: m.dir || null, vol: m.vol || null,
          trend: m.trend || null, gatePass: Boolean(m.gate_pass),
        })) : [],
      };
    }
  } catch (e) { crypto.brief.error = e.message; }
  res.json({ generatedAt: new Date().toISOString(), ashare, crypto });
});

// ========== 监控健康检查（只读，供定时监控报警） ==========
app.get('/api/monitor/health', async (req, res) => {
  try {
    const db = {
      pool: Number((await dbGet('SELECT COUNT(*) as c FROM stock_pool WHERE in_pool=1'))?.c || 0),
      stocks: Number((await dbGet('SELECT COUNT(*) as c FROM stock_info'))?.c || 0),
      klines: Number((await dbGet('SELECT COUNT(*) as c FROM daily_kline'))?.c || 0),
      indicators: Number((await dbGet('SELECT COUNT(*) as c FROM technical_indicators'))?.c || 0),
      scores: Number((await dbGet('SELECT COUNT(DISTINCT code) as c FROM stock_score'))?.c || 0),
      finance: Number((await dbGet('SELECT COUNT(DISTINCT code) as c FROM financial_indicator'))?.c || 0),
    };
    // crowding_score 表在早期环境可能不存在，查不到就当缺失，不让整个 health 接口 500
    let crowdingLatest = null;
    try { crowdingLatest = (await dbGet('SELECT MAX(trade_date) as d FROM crowding_score'))?.d || null; } catch(e) {}
    const dates = {
      kline: (await dbGet('SELECT MAX(trade_date) as d FROM daily_kline'))?.d || null,
      score: (await dbGet('SELECT MAX(trade_date) as d FROM stock_score'))?.d || null,
      crowding: crowdingLatest,
    };
    // 期望最新交易日（按北京时间，Render 服务器为 UTC）：周六日→上周五；工作日15点前→昨天；15点后→今天
    const bj = dayjs().add(8, 'hour');
    const wd = bj.day();
    let expected;
    if (wd === 0) expected = bj.subtract(2, 'day');
    else if (wd === 6) expected = bj.subtract(1, 'day');
    else if (bj.hour() < 15) expected = bj.subtract(1, 'day');
    else expected = bj;
    const expectedDate = expected.format('YYYY-MM-DD');
    const norm = (d) => d ? String(d).replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3') : null;
    const toUTC = (s) => { const p = s.split('-'); return Date.UTC(+p[0], +p[1] - 1, +p[2]); };
    const diffDays = (d) => {
      const n = norm(d);
      if (!n) return null;
      return Math.round((toUTC(expectedDate) - toUTC(n)) / 86400000);
    };
    // 信号分布（按最新评分日期，value 策略）
    let signals = { buy: 0, watch: 0, hold: 0, sell: 0, total: 0 };
    if (dates.score) {
      const rows = await dbAll(`SELECT signal, COUNT(*) as c FROM stock_score WHERE trade_date = ? AND strategy = 'value' GROUP BY signal`, [dates.score]);
      const counts = {};
      for (const r of rows) counts[r.signal] = r.c;
      signals = {
        buy: Number(counts.buy || 0), watch: Number(counts.watch || 0), hold: Number(counts.hold || 0),
        sell: Number(counts.sell || 0),
        total: rows.reduce((a, r) => a + Number(r.c), 0),
      };
    }
    // 同步状态（内存进度，suspend 后可能非 idle）
    // total=0 表示这一轮从未启动（进程重启后 stepSyncState 归零），不能算「正在跑」，
    // 否则每次冷启动后 health 都报 running=true（Issue #4 就是这么来的）
    const stepStatus = (s) => (s.done || s.total === 0) ? 'idle' : `${s.offset}/${s.total}`;
    const sync = {
      kline: stepStatus(stepSyncState.kline),
      indicators: stepStatus(stepSyncState.indicators),
      finance: stepStatus(stepSyncState.finance),
    };
    let version = 'unknown';
    try { version = fs.readFileSync(path.join(__dirname, 'VERSION'), 'utf8').trim(); } catch (e) {}
    res.json({
      service: { version, time: new Date().toISOString() },
      db,
      freshness: {
        kline_latest: norm(dates.kline), score_latest: norm(dates.score), crowding_latest: norm(dates.crowding),
        expected: expectedDate,
        kline_diff_days: diffDays(dates.kline), score_diff_days: diffDays(dates.score), crowding_diff_days: diffDays(dates.crowding),
      },
      signals,
      sync: { running: Object.values(sync).some(v => v !== 'idle'), ...sync },
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// 设置接口（数据库持久化）
const defaultSettings = {
  valWeight: 35, qualWeight: 35, techWeight: 30,
  newEconBonus: 5, oldPenalty: 8,
  buyThreshold: 75, watchThreshold: 65, sellThreshold: 50,
  stopLoss: 15, takeProfit: 40,
  topCount: 10, autoSync: true, syncTime: '15:30',
};

// 读取兼容保留历史键（defaultSettings + total_capital），但评分权重/阈值等 11 项已退役不再允许写入。
const settingKeys = new Set([...Object.keys(defaultSettings), 'total_capital']);
const writableSettingKeys = new Set(['total_capital', 'autoSync', 'syncTime']);

function validSetting(key, value) {
  if (!writableSettingKeys.has(key)) return false;
  if (key === 'autoSync') return typeof value === 'boolean';
  if (key === 'syncTime') return typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
  if (key === 'topCount') return Number.isSafeInteger(value) && value > 0;
  if (key === 'total_capital') return ['string', 'number'].includes(typeof value) && Number.isFinite(+value) && +value > 0;
  return Number.isFinite(value) && value >= 0 && value <= 100;
}

async function loadSettings() {
  try {
    const rows = await dbAll('SELECT key, value FROM app_settings');
    const saved = {};
    for (const r of rows) {
      if (!settingKeys.has(r.key)) continue;
      try { saved[r.key] = JSON.parse(r.value); } catch(e) { saved[r.key] = r.value; }
    }
    return { ...defaultSettings, ...saved };
  } catch(e) { return { ...defaultSettings }; }
}

async function saveSettingsToDB(settings) {
  const now = dayjs().format('YYYY-MM-DD HH:mm:ss');
  await dbBatch(Object.entries(settings).map(([k, v]) => ({ sql: 'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)', args: [k, JSON.stringify(v), now] })));
}

let userSettings = { ...defaultSettings };

app.get('/api/settings', (req, res) => res.json(userSettings));
app.post('/api/settings', async (req, res) => {
  const incoming = req.body;
  if (!incoming || Array.isArray(incoming) || !Object.keys(incoming).length ||
      !Object.entries(incoming).every(([key, value]) => validSetting(key, value))) {
    return res.status(400).json({ error: '未知设置项或已退役的设置项' });
  }
  // 仅持久化本次提交的键（如自选持仓本金 total_capital）。
  // 不再触发 scoreAllStocks 重算：每日评分由本机上传，旧三维重算会污染线上展示分。
  await saveSettingsToDB(incoming);
  userSettings = { ...userSettings, ...incoming };
  res.json({ ok: true, settings: userSettings });
});

// 版本信息
app.get('/api/version', (req, res) => {
  let version = 'unknown';
  try { version = fs.readFileSync(path.join(__dirname, 'VERSION'), 'utf8').trim(); } catch(e) {}
  res.set('Cache-Control', 'no-store');
  res.json({ version, boot_id: BOOT_ID, uptime_sec: Math.round(process.uptime()) });
});

// ========== 数据库健康检查（Render healthCheckPath 专用） ==========
// 原来的 healthCheckPath 是 /api/settings，它只是 res.json(userSettings) 纯内存返回，
// 库挂了平台照样报健康（假绿）。这里真去查一次库：不通返回 503，Render 才能判定 unhealthy。
// 5s 超时兜底：DB 半死（连接建得上、查询不返回）时不把探测请求挂死。
app.get('/api/health/db', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('db ping timeout 5s')), 5000);
  });
  try {
    // 启动期建连接 + 跑建表 DDL 完成前不算健康
    await Promise.race([dbIsReady(), timeout]);
    const row = await Promise.race([dbGet('SELECT 1 AS ok'), timeout]);
    if (!row) throw new Error('db ping 返回空结果');
    if (authPool) await Promise.race([
      ensureAuthSchema().then(() => authPool.query('SELECT 1 FROM app_private.sessions s JOIN app_private.users u ON u.id=s.user_id LIMIT 0')),
      timeout,
    ]);
    res.json({ ok: true });
  } catch {
    res.status(503).json({ ok: false });
  } finally {
    if (timer) clearTimeout(timer);
  }
});

// ========== 期权模块 ==========
const { publicClient: binanceOptions, underlying } = require('./src/options/binanceOptions');
const { priceOption } = require('./src/options/pricing');
const { calcProfitCurve, summarizeStrategy } = require('./src/options/calculator');
const { scanAllSignals } = require('./src/options/strategies');
const { getHistoricalSnapshot, calcHistoricalVolatility, diagnoseBinance } = require('./src/options/marketData');
const { runAllBacktests } = require('./src/options/backtest');
const { recordOptionsSnapshot, listOptionSnapshots } = require('./src/options/snapshotStore');

function loadOptionChain(currency, expiry = null, maxExp = 6) {
  return binanceOptions.getOptionChainSummary(currency, expiry, maxExp);
}

// 期权模拟盘：前向影子账本（本机算 + 推 option-feed 分支，这里只读）。
// 规则 move4_straddle v2 在真实链历史样本筛查未通过：不成交、不画净值曲线，只展示影子记录。
const OPTIONS_PAPER_FEED_URL = process.env.OPTIONS_PAPER_FEED_URL
  || 'https://raw.githubusercontent.com/monsoon-zx/cangwei-man-shang/option-feed/options/paper.json';
const OPTIONS_PAPER_CACHE_MS = 60 * 1000;
const OPTIONS_PAPER_TIMEOUT_MS = 5000;
const OPTIONS_PAPER_COINS = ['BTC', 'ETH'];
const OPTIONS_PAPER_STATUS = ['missing', 'no_signal', 'pending', 'priced', 'unpriced'];
let optionsPaperCache = { at: 0, state: null, fetchedAt: null, reason: null };

const paperFinite = value => typeof value === 'number' && Number.isFinite(value);
const paperFiniteOrNull = value => value === null || paperFinite(value);
const paperTime = value => typeof value === 'string' && !Number.isNaN(Date.parse(value));
const paperCount = value => Number.isInteger(value) && value >= 0;

function optionsPaperTotals(rows) {
  const counts = { slots: 0, missing: 0, noSignal: 0, pending: 0, priced: 0, unpriced: 0, reasons: {} };
  for (const row of rows) {
    counts.slots += 1;
    const field = row.status === 'no_signal' ? 'noSignal' : row.status;
    counts[field] += 1;
    if (row.reason) counts.reasons[row.reason] = (counts.reasons[row.reason] || 0) + 1;
  }
  return counts;
}

// 校验 option-feed 里的 State；返回 null 通过，否则返回失败标签。
function validateOptionsPaperState(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return 'not_object';
  if (state.schemaVersion !== 1) return 'schema';
  if (state.ruleId !== 'move4_straddle' || state.ruleVersion !== 'v2') return 'rule';
  if (typeof state.batchId !== 'string' || !/^\d+$/.test(state.batchId)) return 'batch_id';
  if (!paperTime(state.generatedAt) || !paperTime(state.registeredAt)
    || !paperTime(state.firstMonday) || !paperTime(state.reviewAt)) return 'time';
  if (state.asOf !== null && !paperTime(state.asOf)) return 'as_of';
  if (state.initial !== 10000 || state.cash !== 10000 || state.equity !== 10000
    || state.nav !== 1 || state.pnl !== 0 || state.closed !== 0 || state.winRate !== null) return 'account';
  if (state.position !== null) return 'position';
  if (!Array.isArray(state.trades) || state.trades.length) return 'trades';
  if (!Array.isArray(state.curve) || state.curve.length) return 'curve';
  if (typeof state.notice !== 'string') return 'notice';
  if (!state.health || !OPTIONS_PAPER_COINS.every(coin => {
    const health = state.health[coin];
    return health && paperTime(health.plannedAt)
      && (health.lastAttemptAt === null || paperTime(health.lastAttemptAt))
      && (health.lastSuccessAt === null || paperTime(health.lastSuccessAt))
      && (health.sourceAt === null || paperTime(health.sourceAt))
      && typeof health.stale === 'boolean'
      && (health.reason === null || typeof health.reason === 'string');
  })) return 'health';
  if (!Array.isArray(state.shadow)) return 'shadow';
  const ids = new Set();
  for (const row of state.shadow) {
    if (!row || typeof row !== 'object' || ids.has(row.id)) return 'shadow_row';
    ids.add(row.id);
    if (row.ruleId !== 'move4_straddle' || row.ruleVersion !== 'v2') return 'shadow_rule';
    if (!OPTIONS_PAPER_COINS.includes(row.coin)) return 'shadow_coin';
    if (!paperTime(row.plannedAt) || !paperTime(row.expiry) || !paperTime(row.decidedAt)) return 'shadow_time';
    if (!OPTIONS_PAPER_STATUS.includes(row.status)) return 'shadow_status';
    if (row.reason !== null && typeof row.reason !== 'string') return 'shadow_reason';
    for (const key of ['prior', 'spot', 'strike', 'move', 'threshold', 'cost', 'q', 'entryFee',
      'stressCost', 'settlement', 'intrinsic', 'exerciseFee', 'net', 'stressNet']) {
      if (!paperFiniteOrNull(row[key])) return `shadow_${key}`;
    }
    if (!Array.isArray(row.executionIssues)) return 'shadow_issues';
    for (const legKey of ['call', 'put']) {
      const leg = row[legKey];
      if (leg === null) continue;
      if (!leg || typeof leg !== 'object' || typeof leg.symbol !== 'string' || !paperTime(leg.expiry)) return `leg_${legKey}`;
      for (const key of ['bid', 'ask', 'delta', 'spread', 'fee']) if (!paperFiniteOrNull(leg[key])) return `leg_${key}`;
    }
  }
  if (!state.counts || !state.byCoin) return 'counts';
  const total = optionsPaperTotals(state.shadow);
  for (const key of ['slots', 'missing', 'noSignal', 'pending', 'priced', 'unpriced']) {
    if (!paperCount(state.counts[key]) || state.counts[key] !== total[key]) return 'counts';
    for (const coin of OPTIONS_PAPER_COINS) {
      const coinRows = state.shadow.filter(row => row.coin === coin);
      const coinCounts = optionsPaperTotals(coinRows);
      if (!state.byCoin[coin] || state.byCoin[coin][key] !== coinCounts[key]) return 'by_coin';
    }
  }
  if (state.counts.slots !== state.counts.missing + state.counts.noSignal + state.counts.pending
    + state.counts.priced + state.counts.unpriced) return 'counts_sum';
  if (!state.counts.reasons || typeof state.counts.reasons !== 'object' || Array.isArray(state.counts.reasons)) return 'reasons';
  return null;
}

// 按 UTC 最近已过的 08:10 检查两币应采日；旧批/缺采标过期。
function optionsPaperOverdue(state, now = Date.now()) {
  const cur = new Date(now);
  const dueAt = Date.UTC(cur.getUTCFullYear(), cur.getUTCMonth(), cur.getUTCDate(), 8, 10, 0);
  const plannedAt = dueAt - (now < dueAt ? 24 * 3600000 : 0) - 10 * 60000;
  let overdue = false;
  let partial = false;
  for (const coin of OPTIONS_PAPER_COINS) {
    const health = state.health?.[coin];
    const planned = health ? Date.parse(health.plannedAt) : NaN;
    if (!health || !Number.isFinite(planned) || planned < plannedAt) { overdue = true; continue; }
    if (health.stale || health.reason) partial = true;
  }
  if (overdue) return { stale: true, reason: 'overdue' };
  if (partial) return { stale: true, reason: 'partial' };
  return { stale: false, reason: null };
}

async function loadOptionsPaper() {
  const now = Date.now();
  if (optionsPaperCache.at && now - optionsPaperCache.at < OPTIONS_PAPER_CACHE_MS) return optionsPaperCache;
  const previous = optionsPaperCache;
  let next;
  try {
    const response = await fetch(OPTIONS_PAPER_FEED_URL, {
      signal: AbortSignal.timeout(OPTIONS_PAPER_TIMEOUT_MS),
      headers: { 'Cache-Control': 'no-cache', 'User-Agent': 'cangwei-man-shang' },
    });
    if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), { reason: 'http_error' });
    let state;
    try {
      state = await response.json();
    } catch {
      throw Object.assign(new Error('bad json'), { reason: 'bad_json' });
    }
    const invalid = validateOptionsPaperState(state);
    if (invalid) throw Object.assign(new Error(`invalid state: ${invalid}`), { reason: 'invalid_state' });
    if (previous.state && Number(state.batchId) < Number(previous.state.batchId)) {
      throw Object.assign(new Error('batch rollback'), { reason: 'rollback' });
    }
    next = { at: now, state, fetchedAt: new Date(now).toISOString(), reason: null };
  } catch (e) {
    const reason = e.reason || (e.name === 'TimeoutError' || e.name === 'AbortError' ? 'timeout' : 'http_error');
    console.warn('[options-paper] 读取 option-feed 失败', reason, e.message);
    next = { at: now, state: previous.state, fetchedAt: previous.fetchedAt, reason };
  }
  optionsPaperCache = next;
  return next;
}

app.get('/api/options/paper', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const loaded = await loadOptionsPaper();
  if (!loaded.state) {
    return res.json({
      available: false, stale: true, reason: loaded.reason || 'http_error',
      fetchedAt: null, notice: '本机账本暂不可用',
    });
  }
  const overdue = optionsPaperOverdue(loaded.state);
  res.json({
    ...loaded.state,
    available: true,
    stale: loaded.reason !== null || overdue.stale,
    reason: loaded.reason || overdue.reason || null,
    fetchedAt: loaded.fetchedAt,
  });
});

app.get('/api/options/diag', async (req, res) => {
  res.json(await diagnoseBinance());
});

function optionsDataError(res, error) {
  if (error.status === 400) return res.status(400).json({ error: error.message });
  res.status(503).json({ error: 'Binance 行情暂不可用，暂无成功快照，请稍后再试' });
}

// 获取期权链行情
app.get('/api/options/chain', async (req, res) => {
  try {
    const currency = (req.query.currency || 'BTC').toUpperCase();
    const expiry = req.query.expiry ? parseInt(req.query.expiry) : null;
    const maxExp = parseInt(req.query.max || '6');
    const result = await loadOptionChain(currency, expiry, maxExp);
    res.json(result);
  } catch(e) { optionsDataError(res, e); }
});

// 获取期权策略信号
app.get('/api/options/signals', async (req, res) => {
  try {
    const currency = (req.query.currency || 'BTC').toUpperCase();
    const bias = req.query.bias || 'buyer'; // buyer(默认,买方视角)/bullish/bearish/neutral
    const volRegime = req.query.volatility || 'normal'; // high/low/normal

    const chain = await binanceOptions.getOptionChainSummary(currency, null, Infinity);
    const currentPrice = chain.indexPrice;
    const signals = scanAllSignals({
      currentPrice,
      chain: chain.chains,
      marketBias: bias,
      volatilityRegime: volRegime
    });
    // 顺手留一份当日全链快照(一天一次，失败不影响行情返回)
    if (!chain.stale) recordOptionsSnapshot(currency, chain).catch(e => console.error('[options] snapshot', e.message));

    res.json({ currency, currentPrice, signals, stale: chain.stale, timestamp: chain.timestamp });
  } catch(e) { optionsDataError(res, e); }
});

// 期权快照留存记录
app.get('/api/options/snapshots', async (req, res) => {
  try {
    const currency = (req.query.currency || 'BTC').toUpperCase();
    const limit = Math.min(parseInt(req.query.limit || '60'), 365);
    const rows = await listOptionSnapshots(currency, limit);
    res.json({ currency, snapshots: rows });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// 期权定价/Greeks计算
app.post('/api/options/greeks', (req, res) => {
  try {
    const { type, S, K, T, r = 0, sigma } = req.body;
    const Tyears = typeof T === 'number' && T > 10 ? T / 365.25 : T; // 如果T>10视为天数
    const result = priceOption(type, S, K, Tyears, r, sigma);
    res.json(result);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// 盈亏计算器
app.post('/api/options/calculator', (req, res) => {
  try {
    const { legs, currentPrice, iv = 0.6, daysToExpiry = 7, r = 0, range = 0.5, atExpiry = true } = req.body;
    if (!legs || !Array.isArray(legs) || legs.length === 0) {
      return res.status(400).json({ error: '需要至少一个期权腿' });
    }
    // 对premium=0的腿用BS模型估算当前权利金
    const T = daysToExpiry / 365.25;
    const processedLegs = legs.map(leg => {
      if (leg.premium > 0) return leg;
      // 用BS估算当前价格
      const bsPrice = priceOption(leg.type, currentPrice, leg.K, T, r, iv);
      return { ...leg, premium: Math.max(bsPrice.price, 0) };
    });
    // 默认显示到期日盈亏（T=0），更直观
    const curveDays = atExpiry ? 0 : daysToExpiry;
    const curve = calcProfitCurve(processedLegs, currentPrice, curveDays, iv, r, { range, steps: 200 });
    // 同时计算当前价值（非到期）
    const currentCurve = atExpiry ? calcProfitCurve(processedLegs, currentPrice, daysToExpiry, iv, r, { range, steps: 50 }) : null;
    const summary = summarizeStrategy(processedLegs, curve, currentPrice);
    res.json({ summary, curve, currentCurve, legs: processedLegs, atExpiry });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// 期权策略回测
app.get('/api/options/backtest', async (req, res) => {
  try {
    const currency = (req.query.currency || 'BTC').toUpperCase();
    const symbol = underlying(currency);
    const days = parseInt(req.query.days || '365');

    const { klines, stale, timestamp } = await getHistoricalSnapshot(symbol, '1d', days);
    // 回测内部的波动率按每个时点的滚动已实现波动率逐日计算(无前视)，
    // 这里不能再把全样本波动率当参数喂进去。
    const results = runAllBacktests(klines, { otmPercent: 0.1 });
    const histIv = calcHistoricalVolatility(klines);
    results.historicalVolatility = (histIv * 100).toFixed(1) + '%';
    results.volatilityMode = 'rolling30d';
    res.json({ ...results, stale, timestamp });
  } catch(e) { optionsDataError(res, e); }
});

// 获取标的当前价格
app.get('/api/options/price', async (req, res) => {
  try {
    const currency = (req.query.currency || 'BTC').toUpperCase();
    const snapshot = await binanceOptions.getIndexSnapshot(currency);
    res.json({ currency, ...snapshot });
  } catch(e) { optionsDataError(res, e); }
});

// ========== 数据源管理 ==========
app.get('/api/datasource', async (req, res) => {
  try {
    const force = req.query.refresh === '1';
    const status = await ds.getStatus(force);
    const labelMap = { tencent: '腾讯财经', sina: '新浪财经', yahoo: 'Yahoo Finance' };
    const activeSource = status.current === 'auto' ? Object.entries(status.sources).find(([k,v])=>v.ok)?.[0] || 'sina' : status.current;
    res.json({ current: status.current, configured: status.configured, current_label: labelMap[activeSource] || '自动', sources: Object.fromEntries(Object.entries(status.sources).map(([k, v]) => [k, { label: v.label, regions: v.regions, ok: v.ok, latency: v.latency || null, error: v.error || null }])) });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/datasource', async (req, res) => {
  try { const { source } = req.body; const result = await ds.setSource(source); res.json({ ok: true, ...result }); }
  catch(e) { res.status(400).json({ error: e.message }); }
});

// ========== 股票池管理 ==========
app.get('/api/stock-pool', async (req, res) => {
  try {
    if (req.machine) return res.json({ stocks: await dbAll('SELECT code FROM stock_pool WHERE in_pool = 1') });
    const stocks = await dbAll(`SELECT p.*, s.total_score, s.signal, s.quality_score, s.valuation_score, s.technical_score, k.close as current_price, k.pct_chg as today_pct, v.pe FROM stock_pool p LEFT JOIN stock_score s ON p.code = s.code AND s.trade_date = (SELECT MAX(trade_date) FROM stock_score) AND s.strategy='value' LEFT JOIN (SELECT code, close, pct_chg FROM daily_kline k1 WHERE trade_date = (SELECT MAX(trade_date) FROM daily_kline WHERE code=k1.code)) k ON p.code = k.code LEFT JOIN valuation v ON p.code = v.code AND v.trade_date = (SELECT MAX(trade_date) FROM valuation) WHERE p.in_pool = 1 ORDER BY p.pool_score DESC, p.is_manual DESC`);
    const stats = await dbGet(`SELECT COUNT(*) as total, SUM(is_manual) as manual FROM stock_pool WHERE in_pool=1`);
    res.json({ stocks, stats: { total: stats.total, manual: stats.manual || 0 } });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/stock-pool/refresh', async (req, res) => {
  try { const result = await stockPool.updateStockPool(200); res.json({ ok: true, ...result }); }
  catch(e) { res.status(500).json({ error: e.message }); }
});

// 动态Universe更新（每月执行一次，或手动触发）
app.post('/api/universe/refresh', async (req, res) => {
  try {
    const result = await stockPool.updateUniverse();
    res.json({ ok: true, ...result });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// 查看Universe状态
app.get('/api/universe/stats', async (req, res) => {
  try {
    const stats = await dbGet(`SELECT COUNT(*) as total, SUM(in_universe) as active FROM stock_universe`);
    const lastUpdate = await dbGet(`SELECT MAX(updated_at) as t FROM stock_universe`);
    res.json({ total: stats.total, active: stats.active || 0, lastUpdate: lastUpdate.t });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// 批量上传Universe数据（本地脚本使用）
app.post('/api/universe/upload-batch', async (req, res) => {
  try {
    const { stocks } = req.body;
    if (!Array.isArray(stocks) || stocks.length === 0) {
      return res.status(400).json({ error: 'stocks数组为空' });
    }
    const now = new Date().toISOString().replace('T', ' ').substring(0, 19);
    const stmts = stocks.map(s => ({
      sql: `INSERT INTO stock_universe (code,name,market,total_mv,circ_mv,close,pct_chg,amount,is_st,updated_at,in_universe,universe_score,industry_group,industry_factor,score_mv,score_liq,score_active,score_risk,score_val,score_data,select_reason)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,1,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
            ON CONFLICT(code) DO UPDATE SET
              name=EXCLUDED.name,market=EXCLUDED.market,total_mv=EXCLUDED.total_mv,circ_mv=EXCLUDED.circ_mv,
              close=EXCLUDED.close,pct_chg=EXCLUDED.pct_chg,amount=EXCLUDED.amount,is_st=EXCLUDED.is_st,
              updated_at=EXCLUDED.updated_at,in_universe=1,universe_score=EXCLUDED.universe_score,
              industry_group=EXCLUDED.industry_group,industry_factor=EXCLUDED.industry_factor,
              score_mv=EXCLUDED.score_mv,score_liq=EXCLUDED.score_liq,score_active=EXCLUDED.score_active,
              score_risk=EXCLUDED.score_risk,score_val=EXCLUDED.score_val,score_data=EXCLUDED.score_data,
              select_reason=EXCLUDED.select_reason`,
      args: [s.code,s.name,s.market,s.total_mv||null,s.circ_mv||null,s.close||null,s.pct_chg||null,
             s.amount||null,s.is_st||0,now,s.universe_score||0,s.industry_group||'other',
             s.industry_factor||1.0,s.score_mv||50,s.score_liq||50,s.score_active||50,
             s.score_risk||50,s.score_val||50,s.score_data||50,s.select_reason||'data']
    }));
    await dbBatch(stmts);
    // 同时更新stock_info表（只更新该表存在的字段）
    const infoStmts = stocks.map(s => ({
      sql: `INSERT INTO stock_info (code,name,market,is_st,total_mv,circ_mv,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7)
            ON CONFLICT(code) DO UPDATE SET name=EXCLUDED.name,market=EXCLUDED.market,is_st=EXCLUDED.is_st,total_mv=EXCLUDED.total_mv,circ_mv=EXCLUDED.circ_mv,updated_at=EXCLUDED.updated_at`,
      args: [s.code,s.name,s.market,s.is_st||0,s.total_mv||null,s.circ_mv||null,now]
    }));
    await dbBatch(infoStmts);
    res.json({ ok: true, written: stocks.length });
  } catch(e) {
    console.error('upload-batch error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// 重置Universe（清除in_universe标记，为批量上传做准备）
app.post('/api/universe/reset', confirmAdmin, async (req, res) => {
  try {
    await dbRun(`UPDATE stock_universe SET in_universe=0`);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ========== K 线直传 ==========
// 站点自身同步只能覆盖 stock_pool 约 200 只，且依赖 Render 实例常驻（免费版休眠即停），
// 实测 1800 只里有 82% 一根 K 线都没有、有数据的中位停在 11-11，个股详情页图表不可用。
// 本地管线本就有全池历史（data/kline_recent.csv + 冷归档），改为收盘后直传。
// 每批只重算本批涉及的股票指标，避免一次性全库重算把请求拖死。
// 鉴权已在全局中间件中前置（未配 ADMIN_SECRET 则 503，头不一致则 401）。
app.post('/api/klines/upload', async (req, res) => {
  try {
    const rows = req.body?.rows;
    if (!Array.isArray(rows) || rows.length === 0) {
      return res.status(400).json({ error: 'rows 数组为空' });
    }

    // 可选字段缺失/非法一律落 null，交由下面的 COALESCE 保留线上旧值。
    // 不能用 `?? null`：空字符串和 NaN 会被当成"有值"写进库。
    const optionalNumber = v => {
      if (v == null || (typeof v === 'string' && v.trim() === '')) return null;
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };
    const clean = [];
    let skipped = 0;
    for (const r of rows) {
      const code = String(r.code ?? '').trim();
      const tdate = String(r.date ?? r.trade_date ?? '').replace(/-/g, '').slice(0, 8);
      const close = optionalNumber(r.close);
      if (!/^\d{6}$/.test(code) || !/^\d{8}$/.test(tdate) || close === null || close <= 0) { skipped++; continue; }
      const volume = optionalNumber(r.volume);
      clean.push([
        code, tdate,
        optionalNumber(r.open), close, optionalNumber(r.high), optionalNumber(r.low),
        volume === null ? null : Math.round(volume),
        optionalNumber(r.amount), optionalNumber(r.amplitude), optionalNumber(r.pct_chg),
        optionalNumber(r.chg), optionalNumber(r.turnover),
      ]);
    }
    if (clean.length === 0) {
      return res.status(400).json({ error: '无有效行（需 code 6 位、date 8 位、close > 0）' });
    }

    // 必须是原生 ON CONFLICT，不能写 INSERT OR REPLACE：
    // 线上跑 Postgres，db.js 的方言层会把 INSERT OR REPLACE 改写成「每个非主键列无条件 = EXCLUDED」，
    // 直传缺的字段（volume/amount/turnover 等）就会把同步已写好的值抹成 NULL。
    // 原生 ON CONFLICT 不匹配那个改写，方言层只转 ? 占位符；本地 SQLite 同样支持。
    // 多行单语句写入：原实现每行一条语句（dbBatch 内逐条 await），
    // 线上 Render→Supabase 单次往返约 100ms，3 只×250 根就会产生 1400+ 次往返 = 149 秒。
    // 改成一条语句带 N 行后，整池回补从小时级降到分钟级，语义完全不变。
    const KL_TUPLE = '(?,?,?,?,?,?,?,?,?,?,?,?)';
    const KL_UPDATE = `ON CONFLICT (code, trade_date) DO UPDATE SET
        open      = COALESCE(EXCLUDED.open, daily_kline.open),
        close     = EXCLUDED.close,
        high      = COALESCE(EXCLUDED.high, daily_kline.high),
        low       = COALESCE(EXCLUDED.low, daily_kline.low),
        volume    = COALESCE(EXCLUDED.volume, daily_kline.volume),
        amount    = COALESCE(EXCLUDED.amount, daily_kline.amount),
        amplitude = COALESCE(EXCLUDED.amplitude, daily_kline.amplitude),
        pct_chg   = COALESCE(EXCLUDED.pct_chg, daily_kline.pct_chg),
        chg       = COALESCE(EXCLUDED.chg, daily_kline.chg),
        turnover  = COALESCE(EXCLUDED.turnover, daily_kline.turnover)`;
    // 每语句行数上限由绑定变量数决定：SQLite 默认 999 个，Postgres 65535 个
    const klRowsPerStmt = usePostgres ? 500 : 40;      // 40×12=480 < 999
    for (let j = 0; j < clean.length; j += klRowsPerStmt) {
      const part = clean.slice(j, j + klRowsPerStmt);
      await dbBatch([{
        sql: `INSERT INTO daily_kline (code,trade_date,open,close,high,low,volume,amount,amplitude,pct_chg,chg,turnover) VALUES ${part.map(() => KL_TUPLE).join(',')} ${KL_UPDATE}`,
        args: part.flat(),
      }]);
    }

    const codes = [...new Set(clean.map(a => a[0]))];
    let indCodes = 0, indRows = 0;
    // 指标仍按全历史算（保证精度），但只回写本次上传涉及的日期及之后的行。
    // 原实现每次都把每只股票的全部指标行重写一遍：600 只 × 250 行 ≈ 17.8 万次 DB 往返
    // （dbBatch 是逐条 await，没有 pipeline），日更会被从秒级拖到分钟级。
    // 代价：单日补推不会顺带修复更早日期的指标缺口，缺口靠带 --bars 的全量推覆盖。
    let indFrom = clean[0][1];
    for (const a of clean) if (a[1] < indFrom) indFrom = a[1];
    const indDateKey = d => String(d).replace(/-/g, '').slice(0, 8);
    // 指标同样改多行单语句。用原生 ON CONFLICT 全列覆盖（等价于原来的 INSERT OR REPLACE，
    // 但不必依赖 db.js 方言层对 OR REPLACE 的改写）。
    const IND_COL_LIST = ['ma5','ma10','ma20','ma60','ma120','ma250','vol_ma5','vol_ma20','macd_dif','macd_dea','macd_bar','rsi6','rsi14','kdj_k','kdj_d','kdj_j','boll_upper','boll_mid','boll_lower'];
    const IND_COLS = ['code','trade_date', ...IND_COL_LIST].join(',');
    const IND_TUPLE = `(${new Array(IND_COL_LIST.length + 2).fill('?').join(',')})`;
    const IND_UPDATE = IND_COL_LIST.map(c => `${c} = EXCLUDED.${c}`).join(', ');
    const indRowsPerStmt = usePostgres ? 500 : 40;      // 40×21=840 < 999
    if (req.body?.recompute !== false) {
      for (const code of codes) {
        const ks = await dbAll('SELECT trade_date,close,high,low,volume FROM daily_kline WHERE code = ? ORDER BY trade_date ASC', [code]);
        if (ks.length < 25) continue;
        // 直传允许 OHLC 缺值（缺就不覆盖线上旧值），但指标要用高低价，缺时按收盘价兜底
        const indicatorBars = ks.map(k => ({ ...k, high: k.high ?? k.close, low: k.low ?? k.close }));
        const inds = calcAllIndicators(indicatorBars)
          .filter(r => r.ma5 !== null && indDateKey(r.trade_date) >= indFrom);
        for (let j = 0; j < inds.length; j += indRowsPerStmt) {
          const chunk = inds.slice(j, j + indRowsPerStmt);
          await dbBatch([{
            sql: `INSERT INTO technical_indicators (${IND_COLS}) VALUES ${chunk.map(() => IND_TUPLE).join(',')} ON CONFLICT (code, trade_date) DO UPDATE SET ${IND_UPDATE}`,
            args: chunk.flatMap(r => [code, r.trade_date, r.ma5, r.ma10, r.ma20, r.ma60, r.ma120, r.ma250, r.vol_ma5, r.vol_ma20, r.macd_dif, r.macd_dea, r.macd_bar, r.rsi6, r.rsi14, r.kdj_k, r.kdj_d, r.kdj_j, r.boll_upper, r.boll_mid, r.boll_lower]),
          }]);
          indRows += chunk.length;
        }
        indCodes++;
      }
    }

    res.json({ ok: true, inserted: clean.length, skipped, codes: codes.length, indCodes, indRows });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ========== Phase1.5 新打分上传 ==========
// 接收本地打分引擎产出的七维分（V/Q/G/F/T/M/L）+ 评级，upsert 到 stock_score。
// 字段映射：V→valuation_score  Q→quality_score  T→technical_score  M→fund_score
//           G/F/L→各自新列      rating→signal（buy/watch/hold/sell 与前端一致）
// 目的：旧版 value_score 引擎下线后，前端无需改造即可展示新打分。
app.post('/api/scores/upload', async (req, res) => {
  try {
    const { trade_date, rows, strategy: strategyIn } = req.body || {};
    if (!trade_date) return res.status(400).json({ error: '缺少 trade_date' });
    if (!Array.isArray(rows) || rows.length === 0) return res.status(400).json({ error: 'rows 数组为空' });

    // 同时写入 'phase15'（新打分标识）和 'value'（兼容旧前端查询）两个strategy
    const strategies = ['phase15', 'value'];
    const useStrategy = strategyIn && !strategies.includes(strategyIn) ? [strategyIn, 'value'] : strategies;

    const COLS = ['code','trade_date','strategy','name','industry','sw_l1',
      'quality_score','valuation_score','technical_score','fund_score','sentiment_score',
      'score_E','score_G','score_F','score_L','total_score','signal','rank_num','market_pct',
      'current_price','pe','pb','mktcap_yi','np_mom','volatility_20d','ret_20d','ret_60d'];
    const PH = COLS.map(() => '?').join(',');

    const stmts = [];
    const infoStmts = [];
    const valStmts = [];
    const nowStr = dayjs().format('YYYY-MM-DD HH:mm:ss');
    for (const r of rows) {
      for (const strat of useStrategy) {
        stmts.push({
          sql: `INSERT OR REPLACE INTO stock_score (${COLS.join(',')}) VALUES (${PH})`,
          args: [
            String(r.code), String(trade_date), strat, r.name ?? null, r.sw_l1 ?? null, r.sw_l1 ?? null,
            // v3.0: quality←score_E(盈利动量), valuation←score_V, technical←score_M(资金面观察位)
            r.score_E ?? null, r.score_V ?? null, r.score_M ?? null, r.score_M ?? null, null,
            r.score_E ?? null, null, null, null, r.total_score ?? null,
            (r.rating ?? 'hold').toLowerCase(), r.rank ?? null, r.market_pct ?? null,
            r.price ?? null, r.pe ?? null, r.pb ?? null, r.mktcap_yi ?? null, r.np_mom ?? null,
            r.volatility_20d ?? null, r.ret_20d ?? null, r.ret_60d ?? null,
          ],
        });
      }
      // 同步更新 stock_info（name/market/total_mv），保证 /api/stocks 关联查询有数据
      if (r.name && r.mktcap_yi != null) {
        const market = r.code.startsWith('6') || r.code.startsWith('9') ? 'SH' : 'SZ';
        infoStmts.push({
          sql: `INSERT OR REPLACE INTO stock_info (code,name,market,total_mv,circ_mv,updated_at,is_st) VALUES (?,?,?,?,?,?,?)`,
          args: [String(r.code), r.name, market, r.mktcap_yi, r.mktcap_yi, nowStr, (r.name && r.name.includes('ST')) ? 1 : 0],
        });
      }
      // 同步更新 valuation（pe）
      if (r.pe != null) {
        valStmts.push({
          sql: `INSERT OR REPLACE INTO valuation (code,trade_date,pe,pb,total_mv) VALUES (?,?,?,?,?)`,
          args: [String(r.code), String(trade_date), r.pe ?? null, r.pb ?? null, r.mktcap_yi ?? null],
        });
      }
    }

    let written = 0;
    for (let i = 0; i < stmts.length; i += 200) {
      await dbBatch(stmts.slice(i, i + 200));
      written += Math.min(200, stmts.length - i);
    }
    if (infoStmts.length > 0) {
      for (let i = 0; i < infoStmts.length; i += 200) await dbBatch(infoStmts.slice(i, i + 200));
    }
    if (valStmts.length > 0) {
      for (let i = 0; i < valStmts.length; i += 200) await dbBatch(valStmts.slice(i, i + 200));
    }
    res.json({ ok: true, trade_date, strategy: useStrategy, written: rows.length, score_rows: stmts.length });
  } catch (e) {
    console.error('scores/upload error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/stock-pool/add', async (req, res) => {
  try {
    const { code, name } = req.body;
    if (!code) return res.status(400).json({ error: '缺少code' });
    const fullCode = await stockPool.addToPool(code, name, true);
    res.json({ ok: true, code: fullCode });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ========== 持仓管理 API ==========
app.get('/api/portfolio', async (req, res) => {
  try {
    const holdings = await dbAll(`SELECT p.*, s.total_score, s.signal, s.quality_score, s.valuation_score, s.technical_score, v.pe, v.pb, (SELECT close FROM daily_kline WHERE code=p.code ORDER BY trade_date DESC LIMIT 1) as current_price, (SELECT pct_chg FROM daily_kline WHERE code=p.code ORDER BY trade_date DESC LIMIT 1) as today_pct FROM portfolio p LEFT JOIN stock_score s ON p.code = s.code AND s.trade_date = (SELECT MAX(trade_date) FROM stock_score) AND s.strategy = 'value' LEFT JOIN valuation v ON p.code = v.code AND v.trade_date = (SELECT MAX(trade_date) FROM valuation) WHERE p.status = 'holding'`);
    let totalCost = 0, totalValue = 0, totalTodayPnL = 0;
    const items = holdings.map(h => {
      const currentPrice = h.current_price || h.buy_price;
      const costValue = h.buy_price * h.shares;
      const marketValue = currentPrice * h.shares;
      const pnl = marketValue - costValue;
      const pnlPct = h.buy_price > 0 ? ((currentPrice - h.buy_price) / h.buy_price * 100) : 0;
      const yesterdayClose = h.today_pct ? currentPrice / (1 + h.today_pct/100) : currentPrice;
      const todayPnL = (currentPrice - yesterdayClose) * h.shares;
      totalCost += costValue; totalValue += marketValue; totalTodayPnL += todayPnL;
      return { ...h, current_price: currentPrice, cost_value: Math.round(costValue), market_value: Math.round(marketValue), pnl: Math.round(pnl * 100) / 100, pnl_pct: +pnlPct.toFixed(2), today_pnl: Math.round(todayPnL * 100) / 100 };
    });
    const totalPnL = totalValue - totalCost;
    const totalPnLPct = totalCost > 0 ? (totalPnL / totalCost * 100) : 0;
    res.json({ holdings: items, summary: { total_cost: Math.round(totalCost), total_value: Math.round(totalValue), total_pnl: Math.round(totalPnL * 100) / 100, total_pnl_pct: +totalPnLPct.toFixed(2), today_pnl: Math.round(totalTodayPnL * 100) / 100, count: items.length, suggested_position: 60 } });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/portfolio', async (req, res) => {
  try {
    const { code, name, buy_price, shares, buy_date, strategy = 'value' } = req.body;
    if (!code || !buy_price || !shares) return res.status(400).json({ error: '缺少必填字段' });
    const stockInfo = await dbGet('SELECT name FROM stock_info WHERE code=?', [code]);
    const stockName = name || stockInfo?.name || code;
    const score = await dbGet(`SELECT * FROM stock_score WHERE code=? AND strategy=? ORDER BY trade_date DESC LIMIT 1`, [code, strategy]);
    const stopLoss = +(buy_price * 0.85).toFixed(2);
    const targetPrice = score?.total_score >= 70 ? +(buy_price * 1.3).toFixed(2) : null;
    await dbRun(`INSERT OR REPLACE INTO portfolio (code,name,strategy,buy_date,buy_price,shares,stop_loss,target_price,status) VALUES (?,?,?,?,?,?,?,?,?)`, [code, stockName, strategy, buy_date || new Date().toISOString().slice(0,10), buy_price, shares, stopLoss, targetPrice, 'holding']);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/portfolio/:code', async (req, res) => {
  try { await dbRun(`UPDATE portfolio SET status='closed' WHERE code=?`, [req.params.code]); res.json({ success: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/portfolio/closed', async (req, res) => {
  try { const closed = await dbAll(`SELECT * FROM portfolio WHERE status='closed' ORDER BY buy_date DESC`); res.json({ closed }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ========== 模拟盘（只读） ==========
const publicCryptoBrief = 'https://raw.githubusercontent.com/monsoon-zx/cangwei-man-shang/brief/crypto/brief.json';
const paperRoot = path.join(__dirname, 'data');

async function readPaperFile(file, asJson = false) {
  try {
    const text = (await fs.promises.readFile(file, 'utf8')).replace(/^\uFEFF/, '');
    return asJson ? JSON.parse(text) : text;
  } catch (e) {
    // 引擎可能正在写文件；可继续展示其他已读到的产物。
    if (e.code !== 'ENOENT') console.warn('[paper] 无法读取模拟盘产物:', path.basename(file));
    return null;
  }
}

function paperNumber(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function paperText(value) {
  return typeof value === 'string' ? value : null;
}

function paperCurve(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.flatMap(row => {
    const date = paperText(row?.date ?? row?.t ?? row?.time);
    // 公开简报的曲线点是 {t, index}，index 为以 index_base 为基数的指数。
    const value = paperNumber(row?.equity ?? row?.value ?? row?.v ?? row?.nav ?? row?.index);
    return date && value !== null ? [{ date, value }] : [];
  }).sort((a, b) => a.date.localeCompare(b.date));
}

// 加密持仓/成交的数量：公开简报直接给 qty；本地账本由 risk_amt ÷ 止损距离换算。
// 回放段（live=false）仓位是复利账面，金额会大到失真，一律不给数量。
function cryptoQty(row) {
  const direct = paperNumber(row?.qty ?? row?.quantity);
  if (direct !== null) return direct;
  if (row?.live === false) return null;
  const risk = paperNumber(row?.risk_amt ?? row?.risk_usd);
  const unit = paperNumber(row?.risk_unit);
  if (risk === null || !unit) return null;
  return risk / Math.abs(unit);
}

function cryptoLevNominal(row, entry, stop) {
  const direct = paperNumber(row?.lev_nominal ?? row?.lev_L);
  if (direct !== null) return direct;
  const px = paperNumber(entry);
  const dist = Math.abs((px ?? 0) - (paperNumber(stop) ?? px ?? 0));
  return px && dist ? px / dist : null;
}

function paperPositions(rows) {
  if (!rows || typeof rows !== 'object') return null;
  const positions = Array.isArray(rows) ? rows.map(row => [null, row]) : Object.entries(rows);
  return positions.flatMap(([key, row]) => {
    const symbol = paperText(row?.code ?? row?.pair ?? row?.symbol ?? key);
    if (!symbol) return [];
    const entry = paperNumber(row?.entry ?? row?.entry_price ?? row?.last_price ?? row?.mark_price);
    const stop = paperNumber(row?.stop ?? row?.stop_price);
    const qty = cryptoQty(row);
    const notional = paperNumber(row?.notional_usd) ?? (qty !== null && entry ? qty * entry : null);
    const stopPct = paperNumber(row?.stop_dist_pct)
      ?? (entry && stop ? Math.abs(entry - stop) / entry * 100 : null);
    return [{
      symbol, name: paperText(row?.name), side: paperText(row?.side),
      quantity: qty,
      price: entry,
      weight: paperNumber(row?.weight_pct ?? row?.position_pct),
      // 加密专用（简报 schema_version>=2 才有，缺字段时前端显示「—」）
      pattern: paperText(row?.pattern ?? row?.pb),
      entry, stop, stopPct,
      notionalUsd: notional,
      riskUsd: paperNumber(row?.risk_usd ?? row?.risk_amt),
      marginUsd10x: paperNumber(row?.margin_usd_10x) ?? (notional ? notional / 10 : null),
      levNominal: cryptoLevNominal(row, entry, stop),
      rNow: paperNumber(row?.r_now ?? row?.mtm_r ?? row?.r),
      openedAt: paperText(row?.opened_at ?? row?.t_in),
    }];
  });
}

function paperTrades(rows) {
  if (!Array.isArray(rows)) return null;
  return rows.flatMap(row => {
    // 公开简报的已平仓记录用 closed_at 作为成交时间。
    const date = paperText(row?.date ?? row?.t_out ?? row?.time ?? row?.closed_at);
    const symbol = paperText(row?.code ?? row?.pair ?? row?.symbol);
    if (!date || !symbol) return [];
    const entry = paperNumber(row?.entry ?? row?.entry_price);
    const exit = paperNumber(row?.exit ?? row?.exit_price ?? row?.price);
    const qty = cryptoQty(row);
    return [{
      date, symbol, side: paperText(row?.side),
      quantity: qty,
      price: exit,
      pattern: paperText(row?.pattern ?? row?.pb),
      entry, exit,
      notionalUsd: paperNumber(row?.notional_usd)
        ?? (qty !== null && entry ? qty * entry : null),
      riskUsd: paperNumber(row?.risk_usd),
      stopPct: paperNumber(row?.stop_dist_pct),
      levNominal: paperNumber(row?.lev_nominal),
      r: paperNumber(row?.r),
      pnlPct: paperNumber(row?.pnl_pct),
      reason: paperText(row?.exit_reason ?? row?.reason),
      openedAt: paperText(row?.opened_at ?? row?.t_in),
    }];
  }).reverse().sort((a, b) => b.date.localeCompare(a.date)).slice(0, 400);
}

function parsePaperCsv(text) {
  if (!text) return null;
  // 保留引号内的逗号、换行和双引号，兼容 Python csv.DictWriter。
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      if (quoted && text[i + 1] === '"') { field += '"'; i++; }
      else quoted = !quoted;
    } else if (!quoted && ch === ',') {
      row.push(field);
      field = '';
    } else if (!quoted && ch === '\n') {
      rows.push([...row, field.replace(/\r$/, '')]);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (!quoted && (row.length || field)) rows.push([...row, field.replace(/\r$/, '')]);
  const headers = rows.shift() || [];
  return rows.filter(row => row.length === headers.length).map(row =>
    Object.fromEntries(headers.map((header, i) => [header, row[i]])));
}

async function readPaperLedger(dir, includeReport = false) {
  const [state, trades, report] = await Promise.all([
    readPaperFile(path.join(dir, 'state.json'), true),
    readPaperFile(path.join(dir, 'trades.csv')),
    includeReport ? readPaperFile(path.join(dir, 'report.md')) : null,
  ]);
  return { state, trades: parsePaperCsv(trades), report };
}

// A 股模拟盘账本：和加密简报同一套思路——本机跑完把账本推到 brief 分支，
// 这里优先读远端（不用重新部署就能天天更新），拉不到再退回仓库内置快照。
// 内置快照的价值在于「Render 拿不到远端时页面不空」，而不是当主数据源。
const publicAshareBase = process.env.PAPER_ASHARE_URL
  || 'https://raw.githubusercontent.com/monsoon-zx/cangwei-man-shang/brief/ashare';
const ASHARE_REMOTE_CACHE_MS = 60 * 1000;
let ashareRemoteCache = { at: 0, ledger: null };

async function readRemoteText(url) {
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(8000),
      headers: { 'Cache-Control': 'no-cache', 'User-Agent': 'cangwei-man-shang' },
    });
    if (!response.ok) return null;
    return (await response.text()).replace(/^\uFEFF/, '');
  } catch {
    return null;
  }
}

async function loadRemoteAshareLedger() {
  const now = Date.now();
  if (ashareRemoteCache.ledger && now - ashareRemoteCache.at < ASHARE_REMOTE_CACHE_MS) {
    return ashareRemoteCache.ledger;
  }
  const [stateText, tradesText, reportText] = await Promise.all([
    readRemoteText(`${publicAshareBase}/state.json`),
    readRemoteText(`${publicAshareBase}/trades.csv`),
    readRemoteText(`${publicAshareBase}/report.md`),
  ]);
  if (!stateText) return ashareRemoteCache.ledger;   // 拉不到沿用上次成功的结果
  let state;
  try {
    state = JSON.parse(stateText);
  } catch {
    return ashareRemoteCache.ledger;
  }
  const ledger = { state, trades: parsePaperCsv(tradesText), report: reportText };
  ashareRemoteCache = { at: now, ledger };
  return ledger;
}

function drawdownPercent(equity, peak) {
  return equity !== null && peak > 0 ? Math.max(0, (1 - equity / peak) * 100) : null;
}

// ---------- A 股模拟盘：账本明细映射 ----------
// 账本 state.json 里的字段比接口原先暴露的多得多（现金、初始资金、每个曲线点的持仓数/换手、
// 待成交委托、成交的赛道/金额/原因）。页面「看不出东西」的根因在接口层，不在这里的渲染。

// 曲线点明细：chart 需要 换手/持仓数/累计收益，前端不再自己反推。
function asharePoints(state) {
  const rows = Array.isArray(state?.equity_curve) ? state.equity_curve : [];
  const initial = paperNumber(state?.initial_capital);
  return rows.flatMap(row => {
    const date = paperText(row?.date);
    const value = paperNumber(row?.equity);
    if (!date || value === null) return [];
    return [{
      date, value,
      cash: paperNumber(row?.cash),
      positionValue: paperNumber(row?.position_value),
      nPositions: paperNumber(row?.n_positions),
      turnoverPct: paperNumber(row?.turnover_pct),
      cost: paperNumber(row?.cost),
      retPct: initial > 0 ? (value / initial - 1) * 100 : paperNumber(row?.ret_pct),
    }];
  }).sort((a, b) => a.date.localeCompare(b.date));
}

// 持仓明细：带成本价/现价/市值/盈亏，页面才能判断「赚了还是亏了」。
function asharePositions(rows, equity) {
  if (!rows || typeof rows !== 'object') return null;
  const entries = Array.isArray(rows) ? rows.map(row => [null, row]) : Object.entries(rows);
  return entries.flatMap(([key, row]) => {
    const code = paperText(row?.code ?? key);
    if (!code) return [];
    const shares = paperNumber(row?.shares);
    const entryPrice = paperNumber(row?.entry_price);
    const lastPrice = paperNumber(row?.last_price) ?? entryPrice;
    const marketValue = shares !== null && lastPrice !== null ? shares * lastPrice : null;
    const costValue = shares !== null && entryPrice !== null ? shares * entryPrice : null;
    return [{
      code, symbol: code, name: paperText(row?.name), track: paperText(row?.track),
      shares, quantity: shares, entryPrice, entryDate: paperText(row?.entry_date),
      lastPrice, price: lastPrice, side: paperText(row?.side),
      marketValue, costValue,
      weightPct: marketValue !== null && equity > 0 ? (100 * marketValue) / equity : null,
      weight: marketValue !== null && equity > 0 ? (100 * marketValue) / equity : null,
      pnlAmount: marketValue !== null && costValue !== null ? marketValue - costValue : null,
      pnlPct: lastPrice !== null && entryPrice ? (lastPrice / entryPrice - 1) * 100 : null,
      haltBelow: paperNumber(row?.halt_below),
    }];
  }).sort((a, b) => (b.marketValue ?? 0) - (a.marketValue ?? 0));
}

// 成交明细：CSV 里是字符串，state.trades 里是数字，优先用后者。
function ashareTrades(stateTrades, csvRows) {
  const source = Array.isArray(stateTrades) && stateTrades.length ? stateTrades : csvRows;
  if (!Array.isArray(source)) return null;
  return source.flatMap(row => {
    const date = paperText(row?.date);
    const code = paperText(row?.code ?? row?.symbol);
    if (!date || !code) return [];
    const shares = paperNumber(row?.shares ?? row?.quantity);
    const price = paperNumber(row?.price);
    return [{
      date, code, symbol: code, name: paperText(row?.name), track: paperText(row?.track),
      side: paperText(row?.side), shares, quantity: shares, price,
      amount: paperNumber(row?.amount) ?? (shares !== null && price !== null ? shares * price : null),
      cost: paperNumber(row?.cost),
      reason: paperText(row?.reason),
    }];
  }).sort((a, b) => b.date.localeCompare(a.date));
}

// 待成交委托：信号日选出的标的，次日开盘执行。原先只写在 report.md 里，页面完全看不到。
function asharePending(state) {
  const pending = state?.pending;
  const items = Array.isArray(pending?.items) ? pending.items : [];
  const equity = paperNumber(state?.equity_curve?.at?.(-1)?.equity);
  return {
    signalDate: paperText(pending?.signal_date),
    executeOn: '次日开盘',
    items: items.flatMap(item => {
      const code = paperText(item?.code);
      if (!code) return [];
      const weightPct = paperNumber(item?.weight_pct);
      return [{
        code, symbol: code, name: paperText(item?.name), track: paperText(item?.track),
        score: paperNumber(item?.score), rating: paperText(item?.rating),
        weightPct,
        targetAmount: weightPct !== null && equity > 0 ? (weightPct / 100) * equity : null,
      }];
    }),
  };
}

// 风险与成本口径严格对齐 scripts/paper_ashare.py 的 stats()，避免页面与日报两个数。
function ashareMetrics(state, points) {
  const initial = paperNumber(state?.initial_capital);
  const n = points.length;
  if (!n || !(initial > 0)) return null;
  const eq = points.map(point => point.value);
  const totalRet = eq[n - 1] / initial - 1;
  const annualized = Math.pow(1 + totalRet, 252 / Math.max(n, 1)) - 1;
  let peak = -Infinity, trough = 0;
  for (const value of eq) {
    peak = Math.max(peak, value);
    trough = Math.min(trough, value / peak - 1);
  }
  const returns = [];
  for (let i = 1; i < n; i++) if (eq[i - 1] > 0) returns.push(eq[i] / eq[i - 1] - 1);
  const mean = returns.length ? returns.reduce((sum, r) => sum + r, 0) / returns.length : 0;
  const variance = returns.length > 1
    ? returns.reduce((sum, r) => sum + (r - mean) ** 2, 0) / (returns.length - 1) : 0;
  const volatility = returns.length > 1 ? Math.sqrt(variance) * Math.sqrt(252) : 0;
  // 稳态口径剔除首日建仓（一次性成本会把年化成本放大数倍），与日报一致。
  const steady = n > 1 ? points.slice(1) : points;
  const firstDate = points[0].date;
  const allTrades = Array.isArray(state?.trades) ? state.trades : [];
  const steadyTrades = allTrades.filter(row => paperText(row?.date) !== firstDate);
  const steadyTurnover = steady.reduce((sum, p) => sum + (p.turnoverPct ?? 0), 0) / steady.length;
  const steadyCost = steadyTrades.reduce((sum, row) => sum + (paperNumber(row?.cost) ?? 0), 0);
  const ratios = points
    .filter(p => p.positionValue !== null)
    .map(p => (p.positionValue / p.value) * 100);
  const positionRatio = ratios.length ? ratios.reduce((a, b) => a + b, 0) / ratios.length : 0;
  return {
    initialCapital: initial,
    days: n,
    equity: eq[n - 1],
    totalRetPct: totalRet * 100,
    annRetPct: annualized * 100,
    mddPct: Math.abs(trough) * 100,
    currentDrawdownPct: drawdownPercent(eq[n - 1], peak) ?? 0,
    volPct: volatility * 100,
    sharpe: volatility > 0 ? annualized / volatility : 0,
    avgTurnoverPct: points.reduce((sum, p) => sum + (p.turnoverPct ?? 0), 0) / n,
    steadyTurnoverPct: steadyTurnover,
    monthlyTurnoverPct: steadyTurnover * 21,
    steadyCostAnnPct: steady.length ? (steadyCost / steady.length * 252 / initial) * 100 : 0,
    totalCost: points.reduce((sum, p) => sum + (p.cost ?? 0), 0),
    avgPositions: points.reduce((sum, p) => sum + (p.nPositions ?? 0), 0) / n,
    positionRatioPct: positionRatio,
    cashRatioPct: 100 - positionRatio,
    tradeCount: allTrades.length,
    peakEquity: peak,
    // 样本 < 20 日时年化外推噪声极大，页面应显式标注而不是当真。
    sampleThin: n < 20,
  };
}

app.get('/api/paper/ashare', async (req, res) => {
  const dir = process.env.PAPER_ASHARE_DIR || path.join(paperRoot, 'paper_ashare');
  const remote = await loadRemoteAshareLedger();
  const { state, trades, report } = remote || await readPaperLedger(dir, true);
  const points = asharePoints(state);
  const curve = points.length ? points : paperCurve(state?.equity_curve);
  const equity = curve.at(-1)?.value ?? null;
  const peak = curve.reduce((max, point) => Math.max(max, point.value), paperNumber(state?.initial_capital) ?? 0);
  const positions = asharePositions(state?.positions, equity);
  const recentTrades = ashareTrades(state?.trades, trades);
  const pending = asharePending(state);
  const metrics = ashareMetrics(state, curve);
  const available = equity !== null || positions !== null || recentTrades !== null || Boolean(report);
  res.json({
    available, source: remote ? 'ashare-ledger-remote' : 'ashare-ledger',
    asOf: curve.at(-1)?.date ?? paperText(state?.last_exec_date),
    signalDate: paperText(state?.last_signal_date) ?? pending.signalDate,
    execDate: paperText(state?.last_exec_date),
    equity, currency: 'CNY',
    drawdownPct: drawdownPercent(equity, peak),
    drawdownLabel: '当前回撤',
    cash: paperNumber(state?.cash),
    initialCapital: paperNumber(state?.initial_capital),
    curve, curveLabel: '模拟权益（CNY）',
    metrics, pending,
    positions, trades: recentTrades,
    benchmarks: Array.isArray(state?.benchmarks) ? state.benchmarks.slice(-1)[0] ?? null : null,
    report: isAdminRole(req.user.role) ? report?.slice(0, 60000) ?? null : null,
    notice: available ? null : '暂无 A 股模拟盘产物。请检查 PAPER_ASHARE_DIR。',
  });
});

async function loadCryptoBrief() {
  if (process.env.PAPER_CRYPTO_BRIEF_FILE) return readPaperFile(process.env.PAPER_CRYPTO_BRIEF_FILE, true);
  try {
    const response = await fetch(publicCryptoBrief, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

app.get('/api/paper/crypto', async (req, res) => {
  const dir = process.env.PAPER_CRYPTO_DIR;
  const [brief, ledger] = await Promise.all([
    loadCryptoBrief(),
    dir && isAdminRole(req.user.role) ? readPaperLedger(dir) : null,
  ]);
  const summary = brief?.summary ?? brief;
  const performance = brief?.performance ?? summary?.performance ?? {};
  const state = ledger?.state;
  const publicCurve = paperCurve(brief?.equity_curve ?? brief?.curve ?? summary?.equity_curve);
  const publicEquity = paperNumber(summary?.equity);
  // 简报的 nav_index 是以 index_base（默认 100）为基数的指数，需折算成净值倍数。
  const navIndex = paperNumber(performance.nav_index ?? summary?.nav_index);
  const indexBase = paperNumber(performance.index_base);
  const publicNav = navIndex !== null && indexBase
    ? navIndex / indexBase
    : paperNumber(summary?.nav_live ?? summary?.nav);
  const publicPositions = paperPositions(brief?.positions) ?? paperPositions(brief?.holdings ?? summary?.positions);
  const publicTrades = paperTrades(brief?.recent_closed ?? brief?.recent_trades ?? brief?.trades ?? summary?.recent_trades);
  const publicDrawdown = paperNumber(performance.drawdown_pct ?? summary?.drawdown_pct ?? summary?.max_drawdown_pct);
  const publicCurveDrawdown = drawdownPercent(publicCurve.at(-1)?.value ?? null,
    publicCurve.reduce((peak, point) => Math.max(peak, point.value), 0));
  const report = paperText(brief?.report ?? brief?.report_md ?? summary?.report);
  const publicAvailable = publicEquity !== null || publicNav !== null || publicPositions !== null ||
    publicTrades !== null || publicDrawdown !== null || Boolean(report);
  const localCurve = paperCurve(state?.curve_tail);
  const localNav = paperNumber(state?.nav_live);
  const localPositions = paperPositions(state?.holding);
  const localTrades = paperTrades(ledger?.trades?.length ? ledger.trades : state?.closed_recent ?? ledger?.trades);
  const localEquity = paperNumber(state?.equity) ?? localCurve.at(-1)?.value ?? null;
  const localAvailable = localNav !== null || localEquity !== null || localPositions !== null || localTrades !== null;
  const available = publicAvailable || localAvailable;
  res.json({
    available,
    source: publicAvailable ? 'crypto-brief' : localAvailable ? 'crypto-ledger' : null,
    asOf: publicAvailable
      ? paperText(brief?.generated_at ?? brief?.as_of_bar_utc ?? brief?.updated_at ?? brief?.date ?? summary?.last_bar)
      : paperText(state?.last_bar),
    equity: publicAvailable ? publicEquity : localEquity,
    currency: publicAvailable ? paperText(summary?.currency) : null,
    nav: publicAvailable ? publicNav : localNav,
    drawdownPct: publicAvailable
      ? (publicDrawdown === null ? publicCurveDrawdown : Math.abs(publicDrawdown))
      : localNav !== null
        ? drawdownPercent(localNav, paperNumber(state?.nav_live_peak))
        : drawdownPercent(localEquity, paperNumber(state?.peak)),
    drawdownLabel: publicAvailable && summary?.drawdown_pct == null
      ? (publicDrawdown === null ? '曲线区间当前回撤' : '最大回撤')
      : '当前回撤',
    curve: publicCurve.length ? publicCurve : localCurve,
    curveLabel: publicCurve.length ? '公开简报曲线' : '本地引擎权益曲线（含回放口径）',
    positions: publicPositions ?? localPositions, trades: publicTrades ?? localTrades,
    // 展示口径：数量/名义金额按「预设本金 × 净值指数」换算，非真实账户规模
    account: publicAvailable && brief?.account ? {
      assumedCapitalUsd: paperNumber(brief.account.assumed_capital_usd),
      equityUsd: paperNumber(brief.account.equity_usd),
      navIndex: paperNumber(brief.account.nav_index),
      note: paperText(brief.account.note),
    } : null,
    report: isAdminRole(req.user.role) ? report?.slice(0, 60000) ?? null : null,
    notice: publicAvailable ? null : localAvailable ? '公开简报暂不可用，显示本地账本。' : '暂无可读取的加密模拟盘简报或本地账本。',
  });
});

// ========== WorkBuddy 任务中心 ==========
const jobTimezone = 'Asia/Shanghai';
const enabledJobs = new Set((process.env.ENABLED_JOBS || '').split(',').map(name => name.trim()));
const engineDir = process.env.ENGINE_DIR ? path.resolve(process.env.ENGINE_DIR) : null;
const pythonBin = process.env.PYTHON_BIN ? path.resolve(process.env.PYTHON_BIN) : null;
const overviewCheckUrl = process.env.ASHARE_OVERVIEW_URL;
function overviewUrlRequirement() {
  if (!overviewCheckUrl) return '缺少 ASHARE_OVERVIEW_URL';
  try {
    const url = new URL(overviewCheckUrl);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return null;
  } catch {}
  return 'ASHARE_OVERVIEW_URL 必须是无内嵌凭证的 HTTP(S) URL';
}
const jobDefinitions = [
  ['ashare-snapshot-pipeline', 'A 股收盘快照', '30 15 * * 1-5', 'ashare-snapshot', [
    ['daily_snapshot.py'], ['upload_scores.py'], ['daily_report.py'],
  ]],
  ['crypto-4h-update', '加密 4H 模拟盘', '0 */4 * * *', 'crypto', [
    ['crypto_paper_v3.py'], ['crypto_orders.py'], ['publish_crypto_brief.py', '--quiet'],
  ]],
  ['crypto-daily-brief', '加密每日简报', '0 22 * * *', 'crypto', [
    ['crypto_paper_v3.py'], ['publish_crypto_brief.py'], ['publish_algo_encrypted.py'],
  ]],
  ['paper-ashare-daily', 'A 股模拟盘日报', '15 17 * * 1-5', 'ashare-paper', [
    ['paper_ashare.py', '--daily'],
  ]],
];
const activeJobGroups = new Set();

function jobRequirements(name, steps) {
  const requirements = [];
  if (!enabledJobs.has(name)) requirements.push(`ENABLED_JOBS 未包含 ${name}`);
  if (!engineDir) requirements.push('缺少 ENGINE_DIR');
  if (!pythonBin) requirements.push('缺少 PYTHON_BIN');
  else {
    try { fs.accessSync(pythonBin, fs.constants.X_OK); } catch { requirements.push('PYTHON_BIN 不可执行'); }
  }
  if (engineDir) {
    for (const [script] of steps) {
      try { fs.accessSync(path.join(engineDir, script), fs.constants.R_OK); }
      catch { requirements.push(`ENGINE_DIR 缺少可读的 ${script}`); }
    }
  }
  if (name === 'ashare-snapshot-pipeline') {
    const requirement = overviewUrlRequirement();
    if (requirement) requirements.push(requirement);
  }
  return requirements;
}

const jobs = new Map(jobDefinitions.map(([name, label, schedule, group, steps]) => {
  const requirements = jobRequirements(name, steps);
  return [name, {
    group, steps,
    state: {
      name, label, schedule, timezone: jobTimezone, enabled: requirements.length === 0,
      requirements, status: requirements.length ? 'disabled' : 'idle',
      startedAt: null, finishedAt: null, trigger: null, logs: [],
    },
  }];
}));

function logJob(state, message) {
  state.logs.push(`${new Date().toISOString()} ${message}`);
  if (state.logs.length > 25) state.logs.shift();
}

function runPython(script, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(pythonBin, [path.join(engineDir, script), ...args], {
      cwd: path.dirname(engineDir),
      env: { PATH: process.env.PATH, HOME: process.env.HOME, TZ: jobTimezone },
      stdio: ['ignore', 'inherit', 'inherit'],
      timeout: 45 * 60 * 1000,
      killSignal: 'SIGKILL',
    });
    child.once('error', () => reject(new Error(`${script} 无法启动`)));
    child.once('close', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${script} 退出（${signal || code}）`));
    });
  });
}

async function executeJob({ group, steps, state }, trigger) {
  activeJobGroups.add(group);
  state.status = 'running';
  state.startedAt = new Date().toISOString();
  state.finishedAt = null;
  state.trigger = trigger;
  state.logs = [];
  try {
    for (const [script, ...args] of steps) {
      logJob(state, `开始 ${script}`);
      await runPython(script, args);
      logJob(state, `完成 ${script}`);
    }
    if (state.name === 'ashare-snapshot-pipeline') {
      logJob(state, '检查 /api/market/overview');
      try {
        const response = await fetch(overviewCheckUrl, { signal: AbortSignal.timeout(20000) });
        if (!response.ok) throw new Error();
        const data = await response.json();
        if (!Array.isArray(data.indices) || data.indices.length === 0) throw new Error();
      } catch {
        throw new Error('市场总览校验失败，请检查 ASHARE_OVERVIEW_URL 和行情状态');
      }
    }
    state.status = 'succeeded';
    logJob(state, '任务完成');
  } catch (e) {
    state.status = 'failed';
    // 对外日志只发布固定步骤、退出状态和时间。脚本输出走服务进程日志。
    logJob(state, e.message);
  } finally {
    state.finishedAt = new Date().toISOString();
    activeJobGroups.delete(group);
  }
}

// ========== 本机定时任务运行状态 ==========
// 实际执行已全部迁到本机 launchd（Render 免费实例会休眠，node-cron 不可靠）。
// 本机 scripts/cron/status_report.py 每 20 分钟把状态推到 GitHub 的 brief 分支，
// 这里是只读代理：brief 是纯数据分支，推它不触发 Render 部署，所以能高频刷新。
const OPS_STATUS_URL = process.env.OPS_STATUS_URL
  || 'https://raw.githubusercontent.com/monsoon-zx/cangwei-man-shang/brief/ops/status.json';
const OPS_CACHE_MS = 60 * 1000;
let opsCache = { at: 0, payload: null };

app.get('/api/ops/status', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const now = Date.now();
  if (opsCache.payload && now - opsCache.at < OPS_CACHE_MS) return res.json(opsCache.payload);
  try {
    const response = await fetch(OPS_STATUS_URL, {
      signal: AbortSignal.timeout(12000),
      headers: { 'Cache-Control': 'no-cache', 'User-Agent': 'cangwei-man-shang' },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = await response.json();
    opsCache = { at: now, payload };
    return res.json(payload);
  } catch (e) {
    // 拉不到就退回上一次成功的快照并标记 stale，页面不会白屏
    if (opsCache.payload) return res.json({ ...opsCache.payload, stale: true, fetch_error: e.message });
    return res.status(503).json({ available: false, fetch_error: e.message });
  }
});

app.get('/api/jobs', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    manualRunAvailable: true,
    jobs: Array.from(jobs.values(), ({ state }) => state),
  });
});

app.post('/api/jobs/:name/run', async (req, res) => {
  const job = jobs.get(req.params.name);
  if (!job) return res.status(404).json({ error: '任务不存在' });
  if (!job.state.enabled) return res.status(409).json({ error: job.state.requirements.join('；') });
  if (activeJobGroups.has(job.group)) return res.status(409).json({ error: '已有同组任务正在执行' });
  void executeJob(job, 'manual');
  return res.status(202).json(job.state);
});

function scheduleJobs() {
  for (const job of jobs.values()) {
    if (!job.state.enabled) continue;
    cron.schedule(job.state.schedule, () => {
      if (activeJobGroups.has(job.group)) {
        console.log(`[jobs] ${job.state.name} 跳过本次调度：同组任务正在执行`);
        return;
      }
      return executeJob(job, 'cron');
    }, { timezone: jobTimezone });
  }
}

// ========== 静态文件缓存策略 ==========
const staticPath = path.join(__dirname, 'web', 'dist');
app.use('/assets/', express.static(path.join(staticPath, 'assets'), {
  maxAge: '1y', immutable: false,
  setHeaders: (res) => { res.setHeader('Cache-Control', 'no-cache, must-revalidate'); }
}));

const BUILD_VERSION = Date.now().toString();
function serveIndex(req, res) {
  const indexPath = path.join(staticPath, 'index.html');
  if (!fs.existsSync(indexPath)) {
    res.status(200).send('<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>仓位满上</title><style>body{font-family:-apple-system,BlinkMacSystemFont,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f5f7fa;color:#101828}.card{background:#fff;border-radius:12px;padding:40px;max-width:500px;text-align:center;box-shadow:0 4px 20px rgba(0,0,0,0.08)}h1{font-size:24px;margin-bottom:8px}.sub{color:#667085;font-size:14px;line-height:1.7}.spin{display:inline-block;width:32px;height:32px;border:3px solid #eaecf0;border-top-color:#1677ff;border-radius:50%;animation:spin 0.8s linear infinite;margin:20px 0}@keyframes spin{to{transform:rotate(360deg)}}</style></head><body><div class="card"><div class="spin"></div><h1>🥃 仓位满上 部署中</h1><p class="sub">前端静态资源正在构建，请稍等 1-2 分钟后刷新页面…<br/>如果持续看到此页面，说明前端构建失败，请查看 Render Build Logs。</p></div></body></html>');
    return;
  }
  let html = fs.readFileSync(indexPath, 'utf-8');
  html = html.replace(/<div id="crowding-banner".*?<\/script>/s, '<div id="root"></div>');
  html = html.replace(/(\/assets\/[^"?\s]+\.(js|css))/g, '$1?v=' + BUILD_VERSION);
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.send(html);
}
app.get('/', serveIndex);
app.get(/^\/(?!api|assets)[^.]*$/, serveIndex);

// ========== 定时任务 ==========

// 提取同步逻辑为可复用函数（cron和手动触发共用）
async function runAutoSync(mode = 'incremental') {
  if (syncRunning) { console.log('[cron] 同步正在进行中，跳过'); return; }
  syncRunning = true;
  try {
    console.log(`[cron] 开始${mode === 'full' ? '全量' : '增量'}数据同步...`);
    const currentSettings = userSettings;
    let codes = await stockPool.getPoolCodes();
    if (codes.length === 0) { const infoRows = await dbAll('SELECT code FROM stock_info'); codes = infoRows.map(r => r.code).filter(c => /^\d{6}$/.test(c)); }
    if (codes.length === 0) { console.log('[cron] 无股票代码，跳过'); return; }

    // 1. 拉取实时行情
    let quotes = [];
    try { quotes = await tq.getQuickStockList(codes.slice(0, 250)); } catch(e) { console.log('[cron] 行情拉取失败:', e.message); }
    const nowStr = dayjs().format('YYYY-MM-DD HH:mm:ss');
    const today = dayjs().format('YYYYMMDD');
    const infoData = quotes.filter(q=>q.code&&q.name).map(q => ({ code:q.code, name:q.name, market:q.market||(q.code.startsWith('6')?'SH':'SZ'), is_st:q.is_st||(q.name&&q.name.includes('ST')?1:0), total_mv:q.total_mv, circ_mv:q.circ_mv }));
    if (infoData.length > 0) await dbBatch(infoData.map(r => ({ sql: `INSERT OR REPLACE INTO stock_info (code,name,market,is_st,total_mv,circ_mv,updated_at) VALUES (?,?,?,?,?,?,?)`, args: [r.code, r.name, r.market, r.is_st, r.total_mv, r.circ_mv, nowStr] })));
    const valData = quotes.filter(q=>q.code&&q.pe!=null);
    if (valData.length > 0) await dbBatch(valData.map(q => ({ sql: `INSERT OR REPLACE INTO valuation (code,trade_date,pe) VALUES (?,?,?)`, args: [q.code, today, q.pe] })));
    console.log(`[cron] 行情更新: ${quotes.length}支`);

    // 2. 拉取K线
    const klineHistoryDays = mode === 'full' ? 730 : 60;
    const klineStart = dayjs().subtract(klineHistoryDays,'day').format('YYYYMMDD');
    const klineEnd = dayjs().format('YYYYMMDD');
    let klineCount = 0;
    if (!KLINE_SYNC_LEGACY) console.log('[cron] 站点自抓 K 线已停用，K 线由本机直传写入');
    for (let i = 0; KLINE_SYNC_LEGACY && i < codes.length; i++) {
      try {
        let klines = await emKline.getDailyKline(codes[i], klineStart, klineEnd);
        // 东方财富失败则回退到腾讯+计算换手率
        if (!klines || klines.length === 0) {
          const info = await dbGet('SELECT circ_mv FROM stock_info WHERE code = ?', [codes[i]]);
          const tqKlines = await tq.getDailyKline(codes[i], 
            dayjs(klineStart).format('YYYY-MM-DD'), 
            dayjs(klineEnd).format('YYYY-MM-DD')
          );
          if (tqKlines && tqKlines.length > 0) {
            klines = tqKlines.map(k => {
              let turnover = null;
              if (info && info.circ_mv && info.circ_mv > 0 && k.close > 0 && k.volume > 0) {
                turnover = Math.round((k.volume * 100 * k.close / (info.circ_mv * 1e8) * 100) * 100) / 100;
              }
              return { ...k, turnover };
            });
          }
        }
        if (klines && klines.length > 0) {
          for (let j = 0; j < klines.length; j += 200) {
            await dbBatch(klines.slice(j, j+200).map(k => ({ sql: `INSERT OR REPLACE INTO daily_kline (code,trade_date,open,close,high,low,volume,amount,amplitude,pct_chg,chg,turnover) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, args: [k.code, k.trade_date, k.open, k.close, k.high, k.low, k.volume, k.amount, k.amplitude, k.pct_chg, k.chg, k.turnover] })));
          }
          klineCount += klines.length;
        }
      } catch(e) {}
      await tq.sleep(mode === 'full' ? 120 : 60);
    }
    console.log(`[cron] K线更新: ${klineCount}条`);

    if (mode === 'full') {
      // 全量同步才重算技术指标、评分
      // 3. 计算技术指标
      const allCodeRows = await dbAll('SELECT DISTINCT code FROM daily_kline');
      const allCodes = allCodeRows.map(r => r.code);
      let indCount = 0;
      for (let i = 0; i < allCodes.length; i++) {
        const ks = await dbAll('SELECT trade_date,close,high,low,volume FROM daily_kline WHERE code = ? ORDER BY trade_date ASC', [allCodes[i]]);
        if (ks.length < 25) continue;
        const inds = calcAllIndicators(ks);
        const validInds = inds.filter(r => r.ma5 !== null);
        for (let j = 0; j < validInds.length; j += 200) {
          await dbBatch(validInds.slice(j, j+200).map(r => ({ sql: `INSERT OR REPLACE INTO technical_indicators (code,trade_date,ma5,ma10,ma20,ma60,ma120,ma250,vol_ma5,vol_ma20,macd_dif,macd_dea,macd_bar,rsi6,rsi14,kdj_k,kdj_d,kdj_j,boll_upper,boll_mid,boll_lower) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, args: [allCodes[i], r.trade_date, r.ma5, r.ma10, r.ma20, r.ma60, r.ma120, r.ma250, r.vol_ma5, r.vol_ma20, r.macd_dif, r.macd_dea, r.macd_bar, r.rsi6, r.rsi14, r.kdj_k, r.kdj_d, r.kdj_j, r.boll_upper, r.boll_mid, r.boll_lower] })));
        }
        indCount++;
      }
      console.log(`[cron] 技术指标: ${indCount}支`);

      // 4. 评分（syncFinance=true：仅对缺少财务数据的股票拉取，已有数据的不重复拉）
      if (!legacyScoringDisabled) {
        await scoreAllStocks(true, currentSettings);
        console.log('[cron] 评分完成');
      }

    } else {
      // 增量同步：只更新行情+K线+快速评分（不重算指标和拥挤度）
      console.log('[cron] 增量模式：跳过技术指标/拥挤度重算');
      if (!legacyScoringDisabled) {
        await scoreAllStocks(false, currentSettings);
        console.log('[cron] 快速评分完成');
      }
    }

    console.log(`[cron] ✅ ${mode === 'full' ? '全量' : '增量'}同步完成`);
  } catch(e) {
    console.error('[cron] 同步失败:', e.message);
  } finally {
    syncRunning = false;
  }
}

module.exports = app;
if (require.main === module) startServer();

function startServer() {
// 周一凌晨00:30(北京时间)更新股票池 = UTC周日16:30
cron.schedule('30 16 * * 0', async () => {
  console.log('[cron] 周一00:30(北京时间)，开始更新股票池...');
  try { const r = await stockPool.updateStockPool(200); console.log('[cron] 股票池更新完成:', r); } catch(e) { console.log('[cron] 股票池更新失败:', e.message); }
}, { timezone: 'UTC' });

// 每月1号凌晨00:00(北京时间)更新动态Universe = UTC上月最后一天16:00
cron.schedule('0 16 28-31 * *', async () => {
  // 取每月最后一天的UTC16:00 = 北京时间次月1号00:00
  const tomorrow = new Date();
  tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
  if (tomorrow.getUTCDate() === 1) {
    console.log('[cron] 月初，开始更新动态Universe...');
    try {
      const r = await stockPool.updateUniverse();
      console.log('[cron] Universe更新完成:', r);
      // Universe更新后立即刷新股票池
      const r2 = await stockPool.updateStockPool(200);
      console.log('[cron] 股票池刷新完成:', r2);
    } catch(e) { console.log('[cron] Universe更新失败:', e.message); }
  }
}, { timezone: 'UTC' });

// 工作日盘中增量同步（北京时间：10:00开盘、11:30午盘、14:00下午盘）
// 注意：cron使用UTC时间，北京时间 = UTC+8
// 增量同步：快速行情+K线+评分（不重算指标和拥挤度）
cron.schedule('0 2 * * 1-5', () => runAutoSync('incremental'), { timezone: 'UTC' });   // UTC 02:00 = 北京10:00
cron.schedule('30 3 * * 1-5', () => runAutoSync('incremental'), { timezone: 'UTC' });  // UTC 03:30 = 北京11:30
cron.schedule('0 6 * * 1-5', () => runAutoSync('incremental'), { timezone: 'UTC' });   // UTC 06:00 = 北京14:00

// 收盘后全量同步（北京时间15:30）= UTC 07:30
// 改为分步同步：先拉K线，后续指标/评分/拥挤度由GitHub Actions轮询触发
cron.schedule('30 7 * * 1-5', async () => {
  console.log('[cron] 收盘后同步：K线+行情+评分...');
  await runAutoSync('incremental');
}, { timezone: 'UTC' });

// 防休眠：每10分钟自ping，保持Render免费版不进入休眠
// 这样工作日盘中cron任务才能按时触发
setInterval(async () => {
  try {
    const http = require('http');
    const port = process.env.PORT || 3001;
    http.get(`http://127.0.0.1:${port}/api/version`, (res) => {
      res.resume();
    }).on('error', () => {});
  } catch(e) {}
}, 10 * 60 * 1000);

// ========== 启动 ==========
const PORT = process.env.PORT || 3001;

async function ensureSeedData() {
  try {
    const row = await dbGet('SELECT COUNT(*) as c FROM stock_info');
    if (row.c >= 50) console.log(`[init] 数据库就绪：${row.c} 支股票`);
    else console.log(`[init] ⚠️ 数据库仅 ${row.c} 支股票，数据较少`);
  } catch(e) { console.log('[init] 数据库检查失败:', e.message); }
}

app.listen(PORT, '0.0.0.0', async () => {
  console.log('═══════════════════════════════════════');
  console.log('  🥃 仓位满上 Top Up  服务已启动');
  console.log('  API地址: http://0.0.0.0:' + PORT);
  console.log('  时间: ' + dayjs().format('YYYY-MM-DD HH:mm:ss'));
  console.log('  数据库: ' + (usePostgres ? 'Supabase/PostgreSQL' : (useTurso ? 'Turso云数据库' : '本地SQLite')));
  console.log('  boot_id: ' + BOOT_ID);
  console.log('═══════════════════════════════════════');
  
  scheduleJobs();
  try { await dbIsReady(); } catch(e) { console.log('[init] 数据库初始化等待失败:', e.message); }
  try { await ensureAuthSchema(); console.log('[init] 认证表就绪'); } catch(e) { console.log('[init] 认证表初始化失败:', e.message); }

  try { await ds.waitReady(); console.log(`[init] 📡 数据源: ${ds.getSource().label} (${ds.getSource().name})`); } catch(e) { console.log('[init] 数据源初始化失败:', e.message); }

  // 加载设置
  try { userSettings = await loadSettings(); console.log('[init] 设置已加载'); } catch(e) { console.log('[init] 设置加载失败:', e.message); }

  await ensureSeedData();

  // 初始化动态Universe（如果数据库中为空）
  try {
    const uniRow = await dbGet('SELECT COUNT(*) as c FROM stock_universe WHERE in_universe=1');
    if (uniRow.c < 100) {
      console.log('[init] 动态Universe为空，开始从全市场拉取...');
      const r = await stockPool.updateUniverse();
      console.log(`[init] Universe更新完成: ${r.total}只`);
    } else {
      console.log(`[init] Universe已有 ${uniRow.c} 只`);
    }
  } catch(e) { console.log('[init] Universe初始化失败:', e.message); }

  // 初始化股票池
  try {
    const poolCountRow = await dbGet('SELECT COUNT(*) as c FROM stock_pool WHERE in_pool=1');
    const lastUpdateRow = await dbGet('SELECT MAX(updated_at) as t FROM stock_pool');
    const needUpdate = poolCountRow.c < 100 || !lastUpdateRow.t || dayjs().diff(dayjs(lastUpdateRow.t), 'day') >= 7;
    if (needUpdate) {
      console.log('[init] 股票池为空或过期，开始更新股票池...');
      const r = await stockPool.updateStockPool(200);
      console.log(`[init] 股票池更新完成: ${r.total}只`);
    } else { console.log(`[init] 股票池已有 ${poolCountRow.c} 只，跳过更新`); }
  } catch(e) { console.log('[init] 股票池初始化失败:', e.message); }

  // 后台尝试更新行情（轻量级，只拉行情+增量K线，不跑全量评分）
  (async () => {
    try {
      console.log('[init] 后台尝试更新行情...');
      let codes = await stockPool.getPoolCodes();
      if (codes.length === 0) { const infoRows = await dbAll('SELECT code FROM stock_info'); codes = infoRows.map(r => r.code).filter(c => /^\d{6}$/.test(c)); }
      if (codes.length === 0) throw new Error('无股票代码');
      const quotes = await Promise.race([
        tq.getQuickStockList(codes.slice(0, 100)),
        new Promise((_, rej) => setTimeout(() => rej(new Error('行情拉取超时(20s)')), 20000)),
      ]);
      const nowStr = dayjs().format('YYYY-MM-DD HH:mm:ss');
      const today = dayjs().format('YYYYMMDD');
      const infoData = quotes.filter(s=>s.code && s.name).map(q => ({code:String(q.code).replace(/^(sh|sz|bj)/,''),name:q.name,market:q.market||(String(q.code).startsWith('6')?'SH':'SZ'),is_st:q.is_st||(q.name&&q.name.includes('ST')?1:0),total_mv:q.total_mv,circ_mv:q.circ_mv}));
      await dbBatch(infoData.map(r => ({ sql: `INSERT OR REPLACE INTO stock_info (code,name,market,is_st,total_mv,circ_mv,updated_at) VALUES (?,?,?,?,?,?,?)`, args: [r.code, r.name, r.market, r.is_st, r.total_mv, r.circ_mv, nowStr] })));
      const valData = quotes.filter(q => q.code && q.pe != null).map(q => ({ code: String(q.code).replace(/^(sh|sz|bj)/,''), today, pe: q.pe }));
      await dbBatch(valData.map(r => ({ sql: `INSERT OR REPLACE INTO valuation (code,trade_date,pe) VALUES (?,?,?)`, args: [r.code, r.today, r.pe] })));
      console.log(`[init] 行情更新完成: ${quotes.length} 支`);

      // 只在评分数据完全缺失时做快速评分（不拉财务，不算拥挤度）
      if (legacyScoringDisabled) return;
      const scoredRow = await dbGet('SELECT COUNT(DISTINCT code) as c FROM stock_score');
      if (scoredRow.c === 0) {
        console.log('[init] 无评分数据，快速评分中...');
        await scoreAllStocks(false, userSettings);
        console.log('[init] 快速评分完成');
      } else {
        console.log(`[init] 已有 ${scoredRow.c} 只评分数据，跳过`);
      }
    } catch(e) { console.log('[init] 行情/评分更新跳过(可能API受限):', e.message); }
  })();
});// v1.6.9 build trigger
}
