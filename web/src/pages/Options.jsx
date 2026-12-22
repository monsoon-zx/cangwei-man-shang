import React, { useEffect, useState, useMemo } from 'react';
import {
  Card, Row, Col, Table, Tag, Button, Typography, Statistic,
  Space, Alert, Spin, Tabs, Select, InputNumber, Form, Divider,
  Tooltip, Badge, Switch, Radio, Empty
} from 'antd';
import {
  RiseOutlined, FallOutlined, ReloadOutlined, ThunderboltOutlined,
  SafetyCertificateOutlined, CalculatorOutlined, LineChartOutlined,
  FundOutlined, WarningOutlined, CheckCircleOutlined
} from '@ant-design/icons';
import { useIsMobile } from '../utils/useIsMobile';

const { Title, Text, Paragraph } = Typography;
const { TabPane } = Tabs;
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

// ========== 盈亏曲线SVG ==========
function PnLChart({ curve, breakevens, currentPrice, width = 600, height = 300 }) {
  if (!curve || !curve.points || curve.points.length === 0) return <Empty />;

  const padding = { top: 20, right: 20, bottom: 40, left: 60 };
  const w = width - padding.left - padding.right;
  const h = height - padding.top - padding.bottom;

  const prices = curve.points.map(p => p.price);
  const pnls = curve.points.map(p => p.pnl);
  const minP = Math.min(...prices), maxP = Math.max(...prices);
  const minPNL = Math.min(...pnls, 0), maxPNL = Math.max(...pnls, 0);
  const pnlRange = maxPNL - minPNL || 1;

  const xScale = p => padding.left + ((p - minP) / (maxP - minP)) * w;
  const yScale = pnl => padding.top + h - ((pnl - minPNL) / pnlRange) * h;
  const zeroY = yScale(0);

  // Build path
  const pathD = curve.points.map((p, i) => {
    const x = xScale(p.price), y = yScale(p.pnl);
    return (i === 0 ? 'M' : 'L') + x.toFixed(1) + ',' + y.toFixed(1);
  }).join(' ');

  // Area fill
  const areaD = pathD + ` L${xScale(maxP).toFixed(1)},${zeroY.toFixed(1)} L${xScale(minP).toFixed(1)},${zeroY.toFixed(1)} Z`;

  // Breakeven lines
  const beLines = (breakevens || []).map((be, i) => (
    <line key={i} x1={xScale(be)} y1={padding.top} x2={xScale(be)} y2={padding.top + h}
      stroke="#faad14" strokeWidth="1" strokeDasharray="4,3" />
  ));

  // Current price line
  const cpLine = currentPrice ? (
    <line x1={xScale(currentPrice)} y1={padding.top} x2={xScale(currentPrice)} y2={padding.top + h}
      stroke="#1890ff" strokeWidth="1.5" strokeDasharray="6,3" />
  ) : null;

  // Y axis labels
  const yLabels = [minPNL, 0, maxPNL].map((v, i) => (
    <text key={i} x={padding.left - 8} y={yScale(v)} textAnchor="end" dominantBaseline="middle" fontSize="11" fill="#8c8c8c">
      {typeof v === 'number' ? (v >= 1000 ? (v/1000).toFixed(2)+'K' : fmtPrice(v)) : v}
    </text>
  ));

  // X axis labels
  const xCount = 5;
  const xLabels = [];
  for (let i = 0; i <= xCount; i++) {
    const p = minP + (maxP - minP) * i / xCount;
    xLabels.push(
      <text key={i} x={xScale(p)} y={padding.top + h + 20} textAnchor="middle" fontSize="11" fill="#8c8c8c">
        {p >= 10000 ? (p/1000).toFixed(2) + 'K' : fmtPrice(p)}
      </text>
    );
  }

  return (
    <svg width="100%" viewBox={`0 0 ${width} ${height}`} style={{maxHeight: height}}>
      {/* Zero line */}
      <line x1={padding.left} y1={zeroY} x2={padding.left + w} y2={zeroY} stroke="#d9d9d9" strokeWidth="1" />
      {/* Profit area */}
      <path d={areaD} fill={maxPNL > 0 ? '#52c41a' : '#ff4d4f'} opacity="0.1" />
      {/* PnL curve */}
      <path d={pathD} fill="none" stroke="#1677ff" strokeWidth="2" />
      {/* Breakeven lines */}
      {beLines}
      {cpLine}
      {/* Axes */}
      <line x1={padding.left} y1={padding.top} x2={padding.left} y2={padding.top + h} stroke="#d9d9d9" />
      <line x1={padding.left} y1={padding.top + h} x2={padding.left + w} y2={padding.top + h} stroke="#d9d9d9" />
      {yLabels}
      {xLabels}
      {/* Labels */}
      <text x={padding.left - 45} y={padding.top + h/2} textAnchor="middle" fontSize="11" fill="#8c8c8c"
        transform={`rotate(-90, ${padding.left - 45}, ${padding.top + h/2})`}>盈亏 (USDT)</text>
      <text x={padding.left + w/2} y={height - 5} textAnchor="middle" fontSize="11" fill="#8c8c8c">标的价格 (USDT)</text>
    </svg>
  );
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
      if (d.chains?.length > 0) setSelectedExpiry(d.chains[0].expiryTimestamp);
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
    <div>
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
      ) : loading ? <div style={{textAlign:'center', padding:60}}><Spin size="large"/></div> : <Empty/>}

      <style>{`
        .atm-row td { background: #f0f5ff !important; font-weight: 600; }
        .ant-table-small .ant-table-tbody>tr>td { padding: 6px 8px; }
      `}</style>
    </div>
  );
}

