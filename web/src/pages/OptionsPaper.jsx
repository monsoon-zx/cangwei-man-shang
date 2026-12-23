import React, { useEffect, useState } from 'react';
import { Alert, Button, Card, Empty, Segmented, Space, Table, Tag, Tooltip, Typography } from 'antd';
import { ReloadOutlined, InfoCircleOutlined } from '@ant-design/icons';
import { getOptionsPaper } from '../api';
import { useIsMobile } from '../utils/useIsMobile';

const { Text } = Typography;

const COINS = ['BTC', 'ETH'];
const mono = { fontFamily: 'var(--font-mono)', fontVariantNumeric: 'tabular-nums' };

const fmtNum = (value, digits = 2) => value == null ? '—'
  : Number(value).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
const usdt = value => value == null ? '—' : `${fmtNum(value)} USDT`;
const signed = value => {
  if (value == null) return '—';
  const sign = value > 0 ? '+' : value < 0 ? '−' : '';
  return `${sign}${fmtNum(Math.abs(value))} USDT`;
};
const price = value => value == null ? '—' : Number(value).toLocaleString('en-US', { maximumFractionDigits: 2 });
const time = value => value == null ? '—' : new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
const shortTime = value => value == null ? '—' : time(value).replace(/^\d{4}\//, '');

const STATUS = {
  missing: { color: 'default', label: '缺失' },
  no_signal: { color: 'default', label: '未触发' },
  pending: { color: 'processing', label: '待到期' },
  priced: { color: 'success', label: '已结算' },
  unpriced: { color: 'warning', label: '缺结算价' },
};
const REASONS = {
  late: '晚醒超窗', missed: '整日未运行', stale: '链过期', fetch_failed: '拉链失败',
  bad_payload: '链结构不符', bad_timestamp: '源时间异常', outside_window: '超出采样窗',
  source_before_planned: '源时间早于采样窗', source_after_receive: '源时间晚于接收',
  missing_entry_open: '缺入场开盘价', missing_prior_open: '缺前周四开盘价',
  no_friday_expiry: '链上无周五到期', no_friday_pair: '无平值共同行权价',
  duplicate_atm_leg: '平值腿重复', bad_quote: '报价无效', missing_delta: '缺 Delta',
  bad_or_off_target_delta: 'Delta 越界', wide_spread: '价差过宽', move_too_small: '位移不足',
  missing_settlement_open: '缺结算开盘价', no_sample: '当日无有效采样', not_sampled: '尚未采样',
  no_decision: '未完成判定', http_error: '读取失败', timeout: '读取超时', bad_json: '数据损坏',
  invalid_state: '账本格式不符', rollback: '批次倒退', overdue: '未按期采样', partial: '部分币种采样异常',
};
const reasonText = reason => REASONS[reason] || reason || '—';

// ---------- 顶部资产条（与加密模拟盘同一套 Hero 样式） ----------
function HeroStat({ label, value, color, hint }) {
  return (
    <div style={{ minWidth: 88 }}>
      <div style={{ fontSize: 11, color: 'var(--fg-muted)', fontWeight: 500, marginBottom: 3 }}>{label}</div>
      <div style={{ ...mono, fontSize: 15, fontWeight: 700, color: color || 'var(--fg)', whiteSpace: 'nowrap' }}>{value}</div>
      {hint ? <div style={{ fontSize: 10, color: 'var(--fg-faint)', marginTop: 2 }}>{hint}</div> : null}
    </div>
  );
}

function HeroCard({ data, isMobile }) {
  const counts = data.counts;
  return (
    <Card styles={{ body: { padding: 0 } }} style={{ overflow: 'hidden' }}>
      <div style={{
        padding: isMobile ? '16px 18px' : '20px 24px',
        background: 'linear-gradient(135deg, rgba(0,82,255,0.05) 0%, rgba(0,82,255,0.01) 45%, rgba(255,255,255,0) 100%)',
        display: 'flex', flexWrap: 'wrap', gap: isMobile ? 16 : 28, justifyContent: 'space-between', alignItems: 'flex-start',
      }}>
        <div style={{ minWidth: 200 }}>
          <div style={{ fontSize: 11, color: 'var(--fg-muted)', fontWeight: 500, letterSpacing: '0.04em' }}>虚拟本金（仅记录，不成交）</div>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, marginTop: 2 }}>
            <span style={{ ...mono, fontSize: isMobile ? 26 : 32, fontWeight: 700, color: 'var(--fg)', letterSpacing: '-0.02em' }}>
              {data.initial == null ? '—' : fmtNum(data.initial)}
            </span>
            <span style={{ fontSize: 12, color: 'var(--fg-muted)', fontWeight: 500 }}>USDT</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6 }}>
            <span style={{ ...mono, fontSize: 13, fontWeight: 600, color: 'var(--fg-secondary)' }}>{time(data.reviewAt)}</span>
            <Text type="secondary" style={{ fontSize: 11 }}>前向评审日（北京时间）</Text>
          </div>
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: isMobile ? 16 : 26, alignItems: 'flex-start', flex: 1, justifyContent: 'flex-end' }}>
          <HeroStat label="候选组数" value={counts?.slots ?? 0} hint="每周一 × 两币" />
          <HeroStat label="待到期" value={counts?.pending ?? 0} hint="已触发未结算" />
          <HeroStat label="已结算" value={counts?.priced ?? 0} hint="假设净额见明细" />
          <HeroStat label="未触发" value={counts?.noSignal ?? 0} />
          <HeroStat label="缺失" value={counts?.missing ?? 0} color={counts?.missing ? 'var(--warn-text)' : undefined} />
          <HeroStat label="缺结算价" value={counts?.unpriced ?? 0} color={counts?.unpriced ? 'var(--warn-text)' : undefined} />
        </div>
      </div>
    </Card>
  );
}

