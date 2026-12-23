import React, { useEffect, useState, useMemo } from 'react';
import {
  Card, Table, Tag, Button, Typography,
  Space, Alert, Spin, Select, Divider, Radio, Empty
} from 'antd';
import {
  RiseOutlined, FallOutlined, ReloadOutlined, ThunderboltOutlined,
  FundOutlined, WarningOutlined
} from '@ant-design/icons';
import { useIsMobile } from '../utils/useIsMobile';

const { Title, Text } = Typography;
const { Option } = Select;

// ========== 工具函数 ==========
function fmtUSDT(v) {
  return v == null ? '-' : fmtPrice(v) + ' USDT';
}
function fmtPct(v) {
  if (v == null || isNaN(v)) return '-';
  return (v * 100).toFixed(2) + '%';
}
function fmtPrice(p) {
  if (p == null) return '-';
  return p.toLocaleString(undefined, { maximumFractionDigits: Math.abs(p) < 1 ? 8 : 2 });
}

function MarketNotice({ data }) {
  if (data?.error) return <Alert type="error" showIcon message={data.error} />;
  if (!data?.stale) return null;
  return <Alert type="warning" showIcon style={{marginBottom: 12}}
    message={`行情更新失败，显示上次成功快照（${new Date(data.timestamp).toLocaleString()}）。请勿作为实时报价使用。`} />;
}

const priorityColor = { high: 'red', medium: 'orange', low: 'default' };
const priorityLabel = { high: '高优先级', medium: '中优先级', low: '低优先级' };
const styleLabel = { buyer: { text: '买方', color: 'green' }, hedge: { text: '对冲', color: 'blue' }, seller: { text: '卖方', color: 'volcano' } };

// 期权腿质量：Δ / IV 相对同到期平值溢价 / 相对价差 / 成交量
function fmtQuality(q) {
  if (!q) return null;
  const parts = [];
  if (q.delta != null) parts.push(`Δ ${Number(q.delta).toFixed(2)}`);
  if (q.iv != null) parts.push(`IV ${(q.iv * 100).toFixed(0)}%${q.ivVsAtm != null ? `(平值${q.ivVsAtm >= 0 ? '+' : ''}${q.ivVsAtm}%)` : ''}`);
  if (q.spreadPct != null) parts.push(`价差 ${q.spreadPct}%`);
  if (q.volume != null) parts.push(`量 ${q.volume}`);
  return parts.length ? parts.join(' · ') : null;
}

