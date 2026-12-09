import React, { useEffect, useState } from 'react';
import { Alert, Button, Card, Collapse, Empty, Input, Space, Tag, Tooltip, Typography, message } from 'antd';
import { getJobs, getOpsStatus, runJob } from '../api';

const { Text, Title } = Typography;

const STATE_STYLE = {
  ok: { dot: '#12b76a', color: 'success', label: '正常', icon: '✅' },
  idle: { dot: '#98a2b3', color: 'default', label: '已跳过', icon: '⏭️' },
  pending: { dot: '#d0d5dd', color: 'default', label: '待运行', icon: '🕒' },
  running: { dot: '#1677ff', color: 'processing', label: '运行中', icon: '⏳' },
  warn: { dot: '#f79009', color: 'warning', label: '需留意', icon: '⚠️' },
  error: { dot: '#f04438', color: 'error', label: '异常', icon: '❌' },
};

const OVERALL = {
  ok: { type: 'success', head: '全部正常' },
  warn: { type: 'warning', head: '需留意' },
  error: { type: 'error', head: '有任务异常' },
  idle: { type: 'info', head: '今日任务尚未到点' },
};

const JOB_STATUS = {
  disabled: ['default', '已禁用'],
  idle: ['default', '待运行'],
  running: ['processing', '运行中'],
  succeeded: ['success', '已完成'],
  failed: ['error', '失败'],
};

// 「2026-12-09 16:31:18」→「今天 16:31」/「昨天 22:00」/「12-07 20:00」
function fmtWhen(stamp) {
  if (!stamp) return '—';
  const s = String(stamp).replace('T', ' ').slice(0, 16);
  const date = s.slice(0, 10);
  const hm = s.slice(11, 16);
  const today = new Date();
  const pad = n => String(n).padStart(2, '0');
  const todayStr = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
  const yest = new Date(today.getTime() - 86400000);
  const yestStr = `${yest.getFullYear()}-${pad(yest.getMonth() + 1)}-${pad(yest.getDate())}`;
  if (date === todayStr) return `今天 ${hm}`;
  if (date === yestStr) return `昨天 ${hm}`;
  return `${date.slice(5)} ${hm}`;
}

