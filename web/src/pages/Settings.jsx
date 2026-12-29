import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  Card, Typography, Row, Col, Button, Space, Form,
  message, Divider, Tag, Alert, Descriptions, Progress, Modal, List, Table,
} from 'antd';
import {
  ReloadOutlined, DatabaseOutlined,
  CheckCircleOutlined, LoadingOutlined, CloseCircleOutlined, SyncOutlined,
  GlobalOutlined, ControlOutlined, ThunderboltOutlined, WalletOutlined,
} from '@ant-design/icons';
import api, { getStrategyOverview } from '../api';
import { useAuth, isAdminUser } from '../auth';
import { useNavigate } from 'react-router-dom';

const { Title, Text } = Typography;

const stageMeta = {
  init:      { label: '初始化',    color: 'var(--accent)' },
  list:      { label: '加载股票池', color: 'var(--accent)' },
  quote:     { label: '拉取行情',   color: 'var(--accent)' },
  kline:     { label: 'K线说明',    color: 'var(--purple)' },
  indicator: { label: '计算指标',   color: 'var(--purple)' },
  score:     { label: '评分说明',   color: 'var(--warn)' },
  pool:      { label: '更新关注池', color: 'var(--warn)' },
  done:      { label: '完成',      color: 'var(--down)', icon: <CheckCircleOutlined /> },
  error:     { label: '失败',      color: 'var(--up)', icon: <CloseCircleOutlined /> },
};

const wan = n => ((Number(n) || 0) / 10000).toFixed(2) + ' 万';
const fmtTime = v => (v ? new Date(v).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '—');

