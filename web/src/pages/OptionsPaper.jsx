import React, { useEffect, useState } from 'react';
import { Alert, Button, Card, Col, Empty, Row, Space, Statistic, Table, Tag, Typography } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import ReactECharts from 'echarts-for-react';
import { getOptionsPaper } from '../api';

const usdt = value => value == null ? '—' : value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' USDT';
const time = value => new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
const actions = { buy: '买入', sell: '平仓', expiry: '到期结算' };

const tradeColumns = [
  { title: '时间（北京时间）', dataIndex: 'at', render: time },
  { title: '动作', dataIndex: 'action', render: action => <Tag>{actions[action]}</Tag> },
  { title: '合约', dataIndex: 'instrument' },
  { title: '标的指数', dataIndex: 'spot', render: usdt, align: 'right' },
  { title: '单价（USDT）', dataIndex: 'price', render: usdt, align: 'right' },
  { title: '手续费', dataIndex: 'fee', render: usdt, align: 'right' },
  { title: '已实现盈亏', dataIndex: 'pnl', render: usdt, align: 'right' },
];

function NavCurve({ curve }) {
  if (curve.length < 2) {
    return <Empty description={curve.length ? '只有一个记账日，至少两天才能绘制曲线' : '尚未开始记录'} />;
  }
  const points = [];
  curve.forEach(({ date, nav }, i) => {
    const t = Date.parse(date);
    if (i && t - Date.parse(curve[i - 1].date) > 86400000) points.push([t - 86400000, null]);
    points.push([t, nav]);
  });
  return <ReactECharts style={{ height: 240 }} notMerge option={{
    useUTC: true,
    grid: { left: 12, right: 28, top: 12, bottom: 10, containLabel: true },
    xAxis: { type: 'time', minInterval: 86400000, axisLabel: { formatter: '{MM}-{dd}' } },
    yAxis: { type: 'value', scale: true },
    tooltip: { trigger: 'axis', valueFormatter: v => v == null ? '缺失' : v.toFixed(6) },
    series: [{ name: '净值', type: 'line', data: points, symbolSize: 6, color: '#0052FF' }],
  }} />;
}

export default function OptionsPaper() {
  const [data, setData] = useState(null);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!loading) return;
    let active = true;
    getOptionsPaper().then(result => {
      if (active) { setData(result); setError(false); }
    }).catch(() => { if (active) setError(true); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [loading]);

  const position = data?.position;
  return (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      <Alert type="warning" showIcon message="BTC 期权模拟盘 · 非真实成交"
        description={data?.ruleStatus === 'pending' && '策略规则待讨论，暂未启用自动开仓'} />
      <Space wrap>
        <Button icon={<ReloadOutlined />} loading={loading} onClick={() => setLoading(true)}>刷新</Button>
        <Typography.Text type="secondary">每日北京时间 16:05 起采样，缺失日期不回填</Typography.Text>
      </Space>
      {error && <Alert showIcon type="error" message={data ? '刷新失败，以下为上次读取的记录' : '读取账本失败，请稍后刷新'} />}
      {data?.notice && <Alert showIcon type="info" message={data.notice} />}
      {!data && loading && <Card loading />}
      {data && <>
        <Card size="small">
          <Space wrap style={{ marginBottom: 12 }}>
            <Tag color="blue">虚拟本金 {usdt(data.initial)}</Tag>
            {data.asOf && <Typography.Text>最近行情采样 {time(data.asOf)}（北京时间）</Typography.Text>}
          </Space>
          <Row gutter={[16, 12]}>
            {[
              ['账户权益', usdt(data.equity)],
              ['可用现金', usdt(data.cash)],
              ['累计盈亏', usdt(data.pnl)],
              [`胜率（已结束 ${data.closed} 笔）`, data.winRate == null ? '—' : (data.winRate * 100).toFixed(1) + '%'],
            ].map(([title, value]) => (
              <Col xs={12} md={6} key={title}><Statistic title={title} value={value} valueStyle={{ fontSize: 19 }} /></Col>
            ))}
          </Row>
        </Card>
        <Card size="small" title="单位净值" extra={data.nav.toFixed(4)}>
          <NavCurve curve={data.curve} />
          {data.curve.length > 0 && <Typography.Text type="secondary">
            自 {data.curve[0].date} 起共 {data.curve.length} 个记账日。
          </Typography.Text>}
        </Card>
        <Card size="small" title="虚拟持仓">
          {position ? (
            <Space direction="vertical">
              <Typography.Text strong>{position.instrument}</Typography.Text>
              <Typography.Text>开仓 {time(position.openedAt)} · 到期 {time(position.expiry)}（北京时间）</Typography.Text>
              <Space wrap size="large">
                <span>含费成本 {usdt(position.cost)}</span>
                <span>估值 {usdt(position.value)}</span>
                <span>浮动盈亏 {usdt(position.value - position.cost)}</span>
              </Space>
            </Space>
          ) : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无虚拟持仓" />}
        </Card>
        <Card size="small" title="虚拟成交流水">
          <Table size="small" columns={tradeColumns} dataSource={data.trades} rowKey="at" scroll={{ x: 850 }}
            locale={{ emptyText: '暂无模拟成交' }} pagination={{ pageSize: 10, hideOnSinglePage: true }} />
        </Card>
      </>}
    </Space>
  );
}
