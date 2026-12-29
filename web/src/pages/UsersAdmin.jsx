import React, { useState, useEffect } from 'react';
import { Card, Typography, Tag, Table, Select, Space, Button, Modal, Popconfirm, Tooltip, message } from 'antd';
import { TeamOutlined } from '@ant-design/icons';
import { users } from '../api';
import { useAuth, copyText, roleLabel } from '../auth';

const { Title, Text } = Typography;

const ROLE_TAG_COLOR = { super_admin: 'purple', admin: 'gold', user: 'blue' };

export default function UsersAdmin() {
  const { user, refresh } = useAuth();
  const isSuper = user?.role === 'super_admin';
  const [rows, setRows] = useState([]);
  const [temporary, setTemporary] = useState(null);

  const load = () => users.list().then(setRows).catch(e => message.error(e.response?.data?.error || '加载用户失败'));
  useEffect(() => { load(); }, []);

  async function update(row, action, value) {
    try {
      const result = await users[action](row.id, value);
      if (action === 'reset') setTemporary({ ...result, email: row.email, self: row.id === user.id });
      else message.success('操作成功');
      if (row.id !== user.id) await load();
      else if (action !== 'reset') await refresh();
    } catch (e) { message.error(e.response?.data?.error || '操作失败'); }
  }

  function dismiss() {
    setTemporary(null);
    if (temporary?.self) refresh().catch(() => window.location.reload());
  }

  const time = value => value ? new Date(value).toLocaleString('zh-CN') : '—';
  const columns = [
    { title: '邮箱', dataIndex: 'email', render: (email, row) => <>
      <span>{email}</span>{row.id === user?.id && <Tag style={{ marginLeft: 6 }}>本人</Tag>}
    </> },
    { title: '用户名', dataIndex: 'username', width: 150, render: value => value || <Text type="secondary">未设置</Text> },
    { title: '角色', dataIndex: 'role', width: 140, render: (role, row) => {
      // 超管角色不可改；普通管理员只能任免普通用户（把普通用户升为管理员），不能动现有管理员。
      if (role === 'super_admin' || (!isSuper && role !== 'user')) {
        return <Tag color={ROLE_TAG_COLOR[role]}>{roleLabel(role)}</Tag>;
      }
      return <Select value={role} style={{ width: 116 }} onChange={value => update(row, 'role', value)}
        options={[{ value: 'user', label: '普通用户' }, { value: 'admin', label: '管理员' }]} />;
    } },
    { title: '状态', dataIndex: 'status', render: (status, row) => <>
      <Tag color={status === 'active' ? 'green' : 'red'}>{status === 'active' ? '启用' : '禁用'}</Tag>
      {row.must_change_password && <Tag>待改密</Tag>}</> },
    { title: '注册时间', dataIndex: 'created_at', render: time },
    { title: '最近登录', dataIndex: 'last_login_at', render: time },
    { title: '操作', render: (_, row) => {
      if (row.role === 'super_admin') {
        return <Tooltip title="超级管理员账号受保护，不可降级、禁用、重置密码或删除"><Text type="secondary" style={{ fontSize: 12 }}>超管受保护</Text></Tooltip>;
      }
      if (!isSuper && row.role !== 'user') {
        return <Tooltip title="管理员账号仅超级管理员可操作"><Text type="secondary" style={{ fontSize: 12 }}>仅超管可操作</Text></Tooltip>;
      }
      const active = row.status === 'active';
      return <Space size={4}>
        <Popconfirm title={active ? '确认禁用账号并撤销会话？' : '确认启用账号？'}
          onConfirm={() => update(row, 'status', active ? 'disabled' : 'active')}>
          <Button size="small">{active ? '禁用' : '启用'}</Button>
        </Popconfirm>
        <Popconfirm title={`确认重置 ${row.email} 的密码并撤销全部会话？`} onConfirm={() => update(row, 'reset')}>
          <Button size="small">重置密码</Button>
        </Popconfirm>
        <Popconfirm title={`确认永久删除 ${row.email}？`} onConfirm={() => update(row, 'remove')}>
          <Button size="small" danger>删除</Button>
        </Popconfirm>
      </Space>;
    } },
  ];

  return (
    <div>
      <div style={{ marginBottom: 16 }}>
        <Title level={4} style={{ margin: 0, fontWeight: 700 }}><TeamOutlined style={{ color: 'var(--accent)', marginRight: 6 }} />用户管理</Title>
        <Text type="secondary" style={{ fontSize: 12 }}>
          超级管理员拥有全部权限（唯一账号）；管理员可管理普通用户（含将普通用户设为管理员），不能变更现有管理员角色或操作其他管理员；普通用户仅可浏览授权业务页面。
        </Text>
      </div>
      <Card>
        <Table rowKey="id" size="small" columns={columns} dataSource={rows} scroll={{ x: 960 }} />
      </Card>
      {temporary && <Modal open title="临时密码仅显示一次" onCancel={dismiss} maskClosable={false}
        footer={<Button type="primary" onClick={dismiss}>我已保存</Button>}>
        <p>请私下交给 {temporary.email}，下次登录必须设置新密码。</p>
        <Space><Text code>{temporary.temporaryPassword}</Text>
          <Button onClick={() => copyText(temporary.temporaryPassword)}>复制</Button></Space>
      </Modal>}
    </div>
  );
}
