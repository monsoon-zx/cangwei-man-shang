/**
 * 期权交易模块
 * 基于Binance平台的加密货币期权策略系统
 * 
 * 模块结构:
 * - pricing.js: Black-Scholes定价引擎 + Greeks计算
 * - binanceOptions.js: Binance 公开期权行情
 * - strategies.js: AK策略体系信号(Gamma Explosion/Covered Call/Protective Put等)
 * - calculator.js: 期权组合盈亏计算器
 * - backtest.js: 策略历史回测
 * - marketData.js: Binance历史K线数据获取
 */

const pricing = require('./pricing');
const binanceOptions = require('./binanceOptions');
const strategies = require('./strategies');
const calculator = require('./calculator');
const backtest = require('./backtest');
const marketData = require('./marketData');

module.exports = { pricing, binanceOptions, strategies, calculator, backtest, marketData };
