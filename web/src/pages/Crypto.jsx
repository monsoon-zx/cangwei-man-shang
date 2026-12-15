import React, { useEffect, useState, useRef } from 'react';
import {
  Card, Row, Col, Table, Tag, Button, Typography, Statistic,
  Space, Progress, Alert, Spin, Tooltip, Badge,
} from 'antd';
import {
  DollarCircleOutlined, RocketOutlined, ArrowDownOutlined, ArrowUpOutlined,
  ReloadOutlined, WarningOutlined, ThunderboltOutlined, RiseOutlined, FallOutlined,
} from '@ant-design/icons';

const { Title, Text } = Typography;

// 档位只描述「技术面条件偏哪边」，不是操作建议。
// 原来的「做多 / 做空 / 关注做多」是把一组未回测的加权和包装成了指令，已改掉。
const signalMeta = {
  strong_bull: { label: '强偏多', color: 'var(--down)', bg: 'var(--down-soft)', icon: <ArrowUpOutlined/>, tip: '偏多条件明显占优' },
  bull:        { label: '偏多',   color: '#73d13d',       bg: 'var(--down-soft)', icon: <RiseOutlined style={{fontSize:12}}/>, tip: '偏多条件略占优' },
  neutral:     { label: '中性',   color: '#8c8c8c',       bg: '#FAFAFA',          icon: null, tip: '两侧条件接近抵消' },
  bear:        { label: '偏空',   color: '#ff7a45',       bg: 'var(--warn-soft)', icon: <FallOutlined style={{fontSize:12}}/>, tip: '偏空条件略占优' },
  strong_bear: { label: '强偏空', color: 'var(--up)',     bg: 'var(--up-soft)',   icon: <ArrowDownOutlined/>, tip: '偏空条件明显占优' },
};

const coinColor = {
  BTC: '#f7931a', ETH: '#627eea', BNB: '#f0b90b', SOL: '#9945ff',
  XRP: '#23292f', DOGE: '#c3a634', ADA: '#0033ad', AVAX: '#e84142',
};

