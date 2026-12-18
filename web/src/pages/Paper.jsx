import React, { useEffect, useState } from 'react';
import {
  Alert, Button, Card, Col, Collapse, Empty, Row, Segmented, Space, Table, Tag, Tooltip, Typography,
} from 'antd';
import {
  ReloadOutlined, RiseOutlined, FallOutlined, ClockCircleOutlined, WalletOutlined, InfoCircleOutlined,
} from '@ant-design/icons';
import ReactECharts from 'echarts-for-react';
import { useNavigate, useParams } from 'react-router-dom';
import { getPaper } from '../api';
import { useIsMobile } from '../utils/useIsMobile';

const { Text } = Typography;

// ---------- 格式化 ----------
// 涨红跌绿（A 股口径），零值为中性灰。
const UP = 'var(--up)';
const DOWN = 'var(--down)';
const NEUTRAL = 'var(--fg-muted)';

const moneyFormat = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const money = value => (value == null || Number.isNaN(value) ? '—' : moneyFormat.format(value));
const moneyShort = value => {
  if (value == null || Number.isNaN(value)) return '—';
  const abs = Math.abs(value);
  if (abs >= 1e8) return `${(value / 1e8).toFixed(2)}亿`;
  if (abs >= 1e4) return `${(value / 1e4).toFixed(2)}万`;
  return value.toFixed(2);
};
const pct = (value, digits = 2, signed = false) => {
  if (value == null || Number.isNaN(value)) return '—';
  const text = Math.abs(value).toFixed(digits);
  if (!signed) return `${value < 0 ? '-' : ''}${text}%`;
  if (value > 0) return `+${text}%`;
  if (value < 0) return `-${text}%`;
  return `${text}%`;
};
const tone = value => (value == null || value === 0 ? NEUTRAL : value > 0 ? UP : DOWN);

const mono = { fontFamily: 'var(--font-mono)', fontVariantNumeric: 'tabular-nums' };

// 「截至」时间戳统一成 YYYY-MM-DD HH:mm:ss。
// A 股的 asOf 是交易日（2026-12-10），保持原样；
// 加密的 asOf 是 ISO 串（2026-12-11T12:05:16+08:00），直接显示太难读。
// 无时区的串按本地时间解析（替换掉空格），带 Z/+08:00 的交给 Date 换算。
const fmtAsOf = value => {
  if (value == null) return null;
  const s = String(value).trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return s;
  if (!/[Zz]$|[+-]\d{2}:?\d{2}$/.test(s)) {
    return `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6] || '00'}`;
  }
  const d = new Date(s.replace(' ', 'T'));
  if (Number.isNaN(d.getTime())) return s;
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

const ratingMeta = {
  Buy: { label: '买入', color: UP, bg: 'var(--up-soft)' },
  Watch: { label: '关注', color: 'var(--warn-text)', bg: 'var(--warn-soft)' },
  Hold: { label: '持有', color: 'var(--accent)', bg: 'var(--accent-soft)' },
  Sell: { label: '减仓', color: DOWN, bg: 'var(--down-soft)' },
};
const sideMeta = {
  buy: { label: '买入', color: UP, bg: 'var(--up-soft)' },
  sell: { label: '卖出', color: DOWN, bg: 'var(--down-soft)' },
  long: { label: '做多', color: UP, bg: 'var(--up-soft)' },
  short: { label: '做空', color: DOWN, bg: 'var(--down-soft)' },
};

function Pill({ meta, children }) {
  if (!meta) return null;
  return (
    <span style={{
      display: 'inline-block', padding: '1px 8px', borderRadius: 20, fontSize: 11, fontWeight: 600,
      color: meta.color, background: meta.bg, lineHeight: '18px', whiteSpace: 'nowrap',
    }}>{children ?? meta.label}</span>
  );
}

// 加密成交记录以「一笔交易」为行（开仓→平仓一个回合），行内可展开看开仓 / 平仓两条腿。
const EXIT_REASON = { trail: '移动止损', stop: '固定止损', timeout: '超时退出' };
const exitReason = v => (v == null || v === '' ? '—' : (EXIT_REASON[String(v).toLowerCase()] ?? String(v)));

// 时间串 "2026-12-17 00:00:00" → "12-17 00:00"（行内短格式）/ "2026-12-17 00:00"（展开详情）
const fmtShort = v => (v ? String(v).replace('T', ' ').slice(5, 16) : '—');
const fmtFull = v => (v ? String(v).replace('T', ' ').slice(0, 16) : '—');

// 持仓时长：不足 1 天按小时，超过按「X天Y小时」。
function holdText(openedAt, closedAt) {
  if (!openedAt || !closedAt) return null;
  const a = new Date(String(openedAt).replace(' ', 'T')).getTime();
  const b = new Date(String(closedAt).replace(' ', 'T')).getTime();
  if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) return null;
  const mins = Math.round((b - a) / 60000);
  const days = Math.floor(mins / 1440);
  const hours = Math.floor((mins % 1440) / 60);
  const rest = mins % 60;
  if (days >= 1) return hours ? `${days}天${hours}小时` : `${days}天`;
  if (hours >= 1) return rest ? `${hours}小时${rest}分` : `${hours}小时`;
  return `${rest}分钟`;
}

// ---------- 顶部资产条 ----------
function HeroStat({ label, value, suffix, color, hint }) {
  return (
    <div style={{ minWidth: 88 }}>
      <div style={{ fontSize: 11, color: 'var(--fg-muted)', fontWeight: 500, marginBottom: 3 }}>{label}</div>
      <div style={{ ...mono, fontSize: 15, fontWeight: 700, color: color || 'var(--fg)', whiteSpace: 'nowrap' }}>
        {value}{suffix ? <span style={{ fontSize: 11, fontWeight: 500, color: 'var(--fg-muted)', marginLeft: 3 }}>{suffix}</span> : null}
      </div>
      {hint ? <div style={{ fontSize: 10, color: 'var(--fg-faint)', marginTop: 2 }}>{hint}</div> : null}
    </div>
  );
}

function PositionBar({ investedPct, cashPct }) {
  const safeInvested = Math.max(0, Math.min(100, investedPct ?? 0));
  return (
    <div>
      <div style={{ display: 'flex', height: 8, borderRadius: 100, overflow: 'hidden', background: 'var(--bg-hover)' }}>
        <div style={{ width: `${safeInvested}%`, background: 'linear-gradient(90deg, #0052FF, #4D7CFF)' }} />
        <div style={{ flex: 1, background: 'repeating-linear-gradient(45deg, #E2E8F0, #E2E8F0 4px, #EEF2F7 4px, #EEF2F7 8px)' }} />
      </div>
      <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 5, fontSize: 10, color: 'var(--fg-muted)' }}>
        <span>持仓 {pct(safeInvested, 2)}</span>
        <span>现金 {pct(cashPct ?? 100 - safeInvested, 2)}</span>
      </div>
    </div>
  );
}