// ---------- 影子记录表 ----------
const legCell = leg => {
  if (!leg) return '—';
  return (
    <div>
      <div style={{ ...mono, fontWeight: 700, fontSize: 13 }}>{leg.symbol}</div>
      <div style={{ fontSize: 11, color: 'var(--fg-muted)' }}>
        买 {price(leg.ask)} / 卖 {price(leg.bid)} · Δ {leg.delta == null ? '—' : Number(leg.delta).toFixed(3)} · 价差 {leg.spread == null ? '—' : (leg.spread * 100).toFixed(1) + '%'}
      </div>
    </div>
  );
};

const columns = [
  { title: '计划（北京时间）', dataIndex: 'plannedAt', width: 146, render: v => <span style={{ ...mono, fontSize: 12, color: 'var(--fg-secondary)', whiteSpace: 'nowrap' }}>{shortTime(v)}</span> },
  { title: '币', dataIndex: 'coin', width: 62, render: v => <span style={{ ...mono, fontWeight: 700, fontSize: 13 }}>{v}</span> },
  {
    title: '状态', width: 132,
    render: (_, row) => (
      <div>
        <Tag color={STATUS[row.status]?.color} style={{ margin: 0 }}>{STATUS[row.status]?.label || row.status}</Tag>
        {row.reason && <div style={{ fontSize: 11, color: 'var(--fg-muted)', marginTop: 2 }}>{reasonText(row.reason)}</div>}
      </div>
    ),
  },
  { title: '采样（北京时间）', dataIndex: 'sampledAt', width: 128, render: v => <span style={{ ...mono, fontSize: 12, color: 'var(--fg-secondary)', whiteSpace: 'nowrap' }}>{shortTime(v)}</span> },
  { title: '到期', dataIndex: 'expiry', width: 128, render: v => <span style={{ ...mono, fontSize: 12, color: 'var(--fg-secondary)', whiteSpace: 'nowrap' }}>{shortTime(v)}</span> },
  { title: '看涨腿（C）', dataIndex: 'call', width: 260, render: legCell },
  { title: '看跌腿（P）', dataIndex: 'put', width: 260, render: legCell },
  {
    title: '信号 M / 阈值', width: 156,
    render: (_, row) => row.move == null || row.threshold == null ? '—' : (
      <div>
        <div style={{ ...mono, fontSize: 12, fontWeight: 600 }}>{price(row.move)} &gt; {price(row.threshold)}</div>
        <div style={{ fontSize: 11, color: 'var(--fg-muted)' }}>行权价 {price(row.strike)}</div>
      </div>
    ),
  },
  { title: 'q（张）', dataIndex: 'q', width: 78, align: 'right', render: v => <span style={mono}>{v == null ? '—' : Number(v).toFixed(4)}</span> },
  { title: '含费成本 D', dataIndex: 'cost', width: 108, align: 'right', render: v => <span style={mono}>{usdt(v)}</span> },
  { title: '结算价 F', dataIndex: 'settlement', width: 96, align: 'right', render: v => <span style={{ ...mono, fontWeight: 600 }}>{price(v)}</span> },
  { title: '假设净额', dataIndex: 'net', width: 116, align: 'right', render: v => <span style={{ ...mono, fontWeight: 700, color: v > 0 ? 'var(--up)' : v < 0 ? 'var(--down)' : 'var(--fg-muted)' }}>{signed(v)}</span> },
  { title: '压力净额', dataIndex: 'stressNet', width: 116, align: 'right', render: v => <span style={{ ...mono, fontWeight: 700, color: v > 0 ? 'var(--up)' : v < 0 ? 'var(--down)' : 'var(--fg-muted)' }}>{signed(v)}</span> },
];