// ========== 策略信号面板 ==========
function SignalsPanel({ currency }) {
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState(null);
  const [bias, setBias] = useState('buyer');

  const load = async () => {
    setLoading(true);
    try {
      const resp = await fetch(`/api/options/signals?currency=${currency}&bias=${bias}`);
      const d = await resp.json();
      setData(d);
    } catch(e) { setData({ error: e.message }); }
    setLoading(false);
  };

  useEffect(() => { load(); }, [currency, bias]);

  const columns = [
    {
      title: '策略', dataIndex: 'strategy', key: 'strategy', width: 170,
      render: (s, r) => (
        <Space direction="vertical" size={2}>
          <Text strong>{s}</Text>
          <Space size={4}>
            <Tag color={priorityColor[r.priority]}>{priorityLabel[r.priority]}</Tag>
            {r.style && <Tag color={styleLabel[r.style]?.color}>{styleLabel[r.style]?.text || r.style}</Tag>}
          </Space>
        </Space>
      )
    },
    {
      title: '操作', dataIndex: 'action', key: 'action', width: 70,
      render: a => <Tag color={a === 'BUY' ? 'green' : 'red'}>{a === 'BUY' ? '买入' : '卖出'}</Tag>
    },
    {
      title: '方向', dataIndex: 'direction', key: 'direction', width: 70,
      render: d => {
        if (!d) return '-';
        const icon = d === 'bullish' ? <RiseOutlined style={{color:'#cf1322'}}/> : <FallOutlined style={{color:'#389e0d'}}/>;
        const label = d === 'bullish' ? '看涨' : '看跌';
        return <Space size={4}>{icon}<span>{label}</span></Space>;
      }
    },
    {
      title: '期权', key: 'option', width: 200,
      render: (_, r) => {
        if (r.option) {
          return <Text code>{r.option.instrument || `${r.option.strike} ${r.option.type.toUpperCase()}`}</Text>;
        }
        if (r.options) {
          return r.options.map((o, i) => (
            <Tag key={i}>{o.strike} {o.type.toUpperCase()}</Tag>
          ));
        }
        return '-';
      }
    },
    { title: '到期', dataIndex: 'expiryDate', key: 'expiry', width: 90, render: (d, r) => <>{d?.slice(0,10)}{r.expiryFallback && <Tag color="orange">窗口外最近一期</Tag>}</> },
    { title: '剩余天数', dataIndex: 'daysToExpiry', key: 'dte', width: 80 },
    {
      title: '关键信息', key: 'reason', render: (_, r) => (
        <Space direction="vertical" size={2} style={{width:'100%'}}>
          <Text>{r.reason}</Text>
          {r.premiumPct && <Text type="secondary">权利金: {fmtUSDT(r.premium)} · {r.premiumPct} {r.annualizedReturn ? `(年化${r.annualizedReturn})` : ''}</Text>}
          {r.costPct && <Text type="secondary">成本: {fmtUSDT(r.costUSD)} · {r.costPct}</Text>}
          {r.moveNeeded && <Text type="secondary">需波动: {r.moveNeeded}</Text>}
          {r.totalPremiumPct && <Text type="secondary">总权利金: {fmtUSDT(r.totalPremium)} · {r.totalPremiumPct}</Text>}
          {r.moveToBreakeven && <Text type="secondary">回本需波动: {r.moveToBreakeven} · 到目标价 <Text strong>{fmtPrice(r.targetPrice)}</Text> 收益 {r.roiAtTarget}</Text>}
          {r.quality && <Text type="secondary" style={{fontSize:12}}>{fmtQuality(r.quality)}</Text>}
          {r.warning && <Tag icon={<WarningOutlined/>} color="warning">{r.warning}</Tag>}
        </Space>
      )
    }
  ];

  return (
    <div>
      <MarketNotice data={data} />
      <Space style={{marginBottom: 16}}>
        <Select value={bias} onChange={setBias} style={{width: 150}}>
          <Option value="buyer">买方视角（默认）</Option>
          <Option value="bullish">偏多看涨</Option>
          <Option value="bearish">偏空看跌</Option>
          <Option value="neutral">中性观望</Option>
        </Select>
        <Button icon={<ReloadOutlined />} onClick={load} loading={loading}>刷新</Button>
        {data?.currentPrice && (
          <Text type="secondary">{currency} 指数价: <Text strong style={{color:'#cf1322'}}>{fmtUSDT(data.currentPrice)}</Text></Text>
        )}
      </Space>

      {loading ? <div style={{textAlign:'center', padding:60}}><Spin size="large"/></div> :
       data?.signals?.length > 0 ? (
        <Table columns={columns} dataSource={data.signals} rowKey={(r,i)=>i} pagination={false} size="small"
          scroll={{x: 900}} />
      ) : <Empty description="暂无信号" />}

      <Divider orientation="left"><FundOutlined /> 期权链</Divider>
      <OptionChain currency={currency} />
    </div>
  );
}