function HeroCard({ data, isMobile }) {
  const isNav = data.nav != null && data.equity == null;
  const metrics = data.metrics;
  const curve = data.curve || [];
  const rangeReturn = curve.length > 1 && curve[0].value > 0
    ? (curve.at(-1).value / curve[0].value - 1) * 100 : null;

  const primaryLabel = isNav ? '净值倍数' : '总资产';
  const primaryValue = isNav ? (data.nav ?? 0).toFixed(2) : money(data.equity);
  const primarySuffix = isNav ? '×' : (data.currency || 'CNY');

  const cumulative = isNav ? rangeReturn : metrics?.totalRetPct;
  const cumTone = tone(cumulative);

  const investedPct = metrics?.positionRatioPct
    ?? (data.positions?.length
      ? data.positions.reduce((sum, p) => sum + (p.weightPct ?? 0), 0) : 0);
  const cashPct = metrics?.cashRatioPct ?? (100 - investedPct);
  const positionCount = data.positions?.length ?? 0;
  const positionValue = data.positions?.reduce((sum, p) => sum + (p.marketValue ?? 0), 0) ?? null;
  // 加密持仓的名义敞口合计（简报按预设本金换算，缺字段时为 null）
  const notionalTotal = positionCount
    ? data.positions.reduce((sum, p) => sum + (p.notionalUsd ?? 0), 0) || null
    : null;
  const tradeCount = data.trades?.length ?? 0;

  return (
    <Card styles={{ body: { padding: 0 } }} style={{ overflow: 'hidden' }}>
      <div style={{
        padding: isMobile ? '16px 18px' : '20px 24px',
        background: 'linear-gradient(135deg, rgba(0,82,255,0.05) 0%, rgba(0,82,255,0.01) 45%, rgba(255,255,255,0) 100%)',
        display: 'flex', flexWrap: 'wrap', gap: isMobile ? 16 : 28, justifyContent: 'space-between', alignItems: 'flex-start',
      }}>
        <div style={{ minWidth: 200 }}>
          <div style={{ fontSize: 11, color: 'var(--fg-muted)', fontWeight: 500, letterSpacing: '0.04em' }}>{primaryLabel}</div>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, marginTop: 2 }}>
            <span style={{ ...mono, fontSize: isMobile ? 26 : 32, fontWeight: 700, color: 'var(--fg)', letterSpacing: '-0.02em' }}>
              {primaryValue}
            </span>
            <span style={{ fontSize: 12, color: 'var(--fg-muted)', fontWeight: 500 }}>{primarySuffix}</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6 }}>
            <span style={{ ...mono, fontSize: 14, fontWeight: 700, color: cumTone }}>
              {cumulative == null ? '—' : (cumulative > 0 ? <RiseOutlined style={{ marginRight: 3 }} /> : cumulative < 0 ? <FallOutlined style={{ marginRight: 3 }} /> : null)}
              {pct(cumulative, 2, true)}
            </span>
            <Text type="secondary" style={{ fontSize: 11 }}>{isNav ? '区间收益' : '累计收益'}</Text>
          </div>
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: isMobile ? 16 : 26, alignItems: 'flex-start', flex: 1, justifyContent: 'flex-end' }}>
          {isNav ? (
            <>
              <HeroStat label="当前回撤" value={pct(data.drawdownPct, 2)} color={data.drawdownPct ? 'var(--warn-text)' : 'var(--fg)'} hint={data.drawdownLabel} />
              <HeroStat
                label="展示权益"
                value={data.account?.equityUsd == null ? '—' : money(data.account.equityUsd)}
                suffix={data.account?.equityUsd == null ? '' : 'USDT'}
                hint={data.account?.assumedCapitalUsd == null
                  ? undefined
                  : `本金 ${moneyShort(data.account.assumedCapitalUsd)} × 净值 ${(data.nav ?? 0).toFixed(2)}×`}
              />
              <HeroStat
                label="持仓"
                value={`${positionCount} 个`}
                hint={notionalTotal == null ? '当前空仓' : `名义 ${moneyShort(notionalTotal)}U`}
              />
              <HeroStat label="成交记录" value={`${tradeCount} 笔`} hint="已平仓回合 · 点开看开仓/平仓" />
            </>
          ) : (
            <>
              <HeroStat label="现金" value={moneyShort(data.cash)} suffix={data.currency} hint={data.cash != null && data.equity ? pct((data.cash / data.equity) * 100, 2) : undefined} />
              <HeroStat label="持仓市值" value={positionValue == null ? '—' : moneyShort(positionValue)} suffix={positionValue == null ? '' : data.currency} hint={`${positionCount} 只`} />
              <HeroStat label="当前回撤" value={pct(data.drawdownPct, 2)} color={data.drawdownPct ? 'var(--warn-text)' : 'var(--fg)'} hint={metrics ? `峰值 ${moneyShort(metrics.peakEquity)}` : undefined} />
              <div style={{ minWidth: isMobile ? '100%' : 150 }}>
                <div style={{ fontSize: 11, color: 'var(--fg-muted)', fontWeight: 500, marginBottom: 5 }}>仓位</div>
                <PositionBar investedPct={investedPct} cashPct={cashPct} />
              </div>
            </>
          )}
        </div>
      </div>
    </Card>
  );
}