function fmtDuration(sec) {
  if (sec === null || sec === undefined) return null;
  if (sec < 60) return `${sec} 秒`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m} 分 ${sec % 60} 秒`;
  return `${Math.floor(m / 60)} 小时 ${m % 60} 分`;
}

function fmtRel(min) {
  if (min === null || min === undefined) return null;
  if (min <= 0) return '即将执行';
  if (min < 60) return `${min} 分钟后`;
  if (min < 1440) return `${Math.round(min / 60)} 小时后`;
  return `${Math.round(min / 1440)} 天后`;
}

function StateDot({ state }) {
  const st = STATE_STYLE[state] || STATE_STYLE.pending;
  return (
    <span style={{
      display: 'inline-block', width: 9, height: 9, borderRadius: '50%',
      background: st.dot, flex: '0 0 auto', marginTop: 6,
      boxShadow: state === 'error' ? `0 0 0 3px ${st.dot}22` : undefined,
    }} />
  );
}

function TaskRow({ task }) {
  const st = STATE_STYLE[task.state] || STATE_STYLE.pending;
  const last = task.last_run || {};
  const dur = fmtDuration(last.duration_s);
  const rel = fmtRel(task.next_in_min);

  return (
    <div style={{
      padding: '14px 0', borderTop: '1px solid #f0f0f0',
      display: 'flex', gap: 10, alignItems: 'flex-start',
    }}>
      <StateDot state={task.state} />
      <div style={{ flex: 1, minWidth: 0 }}>
        <Space size={8} wrap style={{ marginBottom: 4 }}>
          <Text strong>{task.name}</Text>
          <Tag color={st.color} style={{ marginInlineEnd: 0 }}>{st.label}</Tag>
          <Text type="secondary" style={{ fontSize: 12 }}>{task.schedule}</Text>
          {!task.installed && <Tag color="error">launchd 未安装</Tag>}
        </Space>

        <div style={{ fontSize: 12, color: '#667085', lineHeight: 1.8 }}>
          <div>
            {last.start
              ? <>上次 <b style={{ color: '#344054' }}>{fmtWhen(last.start)}</b>
                {dur ? `（用时 ${dur}）` : ''} · </>
              : <>尚无运行记录 · </>}
            下次 <b style={{ color: '#344054' }}>{task.next_run ? fmtWhen(task.next_run) : '—'}</b>
            {rel ? <span style={{ color: '#98a2b3' }}>（{rel}）</span> : null}
            {last.runs_today > 1 ? <span style={{ color: '#98a2b3' }}> · 今日已跑 {last.runs_today} 轮</span> : null}
          </div>
          {task.note && task.state !== 'ok' && (
            <div style={{ color: st.dot }}>{task.note}</div>
          )}
          <div style={{ marginTop: 4, display: 'flex', flexWrap: 'wrap', gap: '4px 14px' }}>
            {(task.outputs || []).map(o => (
              <span key={o.label}>
                <span style={{ color: '#98a2b3' }}>{o.label} </span>
                <b style={{ color: o.ok ? '#344054' : '#98a2b3', fontWeight: 500 }}>{o.value}</b>
              </span>
            ))}
          </div>
        </div>

        {last.log_tail?.length > 0 && (
          <Collapse
            ghost size="small" style={{ marginTop: 2 }}
            items={[{
              key: 'log',
              label: <span style={{ fontSize: 12, color: '#98a2b3' }}>最近日志</span>,
              children: (
                <pre style={{
                  whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: 0,
                  fontSize: 11.5, lineHeight: 1.65, color: '#475467',
                  background: '#fafafa', padding: 10, borderRadius: 6, maxHeight: 220, overflow: 'auto',
                }}>{last.log_tail.join('\n')}</pre>
              ),
            }]}
          />
        )}
      </div>
    </div>
  );
}

function OpsStatusCard() {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    let active = true;
    let timer;
    const load = async () => {
      try {
        const next = await getOpsStatus();
        if (active) { setData(next); setError(null); }
      } catch {
        if (active) setError('暂时读不到本机上报的运行状态。');
      }
      if (active) timer = setTimeout(load, 60000);
    };
    void load();
    return () => { active = false; clearTimeout(timer); };
  }, []);

  if (!data) return error ? <Alert type="warning" showIcon message={error} /> : <Card loading />;

  if (data.available === false) {
    return <Alert type="info" showIcon message="还没有收到本机上报"
      description="本机 launchd 任务 com.topup.status-report 每 20 分钟上报一次；若刚部署，等一轮即可。" />;
  }

  const overall = OVERALL[data.overall] || OVERALL.idle;
  const ageMin = Math.round((Date.now() - new Date(data.generated_at).getTime()) / 60000);
  const stale = Number.isFinite(ageMin) && ageMin > 45;

  return (
    <Card
      title={<Space size={8}><span>定时任务运行状态</span>
        <Tooltip title="数据由本机 MacBook 每 20 分钟上报一次，经 GitHub brief 分支（只读）转发到此处。GitHub CDN 另有约 5 分钟缓存，所以看到的时间最多比实际晚约 25 分钟。">
          <Text type="secondary" style={{ fontSize: 12, fontWeight: 400, borderBottom: '1px dashed #d0d5dd', cursor: 'help' }}>本机运行</Text>
        </Tooltip>
      </Space>}
      extra={<Text type="secondary" style={{ fontSize: 12 }}>
        {stale ? <span style={{ color: '#f04438' }}>上报已过期 {ageMin} 分钟</span>
          : <>上报于 {ageMin <= 1 ? '刚刚' : `${ageMin} 分钟前`}</>}
      </Text>}
    >
      <Alert
        type={stale ? 'error' : overall.type}
        showIcon
        style={{ marginBottom: 4 }}
        message={stale
          ? `本机已 ${ageMin} 分钟没有上报：可能关机、休眠或 launchd 任务未加载`
          : `${overall.head} · ${data.summary || ''}`}
      />
      {data.stale && <Text type="secondary" style={{ fontSize: 12 }}>（本次为缓存快照，拉取失败：{data.fetch_error}）</Text>}
      <div>
        {(data.tasks || []).map(t => <TaskRow key={t.id} task={t} />)}
      </div>
    </Card>
  );
}

// 以下为 Render 侧调度（历史）。实际执行已迁到本机 launchd，引擎不在仓库里，这里跑不起来。
function RenderJobsCard() {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [secret, setSecret] = useState('');
  const [starting, setStarting] = useState(null);

  useEffect(() => {
    let active = true;
    let timer;
    const load = async () => {
      try {
        const next = await getJobs();
        if (active) { setData(next); setError(null); }
      } catch {
        if (active) setError('无法刷新任务状态，稍后自动重试。');
      }
      if (active) timer = setTimeout(load, 30000);
    };
    void load();
    return () => { active = false; clearTimeout(timer); };
  }, []);

  async function start(name) {
    setStarting(name);
    try {
      const job = await runJob(name, secret);
      setData(current => ({ ...current, jobs: current.jobs.map(item => item.name === name ? job : item) }));
      message.success('任务已启动');
    } catch (e) {
      message.error(e.response?.data?.error || '启动失败，请重试。');
    } finally {
      setSecret('');
      setStarting(null);
    }
  }

  if (error) return <Alert type="warning" showIcon message={error} />;
  if (!data) return <Card loading />;
  if (!data.jobs?.length) return <Empty description="没有注册服务端任务" />;

  return (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <Alert type="info" showIcon message="这些是站点侧的调度记录。打分/账本/加密的实际执行已迁到本机 launchd，这里的「运行」按钮不会真正跑引擎。"
        style={{ fontSize: 12 }} />
      {data.manualRunAvailable
        ? <Input.Password aria-label="管理员密钥" placeholder="手动运行所需的管理员密钥" autoComplete="off"
          value={secret} onChange={event => setSecret(event.target.value)} />
        : null}
      {data.jobs.map(job => {
        const [color, label] = JOB_STATUS[job.status] || ['default', job.status];
        return (
          <Card key={job.name} size="small" title={<Space wrap>{job.label}<Tag color={color}>{label}</Tag></Space>}
            extra={<Button size="small" loading={starting === job.name} onClick={() => start(job.name)}
              disabled={!data.manualRunAvailable || !secret || !job.enabled || job.status === 'running' || starting !== null}>运行</Button>}>
            <Space direction="vertical" size={2} style={{ width: '100%' }}>
              <Text type="secondary" style={{ fontSize: 12 }}>{job.timezone}</Text>
              {job.requirements.length > 0 && <Text style={{ fontSize: 12 }}>{job.requirements.join('；')}</Text>}
              {job.startedAt && <Text style={{ fontSize: 12 }}>开始 {new Date(job.startedAt).toLocaleString()}</Text>}
              {job.finishedAt && <Text style={{ fontSize: 12 }}>结束 {new Date(job.finishedAt).toLocaleString()}</Text>}
              {!!job.logs.length && <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: 0, fontSize: 12 }}>{job.logs.join('\n')}</pre>}
            </Space>
          </Card>
        );
      })}
    </Space>
  );
}

export default function Jobs() {
  return (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <OpsStatusCard />
      <Collapse
        items={[{
          key: 'render',
          label: <Text type="secondary">站点侧调度记录（历史，已停用）</Text>,
          children: <RenderJobsCard />,
        }]}
      />
    </Space>
  );
}
