import React, { useEffect, useState } from 'react';
import { Alert, Button, Card, Col, Empty, Row, Space, Statistic, Table, Tabs, Typography } from 'antd';
import ReactECharts from 'echarts-for-react';
import { useNavigate, useParams } from 'react-router-dom';
import { getPaper } from '../api';

const positionColumns = [
  { title: '标的', dataIndex: 'symbol' },
  { title: '名称', dataIndex: 'name' },
  { title: '方向', dataIndex: 'side' },
  { title: '数量', dataIndex: 'quantity' },
  { title: '价格', dataIndex: 'price' },
  { title: '仓位 (%)', dataIndex: 'weight', render: value => value == null ? '—' : value.toFixed(2) },
];
const tradeColumns = [
  { title: '成交时间', dataIndex: 'date' },
  { title: '标的', dataIndex: 'symbol' },
  { title: '方向', dataIndex: 'side' },
  { title: '数量', dataIndex: 'quantity' },
  { title: '成交价', dataIndex: 'price' },
];
const sources = {
  'ashare-ledger': 'A 股模拟盘账本',
  'crypto-brief': '加密公开简报',
  'crypto-ledger': '加密本地账本',
};

function PaperTable({ rows, columns, emptyText }) {
  if (!rows?.length) {
    return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={rows ? emptyText : '暂无数据'} />;
  }
  const data = rows.map((row, index) => ({ ...row, key: index }));
  return <Table size="small" dataSource={data} pagination={false} scroll={{ x: 'max-content' }}
    columns={columns.map(column => ({ render: value => value ?? '—', ...column }))} />;
}

export function PaperPanel({ market }) {
  const [result, setResult] = useState(null);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let active = true;
    setResult(null);
    getPaper(market).then(data => {
      if (active) setResult({ data });
    }).catch(() => {
      if (active) setResult({ error: '读取模拟盘失败，请重试。' });
    });
    return () => { active = false; };
  }, [market, refresh]);

  const refreshButton = <Button onClick={() => setRefresh(value => value + 1)}>刷新</Button>;
  if (!result) return <Card loading />;
  if (result.error) return <Alert type="error" showIcon message={result.error} action={refreshButton} />;

  const { data } = result;
  if (!data.available) return <Alert type="info" showIcon message={data.notice} action={refreshButton} />;

  const chart = {
    tooltip: { trigger: 'axis' },
    grid: { left: 78, right: 24, top: 18, bottom: 45 },
    xAxis: { type: 'category', data: data.curve.map(point => point.date), axisLabel: { hideOverlap: true } },
    yAxis: { type: 'value', scale: true },
    series: [{ type: 'line', name: data.curveLabel, data: data.curve.map(point => point.value), showSymbol: data.curve.length === 1 }],
  };

  return (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <Space wrap>
        <Typography.Text type="secondary">{sources[data.source]}{data.asOf && ` · 截至 ${data.asOf}`}</Typography.Text>
        {refreshButton}
      </Space>
      {data.notice && <Alert type="info" showIcon message={data.notice} />}
      <Row gutter={[12, 12]}>
        <Col xs={24} sm={12}>
          <Card>
            <Statistic title={data.nav == null ? '模拟权益' : '净值倍数'} value={data.nav ?? data.equity ?? '—'}
              precision={data.nav == null ? 2 : 4} suffix={data.nav == null ? data.currency : '×'} />
          </Card>
        </Col>
        <Col xs={24} sm={12}>
          <Card><Statistic title={data.drawdownLabel ?? '当前回撤'} value={data.drawdownPct ?? '—'}
            precision={2} suffix={data.drawdownPct == null ? undefined : '%'} /></Card>
        </Col>
      </Row>
      <Card title={data.curve.length ? data.curveLabel : '净值曲线'}>
        {data.curve.length ? <ReactECharts option={chart} style={{ height: 280 }} />
          : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无曲线数据" />}
      </Card>
      <Card title="持仓"><PaperTable rows={data.positions} columns={positionColumns} emptyText="空仓" /></Card>
      <Card title="最近成交"><PaperTable rows={data.trades} columns={tradeColumns} emptyText="暂无成交" /></Card>
      {data.report && <Card title="日报"><pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: 0 }}>{data.report}</pre></Card>}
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
    <Tabs
      activeKey={tab}
      onChange={changeTab}
      items={[
        { key: 'ashare', label: 'A 股模拟盘', children: <PaperPanel market="ashare" /> },
        { key: 'crypto', label: '加密模拟盘', children: <PaperPanel market="crypto" /> },
      ]}
    />
  );
}