// ---------- 待成交委托 ----------
function PendingCard({ pending, isMobile }) {
  const items = pending?.items ?? [];
  if (!items.length) {
    return (
      <Card
        title={<Space size={6}><ClockCircleOutlined style={{ color: 'var(--fg-muted)' }} />待成交委托</Space>}
        styles={{ body: { padding: '18px 18px 14px' } }}
      >
        <div style={{ textAlign: 'center', padding: '10px 0' }}>
          <div style={{ fontSize: 13, color: 'var(--fg-secondary)', fontWeight: 500 }}>当前没有待成交委托</div>
          <div style={{ fontSize: 11, color: 'var(--fg-muted)', marginTop: 4 }}>
            信号日收盘后选出的标的会在次日开盘执行，届时出现在这里。
          </div>
        </div>
      </Card>
    );
  }

  const totalAmount = items.reduce((sum, item) => sum + (item.targetAmount ?? 0), 0);
  const totalWeight = items.reduce((sum, item) => sum + (item.weightPct ?? 0), 0);

  // 移动端：赛道/单独金额列都放不下 —— 权重与金额合并到右侧一列，保证「买多少」始终可见，
  // 不用横向滑动表格。
  const columns = isMobile ? [
    {
      title: '标的', dataIndex: 'code', width: 116,
      render: (code, row) => (
        <div>
          <div style={{ ...mono, fontWeight: 700, fontSize: 13 }}>{code}</div>
          <div style={{ fontSize: 11, color: 'var(--fg-muted)' }}>{row.name ?? '—'}</div>
        </div>
      ),
    },
    {
      title: '评分', dataIndex: 'score', width: 62, align: 'center',
      render: v => v == null ? '—' : (
        <span style={{ ...mono, fontWeight: 700, fontSize: 13, color: v >= 80 ? UP : v >= 65 ? 'var(--warn-text)' : 'var(--fg-secondary)' }}>{v.toFixed(2)}</span>
      ),
    },
    { title: '评级', dataIndex: 'rating', width: 64, render: v => <Pill meta={ratingMeta[v]} /> },
    {
      title: '建仓', dataIndex: 'targetAmount', align: 'right',
      render: (v, row) => (
        <div>
          <div style={{ ...mono, fontSize: 12, fontWeight: 600 }}>{v == null ? '—' : money(v)}</div>
          <div style={{ ...mono, fontSize: 10, color: 'var(--fg-muted)' }}>{row.weightPct == null ? '' : pct(row.weightPct, 2)}</div>
        </div>
      ),
    },
  ] : [
    {
      title: '标的', dataIndex: 'code', width: 150,
      render: (code, row) => (
        <div>
          <div style={{ ...mono, fontWeight: 700, fontSize: 13 }}>{code}</div>
          <div style={{ fontSize: 11, color: 'var(--fg-muted)' }}>{row.name ?? '—'}</div>
        </div>
      ),
    },
    { title: '赛道', dataIndex: 'track', align: 'center', render: v => v ? <Tag style={{ background: 'var(--bg-hover)', color: 'var(--fg-secondary)' }}>{v}</Tag> : '—' },
    {
      title: '评分', dataIndex: 'score', width: 96, align: 'center',
      render: v => v == null ? '—' : (
        <Space size={4}>
          <span style={{ ...mono, fontWeight: 700, fontSize: 13, color: v >= 80 ? UP : v >= 65 ? 'var(--warn-text)' : 'var(--fg-secondary)' }}>{v.toFixed(2)}</span>
        </Space>
      ),
    },
    { title: '评级', dataIndex: 'rating', width: 74, render: v => <Pill meta={ratingMeta[v]} /> },
    {
      title: '目标权重', dataIndex: 'weightPct', width: 118, align: 'right',
      render: v => v == null ? '—' : (
        <div style={{ minWidth: 68 }}>
          <div style={{ height: 4, borderRadius: 100, background: 'var(--bg-hover)', overflow: 'hidden', marginBottom: 3 }}>
            <div style={{ width: `${Math.min(100, v * 4)}%`, height: '100%', background: '#0052FF', borderRadius: 100 }} />
          </div>
          <span style={{ ...mono, fontSize: 12, fontWeight: 600 }}>{pct(v, 2)}</span>
        </div>
      ),
    },
    {
      title: '预计金额', dataIndex: 'targetAmount', width: 110, align: 'right',
      render: v => <span style={{ ...mono, fontSize: 12, color: 'var(--fg-secondary)' }}>{v == null ? '—' : money(v)}</span>,
    },
  ];

  return (
    <Card
      title={
        <Space size={8} wrap>
          <ClockCircleOutlined style={{ color: 'var(--accent)' }} />
          <span>待成交委托</span>
          <Tag style={{ background: 'var(--accent-soft)', color: 'var(--accent)', fontWeight: 600 }}>
            {pending.signalDate ? `${pending.signalDate} 信号` : '待执行'} · {pending.executeOn || '次日开盘'}执行
          </Tag>
        </Space>
      }
      extra={!isMobile && (
        <Space size={12} style={{ fontSize: 11 }}>
          <span style={{ color: 'var(--fg-muted)' }}>合计 <b style={{ ...mono, color: 'var(--fg)' }}>{items.length}</b> 只</span>
          <span style={{ color: 'var(--fg-muted)' }}>目标仓位 <b style={{ ...mono, color: 'var(--accent)' }}>{pct(totalWeight, 2)}</b></span>
          <span style={{ color: 'var(--fg-muted)' }}>预计投入 <b style={{ ...mono, color: 'var(--fg)' }}>{money(totalAmount)}</b></span>
        </Space>
      )}
      styles={{ body: { padding: 0 } }}
      style={{ borderColor: 'rgba(0,82,255,0.22)' }}
    >
      <Table
        size="small" rowKey="code" dataSource={items} columns={columns} pagination={false}
      />
      {isMobile && (
        <div style={{
          display: 'flex', justifyContent: 'space-between', gap: 8, padding: '9px 12px',
          borderTop: '1px solid var(--border)', fontSize: 11, color: 'var(--fg-muted)',
        }}>
          <span>合计 <b style={{ ...mono, color: 'var(--fg)' }}>{items.length}</b> 只</span>
          <span>目标仓位 <b style={{ ...mono, color: 'var(--accent)' }}>{pct(totalWeight, 2)}</b></span>
          <span>预计投入 <b style={{ ...mono, color: 'var(--fg)' }}>{money(totalAmount)}</b></span>
        </div>
      )}
      <div style={{ padding: '8px 12px', fontSize: 11, color: 'var(--fg-muted)', borderTop: '1px solid var(--border)' }}>
        信号日收盘后用当日快照选出，次日开盘按开盘价成交；成交后转入持仓明细。
      </div>
    </Card>
  );
}