export default function Settings() {
  const navigate = useNavigate();
  const { refresh } = useAuth();
  const [syncing, setSyncing] = useState(false);
  const [syncModalOpen, setSyncModalOpen] = useState(false);
  const [syncProgress, setSyncProgress] = useState(0);
  const [syncStage, setSyncStage] = useState('');
  const [syncLogs, setSyncLogs] = useState([]);
  const [syncError, setSyncError] = useState(null);
  const [dsStatus, setDsStatus] = useState(null);
  const [dsLoading, setDsLoading] = useState(false);
  const [ov, setOv] = useState(null);
  const [ovLoading, setOvLoading] = useState(false);
  const [version, setVersion] = useState('');
  const esRef = useRef(null);
  const reconnectTimerRef = useRef(null);
  const reconnectAttemptsRef = useRef(0);

  const loadOverview = useCallback(async () => {
    setOvLoading(true);
    try { setOv(await getStrategyOverview()); }
    catch (e) { message.error(e.response?.data?.error || '加载策略与数据状态失败'); }
    finally { setOvLoading(false); }
  }, []);

  useEffect(() => {
    loadOverview();
    loadDataSource(false);
    fetch('/api/version').then(r => r.json()).then(v => setVersion(v.version)).catch(() => {});
    return () => {
      if (esRef.current) esRef.current.close();
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
    };
  }, [loadOverview]);

  const loadDataSource = async (force = false) => {
    setDsLoading(true);
    try {
      const r = await api.get('/datasource', { params: force ? { refresh: 1 } : {} }).then(r => r.data);
      setDsStatus(r);
    } catch(e) {}
    setDsLoading(false);
  };

  const addLog = useCallback((stage, msg, type='info') => {
    setSyncLogs(prev => [...prev.slice(-200), { key: Date.now()+Math.random(), stage, msg, type, time: new Date().toLocaleTimeString() }]);
  }, []);

  const connectSSE = useCallback(() => {
    const es = new EventSource('/api/sync/progress');
    esRef.current = es;

    es.onmessage = (ev) => {
      try {
        const data = JSON.parse(ev.data);
        if (data.type === 'done') {
          addLog('done', '行情快照刷新完成', 'ok');
          setSyncProgress(100);
          setSyncing(false);
          setSyncStage('done');
          es.close();
          esRef.current = null;
          reconnectAttemptsRef.current = 0;
          loadOverview();
          message.success('行情快照已刷新（不影响 K 线与评分）');
          return;
        }
        if (data.type === 'status') {
          if (data.running) setSyncing(true);
          return;
        }
        if (data.stage) {
          setSyncStage(data.stage);
          if (typeof data.percent === 'number') {
            setSyncProgress(p => data.percent < 0 ? p : Math.min(100, data.percent));
          }
          const logType = data.stage === 'error' ? 'error' : (data.stage === 'done' ? 'ok' : 'info');
          addLog(data.stage, data.message, logType);
        }
      } catch(e) {}
    };

    es.onerror = async () => {
      es.close();
      esRef.current = null;
      if (!isAdminUser(await refresh().catch(() => null))) return;
      if (reconnectAttemptsRef.current < 5 && syncing) {
        const delay = Math.min(1000 * Math.pow(2, reconnectAttemptsRef.current), 10000);
        reconnectAttemptsRef.current++;
        addLog('init', `连接中断，${delay/1000}秒后重连(${reconnectAttemptsRef.current}/5)...`, 'warn');
        reconnectTimerRef.current = setTimeout(connectSSE, delay);
      } else if (syncing) {
        addLog('error', '连接多次中断，刷新可能仍在后台运行，请稍后手动刷新查看', 'error');
        setSyncing(false);
      }
    };
  }, [addLog, syncing, loadOverview]);

  const handleSnapshotRefresh = async () => {
    setSyncing(true);
    setSyncError(null);
    setSyncLogs([]);
    setSyncProgress(0);
    setSyncStage('init');
    setSyncModalOpen(true);
    reconnectAttemptsRef.current = 0;
    addLog('init', '触发实时行情快照刷新（仅更新最新价/市值/PE，不更新 K 线与评分）...');

    try {
      const { data: startRes } = await api.post('/sync', { mode: 'incremental' });
      if (startRes.status === 'running') addLog('init', '刷新已在进行中，连接进度...', 'warn');
      connectSSE();
    } catch(e) {
      message.error(e.response?.data?.error || e.message);
      setSyncError(e.message);
      addLog('error', '启动失败: ' + e.message, 'error');
      setSyncing(false);
    }
  };

  const currentStageMeta = stageMeta[syncStage] || { label: '处理中', color: 'var(--accent)' };
  const ashare = ov?.ashare;
  const cryptoBrief = ov?.crypto?.brief;
  const cryptoFeed = ov?.crypto?.feed;
  const cryptoMarketColumns = [
    { title: '币种', dataIndex: 'coin', render: (v, r) => <Space size={6}><b>{v}</b>{r.close != null && <Text type="secondary" style={{ fontSize: 11 }}>{Number(r.close).toLocaleString()}</Text>}</Space> },
    { title: '方向', dataIndex: 'dir', width: 80, render: v => v === 'bull' || v === 'long' ? <Tag color="red">多头</Tag> : v === 'bear' || v === 'short' ? <Tag color="green">空头</Tag> : (v || '—') },
    { title: '波动档', dataIndex: 'vol', width: 76, render: v => v ? <Tag>{v}</Tag> : '—' },
    { title: '趋势评级', dataIndex: 'trend', width: 86, render: v => v || '—' },
    { title: '入场门控', dataIndex: 'gatePass', width: 96, render: v => v ? <Tag color="blue">通过</Tag> : <Tag>未通过</Tag> },
  ];

  return (
    <div>
      <div style={{ marginBottom: 16 }}>
        <Title level={4} style={{ margin: 0, fontWeight: 700 }}><ControlOutlined style={{color:'var(--accent)',marginRight:6}}/>策略配置</Title>
        <Text type="secondary" style={{ fontSize: 12 }}>
          查看 A股与加密货币的策略口径、数据链路新鲜度与行情源连通状态（本页仅管理员可见；具体参数旋钮不在网页端修改）
        </Text>
      </div>

      <Row gutter={[16,16]}>
        <Col xs={24} xl={12}>
          <Card
            title={<Space><DatabaseOutlined/>数据管理（A股）</Space>}
            extra={
              <Space>
                <Button size="small" icon={<ReloadOutlined />} onClick={loadOverview} loading={ovLoading}>刷新状态</Button>
                <Button
                  icon={syncing ? <LoadingOutlined /> : <ThunderboltOutlined />}
                  onClick={handleSnapshotRefresh}
                  loading={syncing}
                  type="primary"
                >
                  刷新行情快照
                </Button>
              </Space>
            }
          >
            <Descriptions column={1} size="small" labelStyle={{color:'var(--text-secondary)'}} contentStyle={{fontWeight:600}}>
              {ashare ? (
                <>
                  <Descriptions.Item label="选股池在池数量">{ashare.pool} 只（行情档案共 {ashare.stocks} 只）</Descriptions.Item>
                  <Descriptions.Item label="K线记录">{(ashare.klines / 10000).toFixed(2)} 万条 · 最新交易日 <Tag color="blue" style={{ margin: 0 }}>{ashare.klineDate || '—'}</Tag></Descriptions.Item>
                  <Descriptions.Item label="技术指标">{wan(ashare.indicators)} 条</Descriptions.Item>
                  <Descriptions.Item label="财务记录">{ashare.finance} 条</Descriptions.Item>
                  <Descriptions.Item label="最新评分">日期 <Tag color="purple" style={{ margin: 0 }}>{ashare.scoreDate || '—'}</Tag> · 覆盖 {ashare.scoreCount} 只</Descriptions.Item>
                </>
              ) : (
                <Descriptions.Item label="状态">加载中...</Descriptions.Item>
              )}
            </Descriptions>
            <Divider style={{ margin: '12px 0' }} />
            <div style={{ fontSize: 12, lineHeight: 1.8 }}>
              <div><Tag color="blue">本机直传</Tag> K线、技术指标与每日评分由本机管线收盘后计算上传（估值 V 55% / 盈利 E 40% / 资金 M 5%，全池排名百分位：Buy 前3%、Watch 前18%、Hold 前85%、Sell 后15%，高波动 Buy 降为 Watch）。</div>
              <div style={{ marginTop: 4 }}><Tag color="purple">刷新行情快照</Tag> 仅即时更新腾讯最新价、市值与 PE；<b>不更新 K 线、不重算评分</b>，上方 K线与评分日期不会因此改变。</div>
              <div style={{ marginTop: 6 }}>
                若最新评分日期落后于交易日，请到 <Button type="link" size="small" style={{ padding: 0 }} onClick={() => navigate('/jobs')}>任务中心</Button> 查看本机日更任务状态。
              </div>
            </div>
          </Card>
        </Col>

        <Col xs={24} xl={12}>
          <Card
            title={<Space><GlobalOutlined />数据源</Space>}
            extra={<Button size="small" icon={<ReloadOutlined />} onClick={() => loadDataSource(true)} loading={dsLoading}>重新探测</Button>}
          >
            {dsLoading && !dsStatus ? (
              <div style={{textAlign:'center', padding:20}}><Text type="secondary">正在探测连通性（约 5 秒）...</Text></div>
            ) : dsStatus ? (
              <>
                <div style={{ marginBottom: 10 }}>
                  <Text type="secondary" style={{ marginRight: 8 }}>模式：</Text>
                  <Tag color="blue">自动探测（只读展示）</Tag>
                  {dsStatus.current_label && <Text type="secondary" style={{ fontSize: 12 }}>当前探测最优：{dsStatus.current_label}</Text>}
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8, fontSize: 12 }}>
                  {Object.entries(dsStatus.sources).map(([k, s]) => (
                    <div key={k} style={{display:'flex', justifyContent:'space-between', alignItems:'center'}}>
                      <Space size={6}>
                        {s.ok ? <CheckCircleOutlined style={{color:'var(--down)'}}/> : <CloseCircleOutlined style={{color:'var(--up)'}}/>}
                        <Text>{s.label}</Text>
                      </Space>
                      <Text type={s.ok ? 'success' : 'danger'} title={!s.ok && s.error ? s.error : undefined}>
                        {s.ok ? `可用 · ${s.latency}ms` : '连接失败（悬停看原因）'}
                      </Text>
                    </div>
                  ))}
                </div>
                <Divider style={{margin:'12px 0'}}/>
                <Alert type="info" showIcon style={{fontSize:12}}
                  message="探测结果仅反映服务器到各行情源的网络连通性"
                  description="原手动切换下拉已下线：K线与评分由本机直传，行情快照固定走腾讯接口，均不受此处切换影响；加密行情源状态见下方「加密货币」卡片。"/>
              </>
            ) : (
              <Text type="secondary">加载中...</Text>
            )}
          </Card>
        </Col>

        <Col span={24}>
          <Card
            title={<Space><WalletOutlined style={{ color: 'var(--purple)' }} />加密货币 · 策略与数据状态</Space>}
            extra={
              <Space>
                <Button size="small" icon={<ReloadOutlined />} onClick={loadOverview} loading={ovLoading}>刷新</Button>
                <Button size="small" type="primary" onClick={() => navigate('/crypto/paper')}>进入加密模拟盘</Button>
              </Space>
            }
          >
            <Row gutter={[24, 16]}>
              <Col xs={24} lg={11}>
                {cryptoBrief?.available ? (
                  <>
                    <Descriptions column={1} size="small" labelStyle={{ color: 'var(--text-secondary)' }}>
                      <Descriptions.Item label="当前策略">
                        <Tag color="purple" style={{ margin: 0 }}>{cryptoBrief.version || 'v4.0.1'}</Tag>
                        <span>{cryptoBrief.name || '加密趋势策略'}</span>
                      </Descriptions.Item>
                      <Descriptions.Item label="周期 / 标的">
                        {(cryptoBrief.timeframe || '4h').toUpperCase()} · {cryptoBrief.pairs.join(' / ') || 'BTC / ETH / SOL / ADA'}
                      </Descriptions.Item>
                      <Descriptions.Item label="净值指数（前瞻段）">
                        <Space size={10}>
                          <b style={{ fontSize: 18, fontFamily: 'var(--font-mono)' }}>{cryptoBrief.navIndex != null ? Number(cryptoBrief.navIndex).toFixed(2) : '—'}</b>
                          {cryptoBrief.returnPct != null && (
                            <Text strong style={{ color: cryptoBrief.returnPct >= 0 ? 'var(--up)' : 'var(--down)' }}>
                              {cryptoBrief.returnPct >= 0 ? '+' : ''}{cryptoBrief.returnPct}%
                            </Text>
                          )}
                          <Text type="secondary" style={{ fontSize: 11 }}>（基数 {cryptoBrief.indexBase}）</Text>
                        </Space>
                      </Descriptions.Item>
                      <Descriptions.Item label="当前回撤">
                        <Text style={{ fontFamily: 'var(--font-mono)' }}>{cryptoBrief.drawdownPct != null ? `${cryptoBrief.drawdownPct}%` : '—'}</Text>
                        {cryptoBrief.closedTrades != null && <Text type="secondary" style={{ fontSize: 12, marginLeft: 10 }}>已平仓 {cryptoBrief.closedTrades} 笔 · 胜率 {cryptoBrief.winRatePct}%</Text>}
                      </Descriptions.Item>
                      <Descriptions.Item label="持仓 / 名义杠杆">
                        {cryptoBrief.positions ?? '—'} 笔持仓 · 名义杠杆 {cryptoBrief.notionalLev != null ? `${cryptoBrief.notionalLev}x` : '—'}
                      </Descriptions.Item>
                      <Descriptions.Item label="回撤刹车状态">
                        {cryptoBrief.brakeActive == null ? '—' : cryptoBrief.brakeActive ? <Tag color="orange">回撤刹车生效中</Tag> : <Tag color="green">正常 · 未触发</Tag>}
                      </Descriptions.Item>
                      <Descriptions.Item label="数据截至 / 简报生成">
                        <Space size={8} wrap>
                          <span>{cryptoBrief.asOfBarUtc || '—'} UTC</span>
                          {cryptoBrief.lagBars != null && (cryptoBrief.lagBars > 0
                            ? <Tag color="orange" style={{ margin: 0 }}>滞后 {cryptoBrief.lagBars} 根K线</Tag>
                            : <Tag color="green" style={{ margin: 0 }}>无滞后</Tag>)}
                        </Space>
                        <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>简报生成于 {fmtTime(cryptoBrief.generatedAt)}（北京时间）</div>
                      </Descriptions.Item>
                    </Descriptions>
                    {cryptoBrief.basisNote && <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 6 }}>口径：{cryptoBrief.basisNote}</div>}
                  </>
                ) : (
                  <Alert type="warning" showIcon message="加密简报暂不可用" description="未能从公开简报源（brief 分支）读取到最新简报，可能是网络抖动或上游尚未生成；可稍后点右上角「刷新」，或直接进入加密模拟盘查看。" />
                )}
              </Col>

              <Col xs={24} lg={13}>
                {cryptoFeed && (
                  <div style={{ marginBottom: 10, fontSize: 12 }}>
                    <Space size={8} wrap>
                      {cryptoFeed.available
                        ? <Tag color={cryptoFeed.stale ? 'orange' : 'green'} style={{ margin: 0 }}>{cryptoFeed.stale ? '快照偏旧' : '行情快照正常'}</Tag>
                        : <Tag color="red" style={{ margin: 0 }}>行情快照不可用</Tag>}
                      <Text>Binance 合约行情快照：覆盖 {cryptoFeed.pairs} 个交易对</Text>
                      {cryptoFeed.ageSec != null && <Text type="secondary">{Math.round(cryptoFeed.ageSec / 60)} 分钟前更新</Text>}
                      {cryptoFeed.stale && <Text type="warning" style={{ fontSize: 11 }}>（超过 90 分钟视为过期）</Text>}
                    </Space>
                  </div>
                )}
                {cryptoBrief?.available && cryptoBrief.market.length > 0 ? (
                  <Table size="small" rowKey="coin" columns={cryptoMarketColumns} dataSource={cryptoBrief.market} pagination={false} />
                ) : (
                  <Text type="secondary" style={{ fontSize: 12 }}>四币市场状态随加密简报一并提供，简报恢复后自动展示。</Text>
                )}
                {cryptoBrief?.alerts?.length > 0 && (
                  <Alert style={{ marginTop: 8 }} type="info" showIcon message={cryptoBrief.alerts.join('；')} />
                )}
              </Col>
            </Row>
            <Divider style={{ margin: '12px 0' }} />
            <div style={{ fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.7 }}>
              <b>策略与链路说明：</b>V4.0.1 于 2026-12-11 生效（4H 合约趋势，含回撤停止档/冷却机制与前瞻段盯市），数据来自 Binance 合约 K线，由本机定时任务在每根 4H 收盘后运行并发布脱敏简报与行情快照（crypto-feed / brief 分支），Render 端只读展示、不代客下单。
              期权 move4_straddle v2 为前向影子观察策略（仅记录观察，不模拟成交）。
            </div>
          </Card>
        </Col>

        <Col span={24}>
          <Card title="关于仓位满上">
            <p style={{ marginTop: 0, lineHeight: 1.7 }}>
              <b>仓位满上 TopUp</b> —— A股价值三维评分与加密货币合约趋势策略的量化决策辅助站点。所有策略计算均在受控管线（本机任务）内完成并上传结果，网页端负责只读展示、模拟盘跟踪与账户权限管理。
            </p>
            <Descriptions size="small" column={{ xs: 1, md: 2 }}>
              <Descriptions.Item label="版本">{version || 'v1.x'}</Descriptions.Item>
              <Descriptions.Item label="技术栈">Node.js + React + PostgreSQL（Supabase）</Descriptions.Item>
              <Descriptions.Item label="A股评分">估值 V 55% / 盈利 E 40% / 资金 M 5%，按全池排名百分位分档（本机计算上传）</Descriptions.Item>
              <Descriptions.Item label="A股数据链路">K线/指标/评分：本机直传；行情快照：腾讯财经</Descriptions.Item>
              <Descriptions.Item label="加密策略">V4.0.1 4H 合约趋势（含回撤停止档）；期权影子观察（不成交）</Descriptions.Item>
              <Descriptions.Item label="加密数据链路">Binance 合约行情快照（crypto-feed）+ 本机加密简报（brief）</Descriptions.Item>
              <Descriptions.Item label="风险提示"><Tag color="warning">仅供参考，不构成投资建议</Tag></Descriptions.Item>
            </Descriptions>
          </Card>
        </Col>
      </Row>

      <Modal
        title={
          <Space>
            <SyncOutlined spin={syncing}/>
            刷新实时行情快照
            {syncing && <Tag color="processing" style={{margin:0}}>后台运行中</Tag>}
          </Space>
        }
        open={syncModalOpen}
        onCancel={() => setSyncModalOpen(false)}
        footer={[<Button key="close" onClick={() => setSyncModalOpen(false)}>{syncing ? '后台运行' : '关闭'}</Button>]}
        maskClosable={true}
        width={560}
      >
        <div style={{ marginBottom: 16 }}>
          <div style={{ display:'flex', justifyContent:'space-between', marginBottom: 8 }}>
            <Space>
              <Tag color={currentStageMeta.color} style={{ margin:0 }}>
                {currentStageMeta.icon || (syncing ? <LoadingOutlined /> : null)} {currentStageMeta.label}
              </Tag>
              <Text type="secondary" style={{fontSize:12}}>{syncLogs.length > 0 ? syncLogs[syncLogs.length-1]?.msg : ''}</Text>
            </Space>
            <Text strong>{syncProgress}%</Text>
          </div>
          <Progress percent={syncProgress} strokeColor={currentStageMeta.color} showInfo={false}
            status={syncError ? 'exception' : (syncProgress >= 100 ? 'success' : 'active')} />
        </div>
        {syncing && (
          <Alert type="info" showIcon style={{fontSize:11, marginBottom:12}}
            message="本次操作只更新最新行情快照，不拉取历史 K 线、不改动评分；关闭此窗口不会中断后台任务。" />
        )}
        <div style={{ maxHeight: 280, overflowY:'auto', background:'var(--bg-secondary, #fafafa)', borderRadius:8, padding:12, fontSize:12, fontFamily:'var(--font-mono)' }}>
          <List
            size="small"
            dataSource={syncLogs}
            locale={{ emptyText: '等待日志...' }}
            renderItem={item => (
              <List.Item style={{ padding:'2px 0', border:'none' }}>
                <Text type="secondary" style={{marginRight:8, fontSize:11}}>{item.time}</Text>
                <Text type={item.type === 'error' ? 'danger' : (item.type === 'warn' ? 'warning' : (item.type === 'ok' ? 'success' : 'secondary'))}>
                  {item.msg}
                </Text>
              </List.Item>
            )}
          />
        </div>
      </Modal>
    </div>
  );
}