// ========== 盈亏计算器 ==========
function CalculatorPanel({ currency }) {
  const [index, setIndex] = useState(null);
  const price = index?.price;
  const defaultStrike = price ? Number((price * 1.1).toPrecision(5)) : 0;
  const [form] = Form.useForm();
  const [result, setResult] = useState(null);

  useEffect(() => {
    fetch(`/api/options/price?currency=${currency}`).then(r=>r.json()).then(setIndex).catch(e => setIndex({ error: e.message }));
  }, [currency]);

  useEffect(() => {
    if (price) {
      form.setFieldsValue({ currentPrice: price, daysToExpiry: 7, iv: 0.7 });
    }
  }, [price]);

  const [legs, setLegs] = useState([
    { id: 1, type: 'call', side: 'long', K: 0, premium: 0, quantity: 1 }
  ]);

  const addLeg = () => {
    setLegs([...legs, { id: Date.now(), type: 'call', side: 'long', K: defaultStrike, premium: 0, quantity: 1 }]);
  };
  const removeLeg = id => setLegs(legs.filter(l => l.id !== id));
  const updateLeg = (id, field, value) => {
    setLegs(legs.map(l => l.id === id ? {...l, [field]: value} : l));
  };

  const calculate = () => {
    const cp = form.getFieldValue('currentPrice') || price;
    const iv = form.getFieldValue('iv') || 0.7;
    const dte = form.getFieldValue('daysToExpiry') ?? 7;

    // premium已由用户填入USDT值，不传默认用BS估算
    const normalizedLegs = legs.map(l => ({
      type: l.type, side: l.side, K: l.K,
      premium: l.premium > 0 ? l.premium : 0,
      quantity: l.quantity
    }));

    fetch('/api/options/calculator', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({ legs: normalizedLegs, currentPrice: cp, iv, daysToExpiry: dte, range: 0.5 })
    }).then(r=>r.json()).then(d => {
      // 如果有premium=0的腿，用BS估算填充（后端自动处理）
      setResult(d);
    });
  };

  useEffect(() => {
    if (price && legs[0].K === 0) {
      updateLeg(legs[0].id, 'K', defaultStrike);
    }
  }, [price]);

  return (
    <div>
      <MarketNotice data={index} />
      <Row gutter={16}>
        <Col xs={24} lg={10}>
          <Card title="期权组合构建" size="small">
            <Form form={form} layout="vertical" size="small">
              <Form.Item label={`${currency} 当前价格`} name="currentPrice">
                <InputNumber style={{width:'100%'}} prefix="USDT" />
              </Form.Item>
              <Row gutter={8}>
                <Col span={12}>
                  <Form.Item label="剩余天数" name="daysToExpiry">
                    <InputNumber style={{width:'100%'}} min={0} />
                  </Form.Item>
                </Col>
                <Col span={12}>
                  <Form.Item label="隐含波动率" name="iv">
                    <InputNumber style={{width:'100%'}} min={0.1} max={2} step={0.1} />
                  </Form.Item>
                </Col>
              </Row>
            </Form>

            <Divider style={{margin: '8px 0'}}>期权腿</Divider>
            <Text type="secondary">依次填写行权价、每份权利金和数量。权利金为 0 时按 BS 理论价估算，未计买卖价差。</Text>

            {legs.map((leg, idx) => (
              <div key={leg.id} style={{padding:8, marginBottom:8, background:'#fafafa', borderRadius:6}}>
                <Space wrap style={{width:'100%'}} size={6}>
                  <Text type="secondary" style={{width:20}}>#{idx+1}</Text>
                  <Select value={leg.type} onChange={v => updateLeg(leg.id, 'type', v)} style={{width:70}} size="small">
                    <Option value="call">Call</Option>
                    <Option value="put">Put</Option>
                  </Select>
                  <Select value={leg.side} onChange={v => updateLeg(leg.id, 'side', v)} style={{width:70}} size="small">
                    <Option value="long">买入</Option>
                    <Option value="short">卖出</Option>
                  </Select>
                  <InputNumber placeholder="行权价" value={leg.K} onChange={v => updateLeg(leg.id, 'K', v)}
                    style={{width:135}} prefix="USDT" size="small" />
                  <InputNumber placeholder="权利金" value={leg.premium} onChange={v => updateLeg(leg.id, 'premium', v)}
                    style={{width:135}} prefix="USDT" size="small" />
                  <InputNumber placeholder="数量" value={leg.quantity} onChange={v => updateLeg(leg.id, 'quantity', v)}
                    style={{width:60}} min={0.001} step={0.001} size="small" />
                  {legs.length > 1 && (
                    <Button size="small" danger type="link" onClick={() => removeLeg(leg.id)}>删除</Button>
                  )}
                </Space>
              </div>
            ))}

            <Space>
              <Button size="small" onClick={addLeg}>+ 添加腿</Button>
              <Button type="primary" size="small" icon={<CalculatorOutlined/>} onClick={calculate}
                disabled={!price}>计算盈亏</Button>
            </Space>
          </Card>

          {result?.summary && (
            <Card title="策略分析" size="small" style={{marginTop: 12}}>
              <Statistic title="策略类型" value={result.summary.name} style={{marginBottom:12}} />
              <Row gutter={16}>
                <Col span={12}><Statistic title="图示区间最大盈利" value={result.summary.maxProfit} /></Col>
                <Col span={12}><Statistic title="图示区间最大亏损" value={result.summary.maxLoss}
                  valueStyle={{color: typeof result.summary.maxLoss === 'number' && result.summary.maxLoss < 0 ? '#cf1322' : undefined}}/></Col>
              </Row>
              <div style={{marginTop: 12}}>
                <Paragraph>净权利金 {result.summary.totalCost}</Paragraph>
                <Text type="secondary">盈亏平衡点: </Text>
                <Text strong>{result.summary.breakevens}</Text>
              </div>
              <Paragraph type="secondary" style={{marginTop:8, fontSize:12}}>{result.summary.description}</Paragraph>
            </Card>
          )}
        </Col>

        <Col xs={24} lg={14}>
          <Card title="到期盈亏曲线" size="small">
            {result?.curve ? (
              <PnLChart
                curve={result.curve}
                breakevens={result.curve.breakevens}
                currentPrice={form.getFieldValue('currentPrice') || price}
              />
            ) : (
              <div style={{padding:'60px 0', textAlign:'center'}}>
                <Text type="secondary">构建期权组合后点击「计算盈亏」查看盈亏曲线</Text>
              </div>
            )}
          </Card>
        </Col>
      </Row>
    </div>
  );
}