// ---------- 净值曲线 ----------
function EquityChart({ data, isMobile }) {
  const curve = data.curve || [];
  const isNav = data.nav != null && data.equity == null;

  if (curve.length < 2) {
    const base = curve.at(-1);
    return (
      <div style={{ textAlign: 'center', padding: '34px 16px' }}>
        <div style={{ ...mono, fontSize: 24, fontWeight: 700, color: 'var(--fg)' }}>
          {base ? (isNav ? `${base.value.toFixed(2)} ×` : `¥ ${money(base.value)}`) : '—'}
        </div>
        <div style={{ fontSize: 12, color: 'var(--fg-secondary)', marginTop: 6, fontWeight: 500 }}>
          {base ? `起点 ${base.date}` : '暂无净值数据'}
        </div>
        <div style={{ fontSize: 11, color: 'var(--fg-muted)', marginTop: 4, maxWidth: 360, margin: '4px auto 0', lineHeight: 1.6 }}>
          净值曲线自首个成交日起逐日记录。当前账户尚无成交，只有一个起点，曲线在明天开盘建仓后开始延伸。
        </div>
      </div>
    );
  }

  const dates = curve.map(point => point.date);
  const values = curve.map(point => point.value);
  let peak = -Infinity;
  const drawdowns = curve.map(point => {
    peak = Math.max(peak, point.value);
    return Number((Math.min(0, point.value / peak - 1) * 100).toFixed(3));
  });
  const minDrawdown = Math.min(-1, Math.floor(Math.min(...drawdowns) * 1.08));
  const byDate = new Map(curve.map(point => [point.date, point]));

  const option = {
    animationDuration: 420,
    grid: { left: isMobile ? 8 : 12, right: isMobile ? 8 : 12, top: 30, bottom: 8, containLabel: true },
    legend: {
      right: 0, top: 0, itemWidth: 10, itemHeight: 8, itemGap: 14,
      textStyle: { color: '#8E8E93', fontSize: 11 },
    },
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'line', lineStyle: { color: '#CBD5E1', type: 'dashed' } },
      backgroundColor: 'rgba(255,255,255,0.98)',
      borderColor: '#E8E8ED', borderWidth: 1, padding: [8, 12],
      extraCssText: 'box-shadow: 0 8px 24px rgba(0,0,0,0.08); border-radius: 10px;',
      textStyle: { color: '#1A1A1E', fontSize: 12 },
      formatter: params => {
        const date = params?.[0]?.axisValueLabel ?? params?.[0]?.name;
        const point = byDate.get(date);
        if (!point) return date;
        const row = (label, value, color) => `<div style="display:flex;justify-content:space-between;gap:18px;line-height:20px;font-size:12px">
          <span style="color:#8E8E93">${label}</span>
          <span style="font-family:var(--font-mono);font-weight:600;color:${color || '#1A1A1E'}">${value}</span></div>`;
        return `<div style="font-weight:600;margin-bottom:4px;font-size:12px">${date}</div>`
          + row(isNav ? '净值' : '权益', isNav ? `${point.value.toFixed(2)} ×` : money(point.value))
          + (point.retPct != null ? row('累计收益', pct(point.retPct, 2, true), tone(point.retPct)) : '')
          + (point.nPositions != null ? row('持仓数', `${point.nPositions} 只`) : '')
          + (point.turnoverPct != null ? row('换手', pct(point.turnoverPct, 2)) : '')
          + (point.cost != null ? row('成本', money(point.cost)) : '')
          + row('回撤', pct(drawdowns[dates.indexOf(date)], 2), 'var(--warn-text)');
      },
    },
    xAxis: {
      type: 'category', data: dates, boundaryGap: false,
      axisLine: { lineStyle: { color: '#E8E8ED' } },
      axisTick: { show: false },
      axisLabel: { color: '#8E8E93', fontSize: 10, hideOverlap: true, margin: 10 },
    },
    yAxis: [
      {
        type: 'value', scale: true,
        axisLabel: { color: '#8E8E93', fontSize: 10, formatter: value => (isNav ? value.toFixed(2) : moneyShort(value)) },
        splitLine: { lineStyle: { color: '#F1F5F9' } },
      },
      {
        type: 'value', max: 0, min: minDrawdown, splitNumber: 2,
        axisLabel: { color: '#CBA6A6', fontSize: 10, formatter: value => `${value === 0 ? 0 : value.toFixed(2)}%` },
        splitLine: { show: false },
      },
    ],
    series: [
      {
        name: isNav ? '净值' : '权益', type: 'line', data: values, smooth: false,
        symbol: 'circle', symbolSize: 5, showSymbol: curve.length <= 40,
        lineStyle: { width: 2.2, color: '#0052FF' },
        itemStyle: { color: '#0052FF', borderColor: '#fff', borderWidth: 1.5 },
        areaStyle: {
          color: {
            type: 'linear', x: 0, y: 0, x2: 0, y2: 1,
            colorStops: [
              { offset: 0, color: 'rgba(0,82,255,0.16)' },
              { offset: 1, color: 'rgba(0,82,255,0.00)' },
            ],
          },
        },
      },
      {
        name: '回撤', type: 'line', yAxisIndex: 1, data: drawdowns, smooth: false,
        symbol: 'none', lineStyle: { width: 1, color: 'rgba(239,68,68,0.45)', type: 'dashed' },
        // origin: 0 —— 面积只填「回撤曲线到零轴」这一条带；不设则会一路填到轴底，整张图发红
        areaStyle: { origin: 0, color: 'rgba(239,68,68,0.055)' },
      },
    ],
  };

  return <ReactECharts option={option} style={{ height: isMobile ? 240 : 288 }} notMerge lazyUpdate />;
}

// ---------- 风控 / 成本指标 ----------
function metricItems(data) {
  const m = data.metrics;
  if (m) {
    return [
      { label: '累计收益', value: pct(m.totalRetPct, 2, true), color: tone(m.totalRetPct) },
      { label: '年化收益', value: pct(m.annRetPct, 2, true), color: tone(m.annRetPct), hint: m.sampleThin ? '样本不足 20 日，外推噪声大' : '按已交易日外推' },
      { label: '最大回撤', value: pct(m.mddPct, 2), color: 'var(--warn-text)' },
      { label: '当前回撤', value: pct(m.currentDrawdownPct, 2), color: m.currentDrawdownPct > 0 ? 'var(--warn-text)' : NEUTRAL },
      { label: '年化波动', value: pct(m.volPct, 2) },
      { label: '夏普', value: m.sharpe.toFixed(2), hint: '无风险利率按 0' },
      { label: '月换手', value: pct(m.monthlyTurnoverPct, 2), hint: '稳态日均 ×21' },
      { label: '摩擦成本折年', value: pct(m.steadyCostAnnPct, 2), hint: `累计 ${money(m.totalCost)} 元` },
      { label: '平均仓位', value: pct(m.positionRatioPct, 2), hint: `平均 ${m.avgPositions.toFixed(2)} 只` },
      { label: '成交笔数', value: `${m.tradeCount} 笔`, hint: `已交易 ${m.days} 日` },
    ];
  }
  const curve = data.curve || [];
  if (curve.length < 2) return [];
  let peak = -Infinity, mdd = 0;
  curve.forEach(point => { peak = Math.max(peak, point.value); mdd = Math.min(mdd, point.value / peak - 1); });
  const first = curve[0].value, last = curve.at(-1).value;
  return [
    { label: '区间收益', value: pct((last / first - 1) * 100, 2, true), color: tone(last - first) },
    { label: '区间最大回撤', value: pct(Math.abs(mdd) * 100, 2), color: 'var(--warn-text)' },
    { label: '当前回撤', value: pct(data.drawdownPct, 2), color: data.drawdownPct ? 'var(--warn-text)' : NEUTRAL, hint: data.drawdownLabel },
    { label: '曲线点', value: `${curve.length} 个`, hint: `${curve[0].date} → ${curve.at(-1).date}` },
  ];
}