// 全站统一口径：凡是带小数的展示值一律两位小数。
// 高价低价一视同仁 —— PEPE(3.6e-6)/SHIB(3.2e-6) 会显示 $0.00，这是刻意的取舍：
// 表格里的数字位数一致优先于低价币的有效位（原始值仍参与排序，只有显示被舍）。
function formatPrice(p) {
  if (p == null || !Number.isFinite(p)) return '-';
  return '$' + p.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// 行情快照（本机中继）生成时间：ISO UTC → 本地 MM-DD HH:mm
function fmtFeedTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtFeedAge(sec) {
  if (sec == null || !Number.isFinite(sec)) return '';
  if (sec < 90) return `${Math.round(sec)} 秒前`;
  return `${Math.round(sec / 60)} 分钟前`;
}

function formatVolume(v) {
  if (v == null || !Number.isFinite(v)) return '-';
  if (v >= 1e9) return '$' + (v/1e9).toFixed(2) + 'B';
  if (v >= 1e6) return '$' + (v/1e6).toFixed(2) + 'M';
  if (v >= 1e3) return '$' + (v/1e3).toFixed(2) + 'K';
  return '$' + v.toFixed(2);
}

export default function Crypto() {
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState([]);
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [lastUpdate, setLastUpdate] = useState('');
  const [sourceError, setSourceError] = useState(null);
  const [feedMeta, setFeedMeta] = useState(null);
  const esRef = useRef(null);

  const loadData = () => {
    if (esRef.current) esRef.current.close();
    setLoading(true);
    setData([]);
    setSourceError(null);
    setFeedMeta(null);
    setProgress({ done: 0, total: 0 });

    const es = new EventSource('/api/crypto/market');
    esRef.current = es;
    es.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'start') {
          setProgress({ done: 0, total: msg.total });
        } else if (msg.type === 'feed') {
          setFeedMeta(msg);
        } else if (msg.type === 'data') {
          setData(prev => [...prev, msg.item]);
          setProgress({ done: msg.done, total: msg.total });
        } else if (msg.type === 'error') {
          setSourceError(msg);
        } else if (msg.type === 'done') {
          setData(msg.data);
          setProgress({ done: msg.data.length, total: msg.data.length });
          setLastUpdate(new Date().toLocaleTimeString());
          setLoading(false);
          es.close();
          esRef.current = null;
        }
      } catch(e) {}
    };
    es.onerror = () => {
      setLoading(false);
      es.close();
    };
  };

  useEffect(() => {
    loadData();
    return () => { if (esRef.current) esRef.current.close(); };
  }, []);

  // 数据停更的币不参与任何统计（它们的分数来自过期行情）
  const fresh = data.filter(d => d.data_ok !== false);
  const staleList = data.filter(d => d.data_ok === false);
  const bullCount = fresh.filter(d => d.signal === 'strong_bull' || d.signal === 'bull').length;
  const bearCount = fresh.filter(d => d.signal === 'strong_bear' || d.signal === 'bear').length;
  const marketBias = fresh.length > 0 ? Math.round(fresh.reduce((a,b)=>a+b.score-50,0)/fresh.length) : 0;

  const columns = [
    {
      title: '币种',
      dataIndex: 'symbol',
      width: 130,
      fixed: 'left',
      render: (_, r) => (
        <Space>
          <div style={{
            width:28,height:28,borderRadius:'50%',
            background: coinColor[r.symbol] || 'var(--accent)',
            color:'#fff',display:'flex',alignItems:'center',justifyContent:'center',
            fontSize:12,fontWeight:700,
          }}>
            {r.symbol.slice(0,2)}
          </div>
          <div>
            <div><b>{r.symbol}</b> <Text type="secondary" style={{fontSize:11}}>/USDT</Text></div>
          </div>
        </Space>
      ),
    },
    {
      title: '现价',
      dataIndex: 'price',
      width: 132,
      align: 'right',
      render: v => <Text strong style={{ whiteSpace: 'nowrap', fontSize: 13 }}>{formatPrice(v)}</Text>,
      sorter: (a,b) => a.price - b.price,
    },
    {
      title: '24h涨跌',
      dataIndex: 'pct_24h',
      width: 100,
      align: 'right',
      render: v => (
        <span style={{ color: v>=0 ? 'var(--down)' : 'var(--up)', fontWeight: 600 }}>
          {v>=0?'+':''}{v?.toFixed(2)}%
        </span>
      ),
      sorter: (a,b) => a.pct_24h - b.pct_24h,
    },
    {
      title: '24h成交额',
      dataIndex: 'volume_24h',
      width: 110,
      align: 'right',
      render: v => <Text type="secondary" style={{fontSize:12}}>{formatVolume(v)}</Text>,
      sorter: (a,b) => a.volume_24h - b.volume_24h,
    },
    {
      // 原来这里是「量化评分」+ 进度条 + 可排序。那套权重没有依据、也没回测过，
      // 做成可排序的分数等于引导用户按它挑币（10 个币里 75 对同分、其中 55 对改权重也分不开）。
      // 改成直接展示两边各有几条条件成立，把判断留给用户。
      title: '多空条件',
      width: 120,
      align: 'center',
      render: (_, r) => (
        <Space size={4} direction="vertical" style={{ fontSize: 12, lineHeight: 1.5 }}>
          <span style={{ color: 'var(--down)', fontWeight: 600 }}>偏多 {r.bull_score > 0 ? `${(r.bull_conditions||[]).length} 项` : '—'}</span>
          <span style={{ color: 'var(--up)', fontWeight: 600 }}>偏空 {r.bear_score > 0 ? `${(r.bear_conditions||[]).length} 项` : '—'}</span>
        </Space>
      ),
    },
    {
      title: '条件偏向',
      dataIndex: 'signal',
      width: 110,
      align: 'center',
      render: (s) => signalMeta[s] ? (
        <Tooltip title={signalMeta[s].tip}>
          <Tag color={signalMeta[s].color} style={{margin:0}}>
            {signalMeta[s].icon} {signalMeta[s].label}
          </Tag>
        </Tooltip>
      ) : '-',
      filters: Object.entries(signalMeta).map(([k,v])=>({text:v.label,value:k})),
      onFilter: (v, r) => r.signal === v,
    },
    {
      title: '技术面条件',
      render: (_, r) => {
        const bull = r.bull_conditions || [];
        const bear = r.bear_conditions || [];
        if (!bull.length && !bear.length) return <Text type="secondary" style={{fontSize:11}}>无</Text>;
        return (
          <Space size={[4,4]} wrap>
            {bull.map((c,i)=>(
              <Tag key={'b'+i} color="green" style={{margin:0,fontSize:11}}>{c}</Tag>
            ))}
            {bear.map((c,i)=>(
              <Tag key={'s'+i} color="red" style={{margin:0,fontSize:11}}>{c}</Tag>
            ))}
          </Space>
        );
      },
    },
    {
      // 数据新鲜度单列出来。原来 updated_at 写的是「计算时间」，所以一个 K 线停在
      // 两年前的币，更新时间看起来和 BTC 一样新，问题完全不自暴。
      title: '数据截止',
      dataIndex: 'data_asof',
      width: 118,
      align: 'center',
      render: (v, r) => {
        const bad = r.data_ok === false;
        const issues = r.data_issues || [];
        const day = (v || '').slice(0, 10);   // 完整时间放 tooltip，列里只留日期
        return (
          <Tooltip title={issues.length ? issues.join('；') : `两周期数据均为最新已收盘 K 线（${v}）`}>
            <div style={{ fontSize: 11, lineHeight: 1.4 }}>
              <div style={{ color: bad ? 'var(--up)' : '#8c8c8c', fontWeight: bad ? 600 : 400 }}>
                {bad ? '⚠ ' : ''}{day || '-'}
              </div>
              <div style={{ color: bad ? 'var(--up)' : '#bfbfbf', fontSize: 10 }}>
                {bad ? (issues[0] || '数据停更') : 'UTC 日线'}
              </div>
            </div>
          </Tooltip>
        );
      },
    },
  ];

  const pct = progress.total > 0 ? Math.round(progress.done / progress.total * 100) : 0;

  return (
    <div>
      <div style={{ marginBottom: 16, display:'flex', justifyContent:'space-between', alignItems:'flex-start' }}>
        <div>
          <Title level={4} style={{ margin: 0, fontWeight: 700 }}>
            <DollarCircleOutlined style={{ color:'#f7931a' }}/> 加密货币
            <Tag color="orange" style={{ marginLeft: 8, fontWeight:'normal' }}>技术面快照</Tag>
          </Title>
          <Text type="secondary" style={{ fontSize: 12 }}>
            币安现货行情 · 均线/MACD/RSI/BOLL/量价条件统计 · <Text type="warning" style={{fontSize:12}}>未回测，不构成交易建议</Text>
          </Text>
        </div>
        <Button icon={loading ? <Spin size="small"/> : <ReloadOutlined/>} onClick={loadData} loading={loading}>
          重新分析
        </Button>
      </div>

      <Alert
        type="info" showIcon
        message="这是技术指标快照，不是策略信号"
        description="本页只统计「哪些技术条件成立」，条件权重未经参数检验，也没有回测和样本外验证。它不能用来判断涨跌，也不含杠杆、仓位、止损止盈建议。真正在跑的加密策略见「模拟盘」页（V4.0.1，四币 4H，走步校准）。"
        style={{ marginBottom: 16 }}
      />

      {staleList.length > 0 && (
        <Alert
          type="warning" showIcon
          style={{ marginBottom: 16 }}
          message={`${staleList.length} 个币的行情数据已停止更新，已退出统计与排名`}
          description={(
            <div style={{ fontSize: 12, lineHeight: 1.7 }}>
              {staleList.map(r => (
                <div key={r.pair}>
                  <b>{r.symbol}</b>：{r.data_asof} · {(r.data_issues||[]).join('；')}
                </div>
              ))}
              <div style={{ marginTop: 4, color: '#8c8c8c' }}>
                通常是对应资产换了交易符号（如 MATIC→POL、RNDR→RENDER），旧符号接口仍返回但 K 线已冻结。
              </div>
            </div>
          )}
        />
      )}

      {/* 整体条件分布 */}
      <Row gutter={16} style={{ marginBottom: 16 }}>
        <Col span={8}>
          <Card size="small" bodyStyle={{ padding: '16px 20px', background: bullCount > bearCount ? 'var(--down-soft)' : (bearCount>bullCount?'var(--up-soft)':'#FAFAFA') }}>
            <Statistic
              title="整体条件偏向"
              value={marketBias > 10 ? '偏多' : marketBias < -10 ? '偏空' : '中性'}
              valueStyle={{
                color: marketBias > 10 ? 'var(--down)' : marketBias < -10 ? 'var(--up)' : '#8c8c8c',
                fontSize: 24, fontWeight: 700 }}
              suffix={<span style={{fontSize:14}}>({marketBias>=0?'+':''}{marketBias})</span>}
            />
          </Card>
        </Col>
        <Col span={8}>
          <Card size="small" bodyStyle={{ padding: '16px 20px', background:'var(--down-soft)' }}>
            <Statistic
              title="偏多（含强偏多）"
              value={bullCount}
              suffix="个"
              prefix={<RocketOutlined style={{color:'var(--down)'}}/>}
              valueStyle={{ color:'var(--down)', fontSize:28, fontWeight:700 }}
            />
          </Card>
        </Col>
        <Col span={8}>
          <Card size="small" bodyStyle={{ padding: '16px 20px', background:'var(--up-soft)' }}>
            <Statistic
              title="偏空（含强偏空）"
              value={bearCount}
              suffix="个"
              prefix={<WarningOutlined style={{color:'var(--up)'}}/>}
              valueStyle={{ color:'var(--up)', fontSize:28, fontWeight:700 }}
            />
          </Card>
        </Col>
      </Row>

      {sourceError && (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 16, borderRadius: 14 }}
          message="行情源不可用"
          description={(
            <div style={{ fontSize: 12, lineHeight: 1.8 }}>
              <div>取数地址：<Text code>{sourceError.source || '未知'}</Text></div>
              <div>最近异常：{sourceError.detail || '未记录'}</div>
              <div>本页的技术面统计依赖币安现货行情；线上读本机每小时推送的行情快照（Render 出口直连会被 418 拦，已关闭），快照不可用时整页无数据。加密模拟盘（V4.0.1）不受影响，它走本机管线与简报数据。</div>
            </div>
          )}
        />
      )}

      {feedMeta && feedMeta.stale && (
        <Alert
          type="warning" showIcon
          style={{ marginBottom: 16 }}
          message={`行情快照已过期（生成于 ${fmtFeedAge(feedMeta.age_sec)}）`}
          description={`快照由本机每小时推一次，最近一次 ${fmtFeedTime(feedMeta.generated_at) || '未知'}。本机中继可能没在运行，下面的现价与指标是过期数据。`}
        />
      )}
      {feedMeta && feedMeta.pairs != null && feedMeta.total != null && feedMeta.pairs < feedMeta.total && (
        <Alert
          type="warning" showIcon
          style={{ marginBottom: 16 }}
          message={`本轮只取到 ${feedMeta.pairs}/${feedMeta.total} 个币的行情`}
          description={Object.keys(feedMeta.errors || {}).length
            ? `缺失：${Object.entries(feedMeta.errors || {}).map(([k, v]) => `${k}（${v}）`).join('、')}`
            : '缺失币种本轮不展示。'}
        />
      )}

      {loading && (
        <Card style={{ marginBottom: 16 }}>
          <div style={{ textAlign:'center', padding: '8px 0' }}>
            <Spin />
            <div style={{ marginTop: 12 }}>
              <Progress percent={pct} size="small" style={{maxWidth:400, margin:'0 auto'}} />
              <Text type="secondary" style={{fontSize:12, display:'block', marginTop:8}}>
                正在分析币种... {progress.done}/{progress.total}
              </Text>
            </div>
          </div>
        </Card>
      )}

      <Card bodyStyle={{ padding: 0 }}>
        <Table
          columns={columns}
          dataSource={data}
          rowKey="pair"
          size="middle"
          scroll={{ x: 1100 }}
          pagination={{ pageSize: 20, showSizeChanger: false }}
          rowClassName={(r) => r.data_ok === false ? 'row-stale'
            : (r.signal === 'strong_bull' || r.signal === 'bull') ? 'row-bull'
            : (r.signal === 'strong_bear' || r.signal === 'bear') ? 'row-bear' : ''}
          locale={{ emptyText: loading ? '正在加载数据...' : (sourceError ? '行情源不可用（见上方说明）' : '暂无数据') }}
        />
      </Card>

      {lastUpdate && (
        <div style={{ textAlign:'right', marginTop:8, fontSize:11, color:'#999' }}>
          分析于 {lastUpdate}
          {feedMeta?.generated_at ? ` · 行情快照 ${fmtFeedTime(feedMeta.generated_at)} 生成（${fmtFeedAge(feedMeta.age_sec)}）` : ''}
          {data.length > 0 && data[0].data_asof ? ` · 日线数据截止 ${data[0].data_asof}` : ''}
          {' · 数据来源 Binance（仅用已收盘 K 线）'}
        </div>
      )}

      <style>{`
        .row-bull { background:#f6ffed44 !important; }
        .row-bull:hover td { background:#f6ffed99 !important; }
        .row-bear { background:#fff1f044 !important; }
        .row-bear:hover td { background:#fff1f099 !important; }
        .row-stale td { opacity: .55; }
      `}</style>
    </div>
  );
}
