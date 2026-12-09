import React, { useEffect, useState } from 'react';
import { Alert, Button, Card, Input, Space, Tag, Typography, message } from 'antd';
import { getJobs, runJob } from '../api';

const statusLabels = {
  disabled: ['default', '已禁用'],
  idle: ['default', '待运行'],
  running: ['processing', '运行中'],
  succeeded: ['success', '已完成'],
  failed: ['error', '失败'],
};
const scheduleLabels = {
  'ashare-snapshot-pipeline': '周一至周五 15:30',
  'crypto-4h-update': '每 4 小时',
  'crypto-daily-brief': '每天 22:00',
  'paper-ashare-daily': '周一至周五 17:15',
};

export default function Jobs() {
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
      if (active) timer = setTimeout(load, 5000);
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

  if (!data) return error ? <Alert type="error" showIcon message={error} /> : <Card loading />;

  return (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      {error && <Alert type="warning" showIcon message={error} />}
      {data.manualRunAvailable
        ? <Input.Password aria-label="管理员密钥" placeholder="手动运行所需的管理员密钥" autoComplete="off"
          value={secret} onChange={event => setSecret(event.target.value)} />
        : <Alert type="info" showIcon message="未配置 ADMIN_SECRET，手动运行不可用。" />}
      {data.jobs.map(job => {
        const [color, label] = statusLabels[job.status] || ['default', job.status];
        return (
          <Card key={job.name} title={<Space wrap>{job.label}<Tag color={color}>{label}</Tag></Space>}
            extra={<Button loading={starting === job.name} onClick={() => start(job.name)}
              disabled={!secret || !job.enabled || job.status === 'running' || starting !== null}>运行</Button>}>
            <Space direction="vertical" style={{ width: '100%' }}>
              <Typography.Text type="secondary">{scheduleLabels[job.name]} · {job.timezone}</Typography.Text>
              {job.requirements.length > 0 && <Typography.Text>{job.requirements.join('；')}</Typography.Text>}
              {job.startedAt && <Typography.Text>开始 {new Date(job.startedAt).toLocaleString()}</Typography.Text>}
              {job.finishedAt && <Typography.Text>结束 {new Date(job.finishedAt).toLocaleString()}</Typography.Text>}
              {!!job.logs.length && <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: 0 }}>{job.logs.join('\n')}</pre>}
            </Space>
          </Card>
        );
      })}
    </Space>
  );
}