function MetricsCard({ data, isMobile, wide }) {
  const items = metricItems(data);
  if (!items.length) return null;
  const columns = isMobile ? 2 : wide ? 4 : 2;
  return (
    <Card title="风险与成本" styles={{ body: { padding: '10px 18px 14px' } }} style={{ height: '100%' }}>
      <div style={{ display: 'grid', gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`, columnGap: 16, rowGap: 10 }}>
        {items.map(item => (
          <div key={item.label} style={{ borderBottom: '1px dashed var(--bg-hover)', paddingBottom: 6 }} title={item.hint || ''}>
            <div style={{ fontSize: 10.5, color: 'var(--fg-muted)', whiteSpace: 'nowrap' }}>{item.label}</div>
            <div style={{ ...mono, fontSize: 14, fontWeight: 700, color: item.color || 'var(--fg)' }}>{item.value}</div>
            {item.hint ? <div style={{ fontSize: 9.5, color: 'var(--fg-faint)', lineHeight: 1.4 }}>{item.hint}</div> : null}
          </div>
        ))}
      </div>
    </Card>
  );
}

// ---------- 持仓 ----------
const positionColumnsFor = (isAshare, isMobile) => {
  if (!isAshare) {
    // 加密持仓：数量与金额按「预设本金 × 净值指数」换算，由服务端从简报透传
    const px = v => (v == null ? '—' : v >= 1000 ? v.toLocaleString('zh-CN', { maximumFractionDigits: 2 })
      : v.toFixed(2));
    const qtyText = v => (v == null ? '—' : v >= 1000 ? v.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
      : v.toFixed(2));
    const cols = [
      {
        title: '币种', dataIndex: 'symbol', width: 116, fixed: 'left',
        render: (v, row) => (
          <div>
            <div style={{ ...mono, fontWeight: 700, fontSize: 13 }}>{v}</div>
            <div style={{ fontSize: 11, color: 'var(--fg-muted)' }}>
              {[row.name, sideMeta[String(row.side || '').toLowerCase()]?.label].filter(Boolean).join(' · ') || '—'}
            </div>
          </div>
        ),
      },
      ...(isMobile ? [] : [
        { title: '方向', dataIndex: 'side', width: 64, render: v => <Pill meta={sideMeta[String(v || '').toLowerCase()]} /> },
        { title: '打法', dataIndex: 'pattern', width: 76, render: v => (v ? <Tag style={{ background: 'var(--bg-hover)', color: 'var(--fg-secondary)', margin: 0 }}>{v}</Tag> : '—') },
      ]),
      { title: '开仓价', dataIndex: 'entry', width: 100, align: 'right', render: v => <span style={{ ...mono, fontWeight: 600 }}>{px(v)}</span> },
      ...(isMobile ? [] : [
        { title: '止损价', dataIndex: 'stop', width: 100, align: 'right', render: v => <span style={{ ...mono, color: 'var(--fg-secondary)' }}>{px(v)}</span> },
      ]),
      { title: '数量', dataIndex: 'quantity', width: 96, align: 'right', render: v => <span style={mono}>{qtyText(v)}</span> },
      ...(isMobile ? [] : [
        { title: '止损距离', dataIndex: 'stopPct', width: 84, align: 'right', render: v => <span style={{ ...mono, color: 'var(--fg-secondary)' }}>{v == null ? '—' : pct(v, 2)}</span> },
        { title: '名义金额', dataIndex: 'notionalUsd', width: 100, align: 'right', render: v => <span style={mono}>{v == null ? '—' : money(v)}</span> },
      ]),
      {
        title: '浮盈', dataIndex: 'rNow', width: 76, align: 'right',
        render: v => <span style={{ ...mono, fontWeight: 700, color: tone(v) }}>{v == null ? '—' : `${v > 0 ? '+' : ''}${v.toFixed(2)}R`}</span>,
      },
      ...(isMobile ? [] : [
        { title: '开仓时间', dataIndex: 'openedAt', width: 128, render: v => <span style={{ ...mono, fontSize: 12, color: 'var(--fg-secondary)', whiteSpace: 'nowrap' }}>{fmtFull(v)}</span> },
      ]),
    ];
    return cols;
  }
  return [
    {
      title: '标的', dataIndex: 'code', width: 150, fixed: 'left',
      render: (code, row) => (
        <div>
          <div style={{ ...mono, fontWeight: 700, fontSize: 13 }}>{code}</div>
          <div style={{ fontSize: 11, color: 'var(--fg-muted)' }}>{row.name ?? '—'}</div>
        </div>
      ),
    },
    { title: '赛道', dataIndex: 'track', width: 110, render: v => v ? <Tag style={{ background: 'var(--bg-hover)', color: 'var(--fg-secondary)' }}>{v}</Tag> : '—' },
    { title: '股数', dataIndex: 'shares', width: 84, align: 'right', render: v => <span style={mono}>{v == null ? '—' : v.toLocaleString('zh-CN')}</span> },
    { title: '成本价', dataIndex: 'entryPrice', width: 90, align: 'right', render: v => <span style={{ ...mono, color: 'var(--fg-secondary)' }}>{v == null ? '—' : v.toFixed(2)}</span> },
    { title: '现价', dataIndex: 'lastPrice', width: 90, align: 'right', render: v => <span style={{ ...mono, fontWeight: 600 }}>{v == null ? '—' : v.toFixed(2)}</span> },
    { title: '市值', dataIndex: 'marketValue', width: 108, align: 'right', render: v => <span style={mono}>{v == null ? '—' : money(v)}</span> },
    {
      title: '盈亏', dataIndex: 'pnlAmount', width: 140, align: 'right',
      render: (v, row) => (
        <div>
          <div style={{ ...mono, fontWeight: 700, color: tone(v) }}>{v == null ? '—' : `${v > 0 ? '+' : ''}${money(v)}`}</div>
          <div style={{ ...mono, fontSize: 11, color: tone(row.pnlPct) }}>{pct(row.pnlPct, 2, true)}</div>
        </div>
      ),
    },
    {
      title: '权重', dataIndex: 'weightPct', width: isMobile ? 72 : 104, align: 'right',
      render: v => v == null ? '—' : (
        <div>
          {!isMobile && (
            <div style={{ height: 4, borderRadius: 100, background: 'var(--bg-hover)', overflow: 'hidden', marginBottom: 3 }}>
              <div style={{ width: `${Math.min(100, v * 2)}%`, height: '100%', background: '#0052FF', borderRadius: 100 }} />
            </div>
          )}
          <span style={{ ...mono, fontSize: 12 }}>{pct(v, 2)}</span>
        </div>
      ),
    },
    { title: '建仓日', dataIndex: 'entryDate', width: 98, render: v => <span style={{ fontSize: 11, color: 'var(--fg-muted)' }}>{v ?? '—'}</span> },
  ];
};

const tradeColumnsFor = (isAshare, isMobile) => {
  if (!isAshare) {
    const px = v => (v == null ? '—' : v >= 1000 ? v.toLocaleString('zh-CN', { maximumFractionDigits: 2 })
      : v.toFixed(2));
    const qtyText = v => (v == null ? '—' : v >= 1000 ? v.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
      : v.toFixed(2));
    return [
      {
        title: '币种', dataIndex: 'symbol', width: 96,
        render: v => <span style={{ ...mono, fontWeight: 700, fontSize: 13 }}>{v}</span>,
      },
      ...(isMobile ? [] : [
        { title: '方向', dataIndex: 'side', width: 62, render: v => <Pill meta={sideMeta[String(v || '').toLowerCase()]} /> },
        { title: '打法', dataIndex: 'pattern', width: 74, render: v => (v ? <Tag style={{ background: 'var(--bg-hover)', color: 'var(--fg-secondary)', margin: 0 }}>{v}</Tag> : '—') },
      ]),
      { title: '开仓价', dataIndex: 'entry', width: 88, align: 'right', render: v => <span style={{ ...mono, color: 'var(--fg-secondary)' }}>{px(v)}</span> },
      ...(isMobile ? [] : [
        { title: '平仓价', dataIndex: 'exit', width: 88, align: 'right', render: v => <span style={{ ...mono, fontWeight: 600 }}>{px(v)}</span> },
      ]),
      { title: '数量', dataIndex: 'quantity', width: 84, align: 'right', render: v => <span style={mono}>{qtyText(v)}</span> },
      ...(isMobile ? [] : [
        { title: '名义金额', dataIndex: 'notionalUsd', width: 88, align: 'right', render: v => <span style={mono}>{v == null ? '—' : money(v)}</span> },
      ]),
      {
        title: 'R', dataIndex: 'r', width: 52, align: 'right',
        render: v => <span style={{ ...mono, fontWeight: 700, color: tone(v) }}>{v == null ? '—' : `${v > 0 ? '+' : ''}${v.toFixed(2)}`}</span>,
      },
      ...(isMobile ? [] : [
        {
          title: '盈亏', dataIndex: 'pnlPct', width: 64, align: 'right',
          render: v => <span style={{ ...mono, color: tone(v) }}>{pct(v, 2, true)}</span>,
        },
        { title: '原因', dataIndex: 'reason', width: 76, render: v => <span style={{ fontSize: 11.5, color: 'var(--fg-secondary)' }}>{exitReason(v)}</span> },
        { title: '平仓时间', dataIndex: 'date', width: 118, render: v => <span style={{ ...mono, fontSize: 12, whiteSpace: 'nowrap' }}>{fmtFull(v)}</span> },
      ]),
    ];
  }
  return [
    { title: '日期', dataIndex: 'date', width: 100, render: v => <span style={{ ...mono, fontSize: 12 }}>{v}</span> },
    {
      title: '标的', dataIndex: 'code', width: 140,
      render: (code, row) => (<div><div style={{ ...mono, fontWeight: 700, fontSize: 13 }}>{code}</div><div style={{ fontSize: 11, color: 'var(--fg-muted)' }}>{row.name ?? '—'}</div></div>),
    },
    { title: '方向', dataIndex: 'side', width: 74, render: v => <Pill meta={sideMeta[String(v || '').toLowerCase()]} /> },
    { title: '股数', dataIndex: 'shares', width: 82, align: 'right', render: v => <span style={mono}>{v == null ? '—' : v.toLocaleString('zh-CN')}</span> },
    { title: '价格', dataIndex: 'price', width: 84, align: 'right', render: v => <span style={mono}>{v == null ? '—' : v.toFixed(2)}</span> },
    { title: '金额', dataIndex: 'amount', width: 108, align: 'right', render: v => <span style={mono}>{v == null ? '—' : money(v)}</span> },
    { title: '成本', dataIndex: 'cost', width: 82, align: 'right', render: v => <span style={{ ...mono, color: 'var(--fg-muted)' }}>{v == null ? '—' : money(v)}</span> },
    { title: '原因', dataIndex: 'reason', ellipsis: true, render: v => <span style={{ fontSize: 11.5, color: 'var(--fg-secondary)' }}>{v ?? '—'}</span> },
  ];
};

// ---------- 加密页移动端列表（列太多，表格在 390px 下必然溢出） ----------
const pxText = v => (v == null ? '—' : v >= 1000 ? v.toLocaleString('zh-CN', { maximumFractionDigits: 2 })
  : v.toFixed(2));
const qtyText = v => (v == null ? '—' : v >= 1000 ? v.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  : v.toFixed(2));

function CryptoListRow({ title, side, tag, metric, metricTone, lines, trail, onClick }) {
  return (
    <div onClick={onClick} style={{
      padding: '10px 4px', borderBottom: '1px solid var(--border)',
      cursor: onClick ? 'pointer' : undefined,
    }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          <span style={{ ...mono, fontWeight: 700, fontSize: 13 }}>{title}</span>
          {side}
          {tag ? <Tag style={{ background: 'var(--bg-hover)', color: 'var(--fg-secondary)', margin: 0, fontSize: 10, padding: '0 5px' }}>{tag}</Tag> : null}
        </div>
        <span style={{ display: 'flex', alignItems: 'baseline', gap: 5, flexShrink: 0 }}>
          <span style={{ ...mono, fontWeight: 700, fontSize: 13, color: metricTone, whiteSpace: 'nowrap' }}>{metric}</span>
          {trail}
        </span>
      </div>
      {lines.map((line, i) => (
        <div key={i} style={{ fontSize: 11, color: 'var(--fg-muted)', marginTop: 3, ...mono }}>{line}</div>
      ))}
    </div>
  );
}

function CryptoPositionList({ rows }) {
  return (
    <div>
      {rows.map(row => (
        <CryptoListRow
          key={row.symbol}
          title={row.symbol}
          side={<Pill meta={sideMeta[String(row.side || '').toLowerCase()]} />}
          tag={row.pattern}
          metric={row.rNow == null ? '—' : `${row.rNow > 0 ? '+' : ''}${row.rNow.toFixed(2)}R`}
          metricTone={tone(row.rNow)}
          lines={[
            `${row.openedAt ? `${fmtShort(row.openedAt)} 开仓 · ` : ''}数量 ${qtyText(row.quantity)} · 名义 ${row.notionalUsd == null ? '—' : money(row.notionalUsd)}`,
            `开仓价 ${pxText(row.entry)} → 止损 ${pxText(row.stop)}${row.stopPct == null ? '' : `（${pct(row.stopPct, 2)}）`}`,
          ]}
        />
      ))}
    </div>
  );
}

// 展开后的单条腿（开仓 / 平仓）：标签 + 时间 + 字段网格
function TradeLeg({ kind, time, fields }) {
  const isOpen = kind === 'open';
  return (
    <div style={{
      flex: 1, minWidth: 0, padding: '10px 12px', borderRadius: 10,
      background: '#FFFFFF', border: '1px solid var(--border)',
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
        <span style={{
          display: 'inline-block', padding: '1px 8px', borderRadius: 20, fontSize: 11, fontWeight: 600, lineHeight: '18px',
          whiteSpace: 'nowrap', color: isOpen ? 'var(--accent)' : 'var(--fg-secondary)',
          background: isOpen ? 'var(--accent-soft)' : 'var(--bg-hover)',
        }}>{isOpen ? '开仓' : '平仓'}</span>
        <span style={{ ...mono, fontSize: 12, color: 'var(--fg-secondary)' }}>{time}</span>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: '8px 12px' }}>
        {fields.map(f => (
          <div key={f.label} style={{ minWidth: 0 }}>
            <div style={{ fontSize: 10.5, color: 'var(--fg-muted)', marginBottom: 2 }}>{f.label}</div>
            <div style={{
              ...mono, fontSize: 12.5, fontWeight: 600, color: f.color || 'var(--fg)',
              whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
            }}>{f.value}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

// 成交记录行展开内容：开仓腿 + 平仓腿
function CryptoTradeDetail({ row }) {
  const isShort = String(row.side || '').toLowerCase() === 'short';
  const hold = holdText(row.openedAt, row.date);
  return (
    <div style={{ padding: '4px 6px 8px', display: 'flex', gap: 10 }}>
      <TradeLeg
        kind="open"
        time={fmtFull(row.openedAt)}
        fields={[
          { label: '动作', value: isShort ? '开空' : '开多' },
          { label: '开仓价', value: pxText(row.entry) },
          { label: '数量', value: qtyText(row.quantity) },
          { label: '名义金额', value: row.notionalUsd == null ? '—' : money(row.notionalUsd) },
          { label: '止损距离', value: row.stopPct == null ? '—' : pct(row.stopPct, 2) },
          { label: '名义杠杆', value: row.levNominal == null ? '—' : `${row.levNominal.toFixed(1)}×` },
        ]}
      />
      <TradeLeg
        kind="close"
        time={fmtFull(row.date)}
        fields={[
          { label: '动作', value: isShort ? '平空' : '平多' },
          { label: '平仓价', value: pxText(row.exit ?? row.price) },
          { label: 'R 倍数', value: row.r == null ? '—' : `${row.r > 0 ? '+' : ''}${row.r.toFixed(2)}R`, color: tone(row.r) },
          { label: '盈亏', value: pct(row.pnlPct, 2, true), color: tone(row.pnlPct) },
          { label: '平仓原因', value: exitReason(row.reason) },
          { label: '持仓时长', value: hold ?? '—' },
        ]}
      />
    </div>
  );
}

function CryptoTradeList({ rows }) {
  const [open, setOpen] = useState({});
  return (
    <div>
      {rows.map((row, index) => {
        const expanded = !!open[index];
        const isShort = String(row.side || '').toLowerCase() === 'short';
        const hold = holdText(row.openedAt, row.date);
        return (
          <CryptoListRow
            key={`${row.date}-${row.symbol}-${index}`}
            onClick={() => setOpen(prev => ({ ...prev, [index]: !prev[index] }))}
            title={row.symbol}
            side={<Pill meta={sideMeta[String(row.side || '').toLowerCase()]} />}
            tag={row.pattern}
            metric={`${row.r == null ? '—' : `${row.r > 0 ? '+' : ''}${row.r.toFixed(2)}R`}　${pct(row.pnlPct, 2, true)}`}
            metricTone={tone(row.r)}
            trail={<span style={{ fontSize: 11, color: 'var(--fg-muted)', lineHeight: 1 }}>{expanded ? '▲' : '▼'}</span>}
            lines={[
              `${isShort ? '开空' : '开多'} ${fmtShort(row.openedAt)} @ ${pxText(row.entry)}`,
              `${isShort ? '平空' : '平多'} ${fmtShort(row.date)} @ ${pxText(row.exit ?? row.price)}${row.reason ? ` · ${exitReason(row.reason)}` : ''}`,
              ...(expanded ? [
                `数量 ${qtyText(row.quantity)} · 名义 ${row.notionalUsd == null ? '—' : money(row.notionalUsd)}${hold ? ` · 持有 ${hold}` : ''}`,
                `止损距离 ${row.stopPct == null ? '—' : pct(row.stopPct, 2)} · 名义杠杆 ${row.levNominal == null ? '—' : `${row.levNominal.toFixed(1)}×`}`,
              ] : []),
            ]}
          />
        );
      })}
    </div>
  );
}

function EmptyBlock({ title }) {
  return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={title} style={{ padding: '14px 0 6px' }} />;
}

// ---------- 主体 ----------
export function PaperPanel({ market }) {
  const [result, setResult] = useState(null);
  const [refresh, setRefresh] = useState(0);
  const [tab, setTab] = useState('positions');
  const isMobile = useIsMobile();

  useEffect(() => {
    let active = true;
    setResult(null);
    getPaper(market).then(data => { if (active) setResult({ data }); })
      .catch(() => { if (active) setResult({ error: '读取模拟盘失败，请稍后重试。' }); });
    return () => { active = false; };
  }, [market, refresh]);

  const refreshButton = (
    <Button icon={<ReloadOutlined />} onClick={() => setRefresh(value => value + 1)} loading={!result}>
      刷新
    </Button>
  );

  if (!result) return <Card loading />;
  if (result.error) return <Alert type="error" showIcon message={result.error} action={refreshButton} />;

  const { data } = result;
  if (!data.available) return <Alert type="info" showIcon message={data.notice} action={refreshButton} />;

  const isAshare = market === 'ashare';
  const positions = data.positions ?? [];
  const trades = data.trades ?? [];
  const curve = data.curve ?? [];
  const pending = data.pending;
  const sourceLabel = data.source === 'ashare-ledger-remote' || data.source === 'crypto-brief'
    ? '远端账本' : '仓库内置快照';

  // 注意：这里不能用 useMemo——上面有 early return，条件调用 Hook 会让 React 崩。
  const summary = !isAshare ? null : {
    totalPnl: positions.reduce((sum, p) => sum + (p.pnlAmount ?? 0), 0),
    winners: positions.filter(p => (p.pnlAmount ?? 0) > 0).length,
    losers: positions.filter(p => (p.pnlAmount ?? 0) < 0).length,
  };

  const positionColumns = positionColumnsFor(isAshare, isMobile);
  const tradeColumns = tradeColumnsFor(isAshare, isMobile);

  return (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center', justifyContent: 'space-between' }}>
        <Space size={8} wrap style={{ fontSize: 12 }}>
          <Text strong style={{ fontSize: 13 }}>{isAshare ? 'A 股重点赛道模拟盘' : '加密趋势模拟盘'}</Text>
          {data.asOf ? <Tag style={{ background: 'var(--bg-hover)', color: 'var(--fg-secondary)', ...mono }}>截至 {fmtAsOf(data.asOf)}</Tag> : null}
          {isAshare && data.metrics?.days ? <Text type="secondary" style={{ fontSize: 11 }}>已交易 {data.metrics.days} 个交易日</Text> : null}
          <Tooltip title={`数据来源：${sourceLabel}，服务端缓存 60 秒`}>
            <Text type="secondary" style={{ fontSize: 11 }}>{sourceLabel}</Text>
          </Tooltip>
        </Space>
        {refreshButton}
      </div>

      {data.notice && <Alert type="info" showIcon message={data.notice} />}

      <HeroCard data={data} isMobile={isMobile} />

      <Card styles={{ body: { padding: '0 14px 14px' } }}>
        <div style={{ padding: '10px 0 12px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
          <Segmented
            value={tab}
            onChange={setTab}
            options={[
              { label: `持仓 ${positions.length ? `(${positions.length})` : ''}`.trim(), value: 'positions' },
              { label: `成交记录 ${trades.length ? `(${trades.length})` : ''}`.trim(), value: 'trades' },
              ...(data.report ? [{ label: '日报原文', value: 'report' }] : []),
            ]}
          />
          {tab === 'positions' && isAshare && positions.length > 0 && (
            <Text type="secondary" style={{ fontSize: 11 }}>按市值降序 · 盈亏含浮动，未计手续费</Text>
          )}
          {tab === 'trades' && !isAshare && trades.length > 0 && (
            <Text type="secondary" style={{ fontSize: 11 }}>{isMobile ? '点一行展开数量 / 止损距离' : '点击行展开开仓 / 平仓明细'}</Text>
          )}
        </div>

        {tab === 'positions' && (
          positions.length
            ? (isMobile && !isAshare
                ? <CryptoPositionList rows={positions} />
                : <Table size="small" className={isAshare ? undefined : 'crypto-trades-table'}
                    rowKey={row => row.code ?? row.symbol} dataSource={positions}
                    columns={positionColumns} pagination={false} scroll={{ x: 'max-content' }} />)
            : <EmptyBlock title={isAshare ? '当前空仓，等待待成交委托执行' : '当前无持仓'} />
        )}

        {tab === 'trades' && (
          trades.length
            ? (isMobile && !isAshare
                ? <CryptoTradeList rows={trades} />
                : <Table size="small" className={isAshare ? undefined : 'crypto-trades-table'}
                    rowKey={(row, index) => `${row.date ?? ''}-${row.code ?? row.symbol ?? ''}-${index}`}
                    dataSource={trades} columns={tradeColumns}
                    pagination={trades.length > 20 ? { pageSize: 20, size: 'small' } : false}
                    scroll={{ x: 'max-content' }}
                    expandable={isAshare ? undefined : {
                      expandedRowRender: row => <CryptoTradeDetail row={row} />,
                      expandRowByClick: true,
                      columnWidth: 34,
                      defaultExpandedRowKeys: [`${trades[0].date ?? ''}-${trades[0].code ?? trades[0].symbol ?? ''}-0`],
                    }} />)
            : <EmptyBlock title="暂无成交记录" />
        )}

        {tab === 'report' && data.report && (
          <Collapse
            defaultActiveKey={['report']}
            ghost
            items={[{
              key: 'report',
              label: <Text style={{ fontSize: 12 }}>完整日报（Markdown 原文）</Text>,
              children: (
                <pre style={{
                  whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: 0, fontSize: 12, lineHeight: 1.7,
                  color: 'var(--fg-secondary)', fontFamily: 'var(--font-mono)', background: 'var(--bg-muted)',
                  padding: 14, borderRadius: 10, maxHeight: 520, overflow: 'auto',
                }}>{data.report}</pre>
              ),
            }]}
          />
        )}
      </Card>

      <Row gutter={[12, 12]}>
        <Col xs={24} lg={isAshare ? 15 : 24}>
          <Card
            title={data.curveLabel || '净值曲线'}
            extra={!isMobile && summary ? (
              <Space size={12} style={{ fontSize: 11 }}>
                <span style={{ color: 'var(--fg-muted)' }}>持仓浮动盈亏 <b style={{ ...mono, color: tone(summary.totalPnl) }}>{summary.totalPnl > 0 ? '+' : ''}{money(summary.totalPnl)}</b></span>
                <span style={{ color: UP, ...mono, fontWeight: 600 }}>{summary.winners} 盈</span>
                <span style={{ color: DOWN, ...mono, fontWeight: 600 }}>{summary.losers} 亏</span>
              </Space>
            ) : undefined}
            styles={{ body: { padding: '8px 14px 10px' } }}
          >
            <EquityChart data={data} isMobile={isMobile} />
          </Card>
        </Col>
        <Col xs={24} lg={isAshare ? 9 : 24}>
          <MetricsCard data={data} isMobile={isMobile} wide={!isAshare} />
        </Col>
      </Row>

      {isAshare && <PendingCard pending={pending} isMobile={isMobile} />}


      {isAshare ? (
        <div style={{ fontSize: 11, color: 'var(--fg-faint)', lineHeight: 1.7, padding: '0 2px 4px' }}>
          <InfoCircleOutlined style={{ marginRight: 4 }} />
          口径：净值自首个成交日起逐日记录；年化收益按已交易日外推（样本 &lt; 20 日噪声大）；换手与摩擦成本取剔除首日建仓的稳态口径。
          账本由本机管线生成后推送到远端，页面读的是同一份账本。
        </div>
      ) : (
        <div style={{ fontSize: 11, color: 'var(--fg-faint)', lineHeight: 1.7, padding: '0 2px 4px' }}>
          <InfoCircleOutlined style={{ marginRight: 4 }} />
          口径：数据来自本机管线每日 22:00 与 4H 收盘后发布到公开仓库的脱敏简报（净值指数基期 100 = 1.0000 倍）。
          {data.account?.assumedCapitalUsd != null && (
            <> 数量与名义金额按<b>预设本金 {(data.account.assumedCapitalUsd ?? 0).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USDT × 当前净值指数</b>换算
            （数量 = 展示权益 × 单笔风险占比 ÷ 止损距离），是该口径下的虚拟值，<b>不是真实持仓规模</b>。</>
          )}
          {' '}名义金额大于本金属正常：名义杠杆 = 入场价 ÷ 止损距离，是风险杠杆不是借钱倍数。
        </div>
      )}
    </Space>
  );
}

export default function Paper() {
  const { market } = useParams();
  const navigate = useNavigate();
  const [tab, setTab] = useState(market === 'crypto' ? 'crypto' : 'ashare');
  useEffect(() => { setTab(market === 'crypto' ? 'crypto' : 'ashare'); }, [market]);
  const changeTab = key => { setTab(key); navigate(`/paper/${key}`, { replace: true }); };
  return (
    <div>
      <div style={{ marginBottom: 12 }}>
        <Segmented
          value={tab}
          onChange={changeTab}
          options={[
            { label: 'A 股模拟盘', value: 'ashare' },
            { label: '加密模拟盘', value: 'crypto' },
          ]}
        />
      </div>
      <PaperPanel market={tab} />
    </div>
  );
}
