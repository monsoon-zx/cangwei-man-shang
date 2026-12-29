import React, { useState, useEffect } from 'react';
import {
  Row, Col, Card, Table, Tag, Progress, Typography, Space, Button, Tooltip, Spin, Divider, Alert,
} from 'antd';
import {
  ReloadOutlined, FireOutlined, RiseOutlined, InfoCircleOutlined, ArrowUpOutlined, ArrowDownOutlined,
  FundViewOutlined, CheckCircleOutlined, FallOutlined,
} from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import ReactECharts from 'echarts-for-react';
import { useAuth, isAdminUser } from '../auth';
import { getOverview, triggerSync } from '../api';
import { useIsMobile } from '../utils/useIsMobile';

const { Title, Text } = Typography;

const signalMeta = {
  buy: { label: '买入', color: 'var(--up)', bg: 'var(--up-soft)', icon: '' },
  watch: { label: '关注', color: 'var(--warn)', bg: 'var(--warn-soft)', icon: '' },
  hold: { label: '持有', color: 'var(--accent)', bg: 'var(--accent-soft)', icon: '' },
  sell: { label: '减仓', color: 'var(--down)', bg: 'var(--down-soft)', icon: '' },
};

function IndexCard({ item }) {
  const isUp = item.pct_chg >= 0;
  const color = isUp ? 'var(--up)' : 'var(--down)';
  return (
    <Card className="mini-chart-card" style={{ height: '100%' }}>
      <Text type="secondary" style={{ fontSize: 11, fontWeight: 500, display: 'block', whiteSpace: 'nowrap' }}>{item.name}</Text>
      <div style={{ fontSize: 16, lineHeight: 1.35, fontWeight: 700, color: '#1A1A1E', fontFamily: 'var(--font-mono)', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap', letterSpacing: '-0.02em' }}>
        {item.close?.toFixed(2)}
      </div>
      <div style={{ fontSize: 11, lineHeight: 1.3, fontWeight: 600, color, fontFamily: 'var(--font-mono)', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
        {isUp ? '+' : ''}{item.pct_chg?.toFixed(2)}%
      </div>
    </Card>
  );
}

function BreakdownBar({ label, score, color, weight, detail, contribution }) {
  const pct = Math.max(0, Math.min(100, Number(score) || 0));
  const tip = `${label} ${pct.toFixed(2)} 分 × ${weight} = ${Number(contribution || 0).toFixed(2)}°` + (detail ? `（${detail}）` : '');
  return (
    <Tooltip title={tip}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 2, whiteSpace: 'nowrap' }}>
          <span style={{ fontSize: 10, color: '#8E8E93', lineHeight: 1.3 }}>{label}</span>
          <span style={{ fontSize: 9, color: '#98A2B3', lineHeight: 1.3 }}>{weight}</span>
        </div>
        <div style={{ fontSize: 12, fontWeight: 600, color: '#344054', fontFamily: 'var(--font-mono)', fontVariantNumeric: 'tabular-nums', lineHeight: 1.35 }}>{pct.toFixed(2)}</div>
        <div style={{ height: 3, borderRadius: 2, background: '#EEF1F6', marginTop: 4, overflow: 'hidden' }}>
          <div style={{ width: pct + '%', height: '100%', borderRadius: 2, background: color }} />
        </div>
        <div style={{ fontSize: 9, color: '#98A2B3', fontFamily: 'var(--font-mono)', fontVariantNumeric: 'tabular-nums', marginTop: 3, lineHeight: 1.2, whiteSpace: 'nowrap' }}>+{Number(contribution || 0).toFixed(2)}°</div>
      </div>
    </Tooltip>
  );
}

export default function Dashboard() {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const { user } = useAuth();
  const [syncing, setSyncing] = useState(false);
  const navigate = useNavigate();
  const isMobile = useIsMobile();

  const load = async () => {
    setLoading(true);
    setError(null);
    try { setData(await getOverview()); }
    catch (e) { setError(e.response?.data?.error || '市场数据暂不可用，请稍后重试。'); }
    finally { setLoading(false); }
  };
  useEffect(() => { load(); }, []);

  const handleSync = async () => {
    setSyncing(true);
    try {
      await triggerSync();
      setTimeout(load, 2500);
    } catch (e) {
      setError(e.response?.data?.error || '同步失败');
    } finally { setSyncing(false); }
  };

  if (loading) return <div style={{ textAlign: 'center', padding: 120 }}><Spin size="large" /></div>;
  if (error) return <Alert showIcon type="warning" message={error} action={<Button onClick={load}>重试</Button>} />;
  if (!data) return null;

  const t = data.temperature;
  const amountWanYi = (t.total_amount / 10000).toFixed(2);

  // 四维加权分解：贡献 = 分数 × 权重，四段贡献之和即总分（弧长按各自贡献分段着色）
  const tempParts = (t.breakdown || []).map(b => {
    const w = parseFloat(b.weight) > 0 ? parseFloat(b.weight) / 100 : 0;
    const score = Math.max(0, Math.min(100, Number(b.score) || 0));
    return { ...b, w, contribution: score * w };
  });
  // 仪表盘轴线段：[累计贡献/100, 该维颜色]，最后补灰轨到 100
  const arcStops = [];
  let acc = 0;
  for (const p of tempParts) {
    if (p.contribution <= 0) continue;
    acc += p.contribution;
    arcStops.push([Math.min(1, acc / 100), p.color]);
  }
  if (acc < 100) arcStops.push([1, '#EEF1F6']);

  // 温度计gauge：不用指针 —— 弧长 = 四维加权贡献，按维度分段着色，拼起来就是总分
  const tempOption = {
    series: [{
      type: 'gauge',
      startAngle: 210, endAngle: -30,
      min: 0, max: 100, splitNumber: 5,
      radius: '92%', center: ['50%', '58%'],
      axisLine: { roundCap: false, lineStyle: { width: 9, color: arcStops } },
      progress: { show: false },
      axisTick: {
        show: true, distance: 5, length: 3, splitNumber: 4,
        lineStyle: { color: '#D5DAE3', width: 1 },
      },
      splitLine: {
        show: true, distance: 5, length: 7,
        lineStyle: { color: '#AEB6C4', width: 1.4 },
      },
      axisLabel: {
        show: true, distance: 19, color: '#98A2B3', fontSize: 9, fontFamily: 'Inter',
        formatter: v => (v % 20 === 0 ? v : ''),
      },
      // 无指针、无节点：弧长就是四维加权贡献之和，与下方四列同色对应
      pointer: { show: false },
      anchor: { show: false },
      title: { show: false },
      detail: {
        valueAnimation: true, fontSize: 30, fontWeight: 700, offsetCenter: [0, '26%'],
        formatter: () => t.value + '°', color: '#1A1A1E', fontFamily: 'Inter',
      },
      data: [{ value: t.value }],
    }],
  };

  // 行业涨跌（横向条形图，显示涨跌TOP各5）
  const sectorUp = [...(data.sectors||[])].sort((a,b) => (b.change_pct||0) - (a.change_pct||0)).slice(0, 5);
  const sectorDown = [...(data.sectors||[])].sort((a,b) => (a.change_pct||0) - (b.change_pct||0)).slice(0, 5);
  const sectorsForChart = [...sectorDown.reverse(), ...sectorUp];
  const sectorOption = {
    grid: { left: 68, right: 36, top: 2, bottom: 2 },
    xAxis: { type: 'value', show: false, min: (v) => Math.floor(v.min - 0.3), max: (v) => Math.ceil(v.max + 0.3) },
    yAxis: { type: 'category', data: sectorsForChart.map(s => s.sector_name),
      axisLine: { show: false }, axisTick: { show: false }, axisLabel: { fontSize: 10, color: '#475467' }
    },
    tooltip: { trigger: 'axis', backgroundColor: 'rgba(16,24,40,0.9)', borderWidth:0, textStyle:{color:'#fff',fontSize:11} },
    series: [{
      type: 'bar', data: sectorsForChart.map(s => ({
        value: +(s.change_pct||0).toFixed(2),
        itemStyle: { color: (s.change_pct||0) >= 0 ? '#E25C55' : '#2A9D7C', borderRadius: (s.change_pct||0) >= 0 ? [0,3,3,0] : [3,0,0,3] }
      })),
      barWidth: 10,
      label: { show: true, position: 'right', formatter: '{c}%', fontSize: 9, color: '#667085', fontWeight: 500 },
    }],
  };

  const pctColor = (v) => v === null || v === undefined ? '#8E8E93' : v >= 0 ? 'var(--up)' : 'var(--down)';
  const formatPct = (v) => v === null || v === undefined ? '-' : (v >= 0 ? '+' : '') + v.toFixed(2) + '%';

  const topCols = [
    { title: '#', width: 48, align: 'center', render: (_, __, i) => (
      <span style={{
        width: 20, height: 20, borderRadius: 5, display: 'inline-flex',
        alignItems: 'center', justifyContent: 'center', fontSize: 10, fontWeight: 700,
        background: i < 3 ? 'var(--up-soft)' : i < 6 ? 'var(--warn-soft)' : '#f2f4f7',
        color: i < 3 ? 'var(--up)' : i < 6 ? 'var(--warn)' : '#3A3A3C',
      }}>{i+1}</span>
    )},
    { title: '股票', dataIndex: 'name', render: (v, r) => (
      <div>
        <a onClick={() => navigate('/stock/' + r.code)} style={{ fontWeight: 600, fontSize: 13, color: '#1A1A1E', whiteSpace: 'nowrap' }}>{v}</a>
        <div style={{ fontSize: 10, color: '#8E8E93', fontFamily: 'var(--font-mono)' }}>{r.code}</div>
      </div>
    )},
    { title: '现价', dataIndex: 'close', align: 'right', width: 84,
      render: (v, r) => <Text style={{ fontWeight: 600, fontSize: 13, fontFamily: 'var(--font-mono)', fontVariantNumeric: 'tabular-nums', color: pctColor(r.pct_chg), whiteSpace: 'nowrap' }}>{v?.toFixed(2)}</Text>
    },
    { title: '今日', dataIndex: 'pct_chg', align: 'right', width: 88,
      render: v => <Text style={{ fontWeight: 600, fontSize: 12, fontFamily: 'var(--font-mono)', color: pctColor(v), whiteSpace: 'nowrap' }}>{formatPct(v)}</Text>,
      sorter: (a,b) => (a.pct_chg||0) - (b.pct_chg||0),
    },
    { title: '7日', dataIndex: 'pct_7d', align: 'right', width: 88,
      render: v => <Text style={{ fontWeight: 600, fontSize: 12, fontFamily: 'var(--font-mono)', color: pctColor(v), whiteSpace: 'nowrap' }}>{formatPct(v)}</Text>,
      sorter: (a,b) => (a.pct_7d||0) - (b.pct_7d||0),
    },
    { title: 'PE', dataIndex: 'pe', align: 'right', width: 92,
      render: v => <Text type="secondary" style={{ fontSize: 12, fontFamily: 'var(--font-mono)', whiteSpace: 'nowrap' }}>{v?.toFixed(2)}x</Text> },
    { title: '综合分', dataIndex: 'total_score', width: 128, align: 'center',
      sorter: (a,b)=>a.total_score-b.total_score, defaultSortOrder: 'descend',
      render: v => (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <Progress percent={v} size="small" showInfo={false}
            strokeColor={v >= 75 ? 'var(--up)' : v >= 65 ? 'var(--warn)' : 'var(--accent)'}
            style={{ flex: 1 }}
          />
          <span className={'score-badge ' + (v>=70?'score-high':v>=60?'score-mid':'score-low')}>{Number(v).toFixed(2)}</span>
        </div>
      )
    },
    { title: '分项', align: 'center', width: 172, render: (_, r) => (
      <Space size={3}>
        <Tooltip title="盈利动量"><span style={{ fontSize: 11, color: 'var(--down)', fontWeight: 600 }}>{Number(r.quality).toFixed(2)}</span></Tooltip>
        <Text type="secondary" style={{ fontSize: 9 }}>·</Text>
        <Tooltip title="估值"><span style={{ fontSize: 11, color: 'var(--up)', fontWeight: 600 }}>{Number(r.valuation).toFixed(2)}</span></Tooltip>
        <Text type="secondary" style={{ fontSize: 9 }}>·</Text>
        <Tooltip title="资金面(观察位)"><span style={{ fontSize: 11, color: 'var(--accent)', fontWeight: 600 }}>{Number(r.technical).toFixed(2)}</span></Tooltip>
      </Space>
    )},
    { title: '信号', dataIndex: 'signal', width: 88, align: 'center',
      render: s => <span className={'signal-badge signal-'+s} style={{whiteSpace:'nowrap'}}>{signalMeta[s]?.label}</span>
    },
  ];

  const signalTotal = data.total_stocks;

  return (
    <div>
      {/* 标题行 */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: isMobile ? 'flex-start' : 'center', marginBottom: 12, flexDirection: isMobile ? 'column' : 'row', gap: isMobile ? 8 : 0 }}>
        <div>
          <Title level={isMobile ? 5 : 4} style={{ margin: 0, fontWeight: 700 }}>今日市场</Title>
          <Text type="secondary" style={{ fontSize: 12 }}>{data.date} · {data.total_stocks}只股票 · 收盘数据</Text>
        </div>
          <Button icon={<ReloadOutlined spin={syncing}/>} onClick={isAdminUser(user) ? handleSync : load} loading={syncing} size={isMobile ? "small" : "middle"}>
          {syncing ? '同步中' : isAdminUser(user) ? '触发同步' : '刷新数据'}
        </Button>
      </div>

      {/* 指数一行：7 张卡等分；窄屏自动折行，不靠 Col 的 24 栅格硬除（7 除不尽会留空列） */}
      <div style={{
        display: 'grid',
        gridTemplateColumns: isMobile ? 'repeat(2, minmax(0, 1fr))' : 'repeat(auto-fit, minmax(104px, 1fr))',
        gap: 8,
        marginBottom: 12,
      }}>
        {data.indices.map(idx => <IndexCard key={idx.code} item={idx} />)}
      </div>

      {/* 温度计6 + 信号分布(含行业涨跌)18  等分 */}
      <Row gutter={[10,10]} style={{ marginBottom: 12 }}>
        {/* 市场温度计 */}
        <Col xs={24} lg={8}>
          <Card
            title={
              <Space size={6}>
                <FundViewOutlined style={{color:'var(--warn)'}}/>
                <span style={{fontSize:13,fontWeight:600}}>市场温度</span>
                <Tag style={{
                  fontSize:10, padding:'0 6px', borderRadius:10, lineHeight:'16px',
                  background:t.color+'15', color:t.color, border:'none', fontWeight:600,
                }}>{t.label}</Tag>
              </Space>
            }
            extra={
              <Tooltip title={
                <div style={{maxWidth:260,fontSize:12,lineHeight:1.7}}>
                  <div style={{fontWeight:600,marginBottom:4}}>四维加权评分：</div>
                  <div>估值30% · 资金35% · 趋势20% · 情绪15%</div>
                  <div style={{marginTop:4,color:'#8E8E93'}}>
                    资金面看两市成交额+行业资金集中度，
                    趋势看指数均线位置，情绪看当日涨跌比
                  </div>
                </div>
              }><InfoCircleOutlined style={{color:'#8E8E93',fontSize:13}}/></Tooltip>
            }
            className="temp-card"
            style={{ height: '100%' }}
          >
            {/* 温度计居中 */}
            <div style={{ display:'flex', justifyContent:'center' }}>
              <ReactECharts option={tempOption} style={{ width: 204, height: 190 }} />
            </div>
            {/* 成交额 + 建议仓位：两列放大 */}
            <div style={{ display:'flex', gap: 8 }}>
              <div style={{ flex: 1, minWidth: 0, textAlign:'center', padding:'2px 0' }}>
                <div style={{ fontSize: 11, color: '#8E8E93', lineHeight: 1.4 }}>全市场成交</div>
                <div style={{ lineHeight: 1.3, whiteSpace:'nowrap' }}>
                  <span style={{ fontSize: 23, fontWeight: 700, color: '#1A1A1E', fontFamily: 'var(--font-mono)', fontVariantNumeric: 'tabular-nums' }}>{amountWanYi}</span>
                  <span style={{ fontSize: 12, color: '#8E8E93', marginLeft: 3 }}>万亿</span>
                </div>
              </div>
              <div style={{ flex: 1, minWidth: 0, textAlign:'center', padding:'2px 0', borderRadius: 12, background: 'var(--accent-soft)' }}>
                <div style={{ fontSize: 11, color: 'var(--accent)', opacity: 0.75, lineHeight: 1.4 }}>建议仓位</div>
                <div style={{ fontSize: 21, fontWeight: 700, color: 'var(--accent)', fontFamily: 'var(--font-mono)', lineHeight: 1.3, whiteSpace: 'nowrap' }}>{t.suggested_position}</div>
              </div>
            </div>
            {/* 四维分解：标签+权重、分数、3px 细条、加权贡献（四项相加 = 温度） */}
            <div style={{ display:'flex', gap: 8, paddingTop: 10, borderTop: '1px solid #F0F1F4' }}>
              {tempParts.map(b => <BreakdownBar key={b.label} {...b} />)}
            </div>
          </Card>
        </Col>

        {/* 信号分布 + 行业涨跌（整合） */}
        <Col xs={24} lg={16}>
          <Card
            title={
              <Space size={8}>
                <CheckCircleOutlined style={{color:'var(--accent)'}}/>
                <span style={{fontSize:13,fontWeight:600}}>信号分布</span>
                <Text type="secondary" style={{fontSize:11,fontWeight:400}}>· 行业来源：新浪财经行业板块</Text>
              </Space>
            }
            bodyStyle={{ padding: '12px 16px' }}
            style={{ height: '100%' }}
          >
            {/* 信号数字行 */}
            <Row gutter={0} style={{ textAlign: 'center', marginBottom: 8 }}>
              {['buy','watch','hold','sell'].map(key => {
                const meta = signalMeta[key];
                const count = data.signal_counts[key] || 0;
                const pct = Math.round(count/signalTotal*100);
                return (
                  <Col key={key} span={6}>
                    <div style={{ fontSize: 22, fontWeight: 700, color: meta.color, fontFamily: 'var(--font-mono)', lineHeight: 1 }}>{count}</div>
                    <div className={'signal-badge signal-'+key} style={{ margin: '6px auto 2px', fontSize: 10 }}>
                      {meta.label}
                    </div>
                    <Text type="secondary" style={{ fontSize: 10 }}>{pct}%</Text>
                  </Col>
                );
              })}
            </Row>
            <Divider style={{ margin: '8px 0' }} />
            {/* 行业涨跌条形图（整合到信号分布卡片） */}
            <div>
              <Row gutter={12}>
                <Col xs={24} md={14}>
                  <Text type="secondary" style={{ fontSize: 11, fontWeight: 500 }}><RiseOutlined style={{color:'var(--up)',fontSize:11,marginRight:2}}/>行业涨跌（实时）</Text>
                  <ReactECharts option={sectorOption} style={{ height: 170, marginTop: 2 }} />
                </Col>
                <Col xs={24} md={10}>
                  {/* 资金流向 */}
                  <Text type="secondary" style={{ fontSize: 11, fontWeight: 500 }}><FireOutlined style={{color:'var(--warn)',fontSize:11,marginRight:2}}/>行业资金方向</Text>
                  <div style={{ marginTop: 6 }}>
                    <Text style={{fontSize:10,color:'var(--up)',fontWeight:600}}>▲ 净流入 TOP3</Text>
                    {(t.top_flow_sectors||[]).slice(0,3).map((s,i) => (
                      <div key={'in'+i} style={{ display:'flex', justifyContent:'space-between', alignItems:'center', fontSize: 12, marginBottom: 3 }}>
                        <Text>{s.name}</Text>
                        <Text style={{color:'var(--up)',fontFamily:'var(--font-mono)',fontWeight:600}}>+{s.net_inflow}亿</Text>
                      </div>
                    ))}
                    {(t.top_flow_sectors||[]).length === 0 && (
                      <Text type="secondary" style={{fontSize:11}}>无明显净流入</Text>
                    )}
                    <div style={{marginTop:6,borderTop:'1px dashed #E8E8ED',paddingTop:6}}>
                      <Text style={{fontSize:10,color:'var(--down)',fontWeight:600}}>▼ 净流出 TOP3</Text>
                      {(t.worst_flow_sectors||[]).slice(0,3).map((s,i) => (
                        <div key={'out'+i} style={{ display:'flex', justifyContent:'space-between', alignItems:'center', fontSize: 12, marginBottom: 2 }}>
                          <Text type="secondary">{s.name}</Text>
                          <Text style={{color:'var(--down)',fontFamily:'var(--font-mono)',fontWeight:600}}>{s.net_inflow}亿</Text>
                        </div>
                      ))}
                    </div>
                  </div>
                </Col>
              </Row>
            </div>
          </Card>
        </Col>
      </Row>

      {/* TOP10 */}
      <Card
        title={
          <Space size={8}>
            <FireOutlined style={{ color: 'var(--up)' }}/>
            <span style={{ fontSize: 14, fontWeight: 600 }}>TOP 10 推荐</span>
            <Tag color="red" style={{ margin: 0 }}>{data.top_stocks.length}只</Tag>
          </Space>
        }
        extra={<a onClick={() => navigate('/signals')} style={{ fontSize: 13 }}>查看全部 →</a>}
      >
        <Table
          columns={topCols}
          className="top-stocks-table"
          dataSource={data.top_stocks}
          rowKey="code"
          pagination={false}
          size={isMobile ? "small" : "middle"}
          scroll={{ x: 920 }}
          onRow={(r) => ({ style: { cursor: 'pointer' }, onClick: () => navigate('/stock/' + r.code) })}
        />
      </Card>
    </div>
  );
}