// ========== 回测面板 ==========
function BacktestPanel({ currency }) {
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState(null);
  const [days, setDays] = useState(365);

  const run = async () => {
    setLoading(true);
    try {
      const resp = await fetch(`/api/options/backtest?currency=${currency}&days=${days}`);
      const d = await resp.json();
      setResult(d);
    } catch(e) { setResult({ error: e.message }); }
    setLoading(false);
  };

  useEffect(() => { run(); }, [currency]);

  const columns = [
    {
      title: '策略', dataIndex: 'strategy', key: 'strategy',
      render: (v, r) => <Space size={6}><Text strong>{v}</Text>
        {r.style && styleLabel[r.style] && <Tag color={styleLabel[r.style].color}>{styleLabel[r.style].text}</Tag>}</Space>
    },
    {
      title: '收益率', dataIndex: 'returns', key: 'returns', width: 120,
      render: (v, r) => {
        const pct = typeof r.returnsPct === 'number' ? r.returnsPct : parseFloat(v);
        return <Text strong style={{color: pct >= 0 ? '#cf1322' : '#389e0d'}}>{v}</Text>;
      }
    },
    { title: '最大回撤', dataIndex: 'maxDrawdown', key: 'mdd', width: 120 },
    { title: '交易次数', dataIndex: 'trades', key: 'trades', width: 90 },
    { title: '胜率', dataIndex: 'winRate', key: 'wr', width: 90, render: v => v || '-' },
  ];

  return (
    <div>
      <MarketNotice data={result} />
      <Space style={{marginBottom: 16}}>
        <Select value={days} onChange={setDays} style={{width:140}}>
          <Option value={90}>最近3个月</Option>
          <Option value={180}>最近6个月</Option>
          <Option value={365}>最近1年</Option>
          <Option value={730}>最近2年</Option>
        </Select>
        <Button icon={<LineChartOutlined/>} onClick={run} loading={loading} type="primary">运行回测</Button>
        {result?.historicalVolatility && (
          <Tag color="purple">历史波动率: {result.historicalVolatility}</Tag>
        )}
      </Space>

      {result?.period && (
        <Alert style={{marginBottom: 16}} type="info" showIcon
          message={`回测区间: ${result.period.start} ~ ${result.period.end} (${result.period.days}天)`} />
      )}

      {loading ? <div style={{textAlign:'center', padding:60}}><Spin size="large"/></div> :
        result?.results ? (
          <Card>
            <Table columns={columns} dataSource={result.results} rowKey="strategy" pagination={false} size="small" />
            <Alert
              style={{marginTop: 16}}
              type="warning"
              message="合成回测 · 标的 K 线 + Black-Scholes（BS）"
              description="缺少连续历史期权报价。波动率用每个时点之前 30 根的已实现波动率逐日滚动（不含未来数据）。到期按内在价值结算，买入付中间价+5.05%、卖出收中间价−5.05%（按历史样本 10.1% 相对价差中位数假设）。双买每 7 天按平值买 call+put、每笔用 2% 权益；双卖每 7 天卖 8% 虚值 call+put、规模按 20% 逆向波动耗尽 2% 权益定；末日轮在振幅 > 1.5 倍 ATR 时买 3 天期虚值期权。未计手续费与流动性限制，模拟收益不代表实际成交或未来表现。"
              showIcon
            />
          </Card>
        ) : <Empty/>}
    </div>
  );
}

// ========== 主页面 ==========
export default function Options() {
  const [currency, setCurrency] = useState('BTC');
  const [activeTab, setActiveTab] = useState('signals');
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
        <Tabs key={currency} activeKey={activeTab} onChange={setActiveTab}
          tabBarStyle={isMobile ? {marginBottom: 8} : undefined}
          items={[
            { key: 'signals', label: <span><ThunderboltOutlined/>{isMobile ? '信号' : '策略信号'}</span>, children: <SignalsPanel currency={currency} /> },
            { key: 'chain', label: <span><FundOutlined/>{isMobile ? '链' : '期权链'}</span>, children: <OptionChain currency={currency} /> },
            { key: 'calculator', label: <span><CalculatorOutlined/>{isMobile ? '计算' : '盈亏计算'}</span>, children: <CalculatorPanel currency={currency} /> },
            { key: 'backtest', label: <span><LineChartOutlined/>回测</span>, children: <BacktestPanel currency={currency} /> },
          ]}
        />
      </Card>
    </div>
  );
}