// ========== 期权链 ==========
function OptionChain({ currency }) {
  const [loading, setLoading] = useState(false);
  const [chain, setChain] = useState(null);
  const [selectedExpiry, setSelectedExpiry] = useState(null);

  const load = async () => {
    setLoading(true);
    try {
      const resp = await fetch(`/api/options/chain?currency=${currency}`);
      const d = await resp.json();
      setChain(d);
      setSelectedExpiry(prev => d.chains?.some(c => c.expiryTimestamp === prev)
        ? prev : d.chains?.[0]?.expiryTimestamp ?? null);
    } catch(e) { setChain({ error: e.message }); }
    setLoading(false);
  };

  useEffect(() => { load(); }, [currency]);

  const currentExpiry = chain?.chains?.find(c => c.expiryTimestamp === selectedExpiry);
  const indexPrice = chain?.indexPrice || 0;

  // Build chain table: strike | call bid | call ask | call IV | call delta | put delta | put IV | put ask | put bid
  const rows = useMemo(() => {
    if (!currentExpiry) return [];
    const strikes = new Map();
    for (const o of currentExpiry.options) {
      if (!strikes.has(o.strike)) {
        strikes.set(o.strike, {
          key: o.strike, strike: o.strike,
          isATM: Math.abs(o.strike - indexPrice) / indexPrice < 0.02
        });
      }
      const row = strikes.get(o.strike);
      row[o.type + 'Bid'] = o.bidPrice;
      row[o.type + 'Ask'] = o.askPrice;
      row[o.type + 'IV'] = o.markIV;
      row[o.type + 'Delta'] = o.delta;
    }
    return [...strikes.values()];
  }, [currentExpiry, indexPrice]);

  const optFmt = v => v > 0 ? fmtPrice(v) : '-';
  const deltaFmt = v => v != null ? v.toFixed(2) : '-';

  const columns = [
    { title: 'Call Bid', dataIndex: 'callBid', width: 120, render: optFmt, align: 'right' },
    { title: 'Call Ask', dataIndex: 'callAsk', width: 120, render: optFmt, align: 'right' },
    { title: 'IV', dataIndex: 'callIV', width: 60, render: fmtPct, align: 'center' },
    { title: 'Δ', dataIndex: 'callDelta', width: 50, render: deltaFmt, align: 'center' },
    {
      title: '行权价', dataIndex: 'strike', width: 90, align: 'center', fixed: 'center',
      render: (s, r) => (
        <Text strong style={{
          background: r.isATM ? '#e6f7ff' : 'transparent',
          padding: '2px 8px', borderRadius: 4,
          color: r.isATM ? '#1890ff' : 'inherit'
        }}>{fmtPrice(s)}</Text>
      )
    },
    { title: 'Δ', dataIndex: 'putDelta', width: 50, render: v => v != null ? v.toFixed(2) : '-', align: 'center' },
    { title: 'IV', dataIndex: 'putIV', width: 60, render: fmtPct, align: 'center' },
    { title: 'Put Ask', dataIndex: 'putAsk', width: 120, render: optFmt, align: 'right' },
    { title: 'Put Bid', dataIndex: 'putBid', width: 120, render: optFmt, align: 'right' },
  ];

  return (
    <div className="option-chain">
      <MarketNotice data={chain} />
      <Space style={{marginBottom: 16}} wrap>
        <Select value={selectedExpiry} onChange={setSelectedExpiry} style={{width: 220}} loading={loading}>
          {chain?.chains?.map(c => (
            <Option key={c.expiryTimestamp} value={c.expiryTimestamp}>
              {c.expiryDate.slice(0,10)} ({c.daysToExpiry}天)
            </Option>
          ))}
        </Select>
        <Button icon={<ReloadOutlined />} onClick={load} loading={loading}>刷新</Button>
        {indexPrice > 0 && (
          <Tag color="blue">{currency} 指数: {fmtUSDT(indexPrice)}</Tag>
        )}
      </Space>

      {currentExpiry ? (
        <Table columns={columns} dataSource={rows} pagination={false} size="small" scroll={{x: 900}}
          rowClassName={r => r.isATM ? 'atm-row' : ''}
          bordered={false} />
      ) : loading ? <div style={{textAlign:'center', padding:60}}><Spin size="large"/></div> : <Empty description="暂无期权链报价" />}

      <style>{`
        .option-chain .atm-row td { background: #f0f5ff !important; font-weight: 600; }
        .option-chain .ant-table-small .ant-table-tbody>tr>td { padding: 6px 8px; }
      `}</style>
    </div>
  );
}

// ========== 主页面 ==========
export default function Options() {
  const [currency, setCurrency] = useState('BTC');
  const isMobile = useIsMobile();

  return (
    <div>
      <div style={{display:'flex', justifyContent:'space-between', alignItems: isMobile ? 'flex-start' : 'center', marginBottom: 16, flexDirection: isMobile ? 'column' : 'row', gap: isMobile ? 8 : 0}}>
        <Space align="center" size={isMobile ? 6 : 12} wrap>
          <Title level={isMobile ? 5 : 4} style={{margin:0}}>🎯 期权策略</Title>
          <Tag color="orange" icon={<ThunderboltOutlined/>}>AK策略体系</Tag>
          <Tag color="blue">Binance 期权</Tag>
        </Space>
        <Space>
          <Text type="secondary">标的:</Text>
          <Radio.Group style={{display: 'flex', flexWrap: 'wrap'}} value={currency} onChange={e => setCurrency(e.target.value)} optionType="button" buttonStyle="solid" size="small">
            {['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'BNB'].map(c => (
              <Radio.Button key={c} value={c}>{c}</Radio.Button>
            ))}
          </Radio.Group>
        </Space>
      </div>

      <Alert
        type="info"
        message="Binance 欧式期权 · USDT 线性结算"
        description="行权价、权利金和盈亏均以 USDT 表示。信号按卖一价买入、买一价卖出。历史快照相对价差中位数约 10.1%，买方需覆盖较高成本。到期日有限，优先选策略窗口内最近一期，缺档时使用最近可用期限，请核对实际日期。"
        showIcon
        style={{marginBottom: 16}}
      />

      <Card styles={{body: isMobile ? {padding: '12px 8px'} : undefined}}>
        <SignalsPanel key={currency} currency={currency} />
      </Card>
    </div>
  );
}