// ---------- 采样健康 ----------
const hm = value => value == null ? '—' : time(value).replace(/^\d{4}\//, '').replace(/:\d{2}$/, '');

function healthItems(data) {
  const items = [];
  COINS.forEach(coin => {
    const h = data.health?.[coin];
    const ok = h && !h.stale && !h.reason;
    items.push({
      label: `${coin} 采样`,
      value: ok ? '正常' : '异常',
      color: ok ? 'var(--fg)' : 'var(--warn-text)',
      hint: h ? `计划 ${hm(h.plannedAt)} · 成功 ${hm(h.lastSuccessAt)} · 源 ${hm(h.sourceAt)}${ok ? '' : ` · ${reasonText(h.reason)}`}` : '无记录',
    });
  });
  items.push({
    label: '最近有效采样',
    value: hm(data.asOf),
    color: 'var(--fg)',
    hint: `最近读取 ${hm(data.fetchedAt)}（北京时间）`,
  });
  return items;
}

function HealthPanel({ data, isMobile }) {
  const items = healthItems(data);
  const columns = isMobile ? 2 : 4;
  const reasons = data.counts?.reasons ? Object.entries(data.counts.reasons) : [];
  return (
    <div style={{ padding: '2px 2px 6px' }}>
      <div style={{ display: 'grid', gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`, columnGap: 16, rowGap: 10 }}>
        {items.map(item => (
          <div key={item.label} style={{ borderBottom: '1px dashed var(--bg-hover)', paddingBottom: 6 }} title={item.hint || ''}>
            <div style={{ fontSize: 10.5, color: 'var(--fg-muted)', whiteSpace: 'nowrap' }}>{item.label}</div>
            <div style={{ ...mono, fontSize: 14, fontWeight: 700, color: item.color || 'var(--fg)' }}>{item.value}</div>
            {item.hint ? <div style={{ fontSize: 9.5, color: 'var(--fg-faint)', lineHeight: 1.4 }}>{item.hint}</div> : null}
          </div>
        ))}
      </div>
      {reasons.length > 0 && (
        <div style={{ fontSize: 11, color: 'var(--fg-muted)', marginTop: 10 }}>
          原因分布：{reasons.map(([reason, n]) => `${reasonText(reason)} ${n}`).join(' · ')}
        </div>
      )}
    </div>
  );
}

function EmptyBlock({ title }) {
  return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={title} style={{ padding: '14px 0 6px' }} />;
}

export default function OptionsPaper() {
  const [data, setData] = useState(null);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState('shadows');
  const isMobile = useIsMobile();

  useEffect(() => {
    if (!loading) return;
    let active = true;
    getOptionsPaper().then(result => {
      if (active) { setData(result); setError(false); }
    }).catch(() => { if (active) setError(true); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [loading]);

  const refreshButton = (
    <Button icon={<ReloadOutlined />} loading={loading} onClick={() => setLoading(true)}>刷新</Button>
  );

  if (!data && loading) return <Card loading />;
  if (!data && error) return <Alert type="error" showIcon message="读取账本失败，请稍后刷新" action={refreshButton} />;

  const rules = data?.shadow || [];
  const available = data && data.available !== false;

  return (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center', justifyContent: 'space-between' }}>
        <Space size={8} wrap style={{ fontSize: 12 }}>
          <Text strong style={{ fontSize: 13 }}>期权模拟盘</Text>
          {data?.ruleId && (
            <Tag style={{ background: 'var(--bg-hover)', color: 'var(--fg-secondary)', ...mono }}>
              {data.ruleId} · {data.ruleVersion}
            </Tag>
          )}
          {data?.ruleStatus && (
            <Tag color="processing" style={{ margin: 0 }}>{data.ruleStatus === 'observing' ? '观察中' : data.ruleStatus}</Tag>
          )}
          <Tooltip title="数据来源：本机管线每日 16:00 采样后推送到公开仓库 option-feed，页面只读展示">
            <Text type="secondary" style={{ fontSize: 11 }}>只读影子账本</Text>
          </Tooltip>
        </Space>
        {refreshButton}
      </div>

      <Alert
        type="warning" showIcon
        message="历史证据不足，仅前向观察，无模拟成交。"
        description="规则 move4_straddle v2 在真实期权链历史样本（2023-05~10）筛查未通过；本页只展示前向影子记录，不产生虚拟成交、持仓与净值曲线。"
      />

      {error && data && <Alert showIcon type="error" message="刷新失败，以下为上次读取的记录" />}
      {data?.available === false && (
        <Alert showIcon type="warning" message={data.notice || '本机账本暂不可用'}
          description={`原因：${reasonText(data.reason)}`} action={refreshButton} />
      )}

      {available && <>
        {data.stale && (
          <Alert showIcon type="warning" message="账本数据可能过期"
            description={`原因：${reasonText(data.reason)}；最后成功读取 ${time(data.fetchedAt)}（北京时间）`} />
        )}

        <HeroCard data={data} isMobile={isMobile} />

        <Card styles={{ body: { padding: '0 14px 14px' } }}>
          <div style={{ padding: '10px 0 12px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
            <Segmented
              value={tab}
              onChange={setTab}
              options={[
                { label: `影子记录 ${rules.length ? `(${rules.length})` : ''}`.trim(), value: 'shadows' },
                { label: '采样健康', value: 'health' },
              ]}
            />
            {tab === 'shadows' && rules.length > 0 && (
              <Text type="secondary" style={{ fontSize: 11 }}>每周一 × BTC/ETH 各一行</Text>
            )}
          </div>
          {tab === 'shadows' && (
            rules.length ? (
              <Table
                size="small" rowKey="id" pagination={{ pageSize: 10, hideOnSinglePage: true }}
                dataSource={[...rules].sort((a, b) => b.plannedAt.localeCompare(a.plannedAt) || a.coin.localeCompare(b.coin))}
                columns={columns} scroll={{ x: 1720 }}
              />
            ) : <EmptyBlock title="尚无触发记录" />
          )}
          {tab === 'health' && <HealthPanel data={data} isMobile={isMobile} />}
        </Card>

        <div style={{ fontSize: 11, color: 'var(--fg-faint)', lineHeight: 1.7, padding: '0 2px 4px' }}>
          <InfoCircleOutlined style={{ marginRight: 4 }} />
          口径：每日北京时间 16:00 采样（UTC 08:00），缺采不回填；周一判候选、周五结算。影子记录只记「如果按规则做了」的假设净额，
          不进入持仓与净值，前向评审日到期再判规则是否保留。
        </div>
      </>}
    </Space>
  );
}
