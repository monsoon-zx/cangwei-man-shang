import React, { createContext, useContext, useEffect, useState } from 'react';
import { Alert, Avatar, Button, Dropdown, Input, Modal, Space, Spin, Tag, message } from 'antd';
import { KeyOutlined, LockOutlined, MailOutlined, DownOutlined, UserOutlined } from '@ant-design/icons';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { auth } from './api';
import './auth.css';

const AuthContext = createContext(null);
export const useAuth = () => useContext(AuthContext);

export const isAdminUser = user => user?.role === 'admin' || user?.role === 'super_admin';
export const roleLabel = role => ({ super_admin: '超级管理员', admin: '管理员', user: '普通用户' }[role] || role);

export async function copyText(value) {
  try {
    await navigator.clipboard.writeText(value);
    message.success('已复制');
  } catch { message.error('复制失败，请手动复制'); }
}

export function AuthProvider({ children, logo }) {
  const [user, setUser] = useState(undefined);
  const [mode, setMode] = useState('invite');
  const [modal, setModal] = useState(null);
  const navigate = useNavigate();
  const location = useLocation();

  async function refresh() {
    const result = await auth.me();
    setMode(result.headers['x-register-mode'] || 'invite');
    setUser(result.data.user);
    return result.data.user;
  }

  useEffect(() => {
    try {
      Object.keys(localStorage).filter(k => k.startsWith('cwms_')).forEach(k => localStorage.removeItem(k));
      Object.keys(sessionStorage).filter(k => k.startsWith('cwms_admin_')).forEach(k => sessionStorage.removeItem(k));
    } catch { /* 浏览器可能禁用存储 */ }
    const expire = () => { setUser(null); setModal(null); };
    refresh().catch(() => { expire(); message.warning('认证服务暂不可用，可继续浏览市场总览'); });
    window.addEventListener('session-expired', expire);
    return () => window.removeEventListener('session-expired', expire);
  }, []);

  const open = tab => setModal({ tab, pendingPath: location });
  function accept({ data }) {
    setUser(data.user);
    if (data.user.must_change_password) return;
    if (modal?.pendingPath) navigate(modal.pendingPath, { replace: true });
    setModal(null);
  }

  const value = {
    user, refresh, open, hasPermission: () => isAdminUser(user),
    login: (email, password) => auth.login(email, password).then(accept),
    register: values => auth.register(values).then(accept),
    change: values => auth.changePassword(values).then(accept),
    updateUsername: async username => {
      const { data } = await auth.updateUsername(username);
      setUser(data.user);
      return data;
    },
    logout: async () => {
      try { await auth.logout(); setUser(null); setModal(null); }
      catch { message.error('退出失败，请重试'); }
    },
  };
  if (user === undefined) return <Spin fullscreen />;
  const forced = user?.must_change_password;
  return (
    <AuthContext.Provider value={value}>
      {!forced && children}
      {!forced && modal?.tab === 'username' && <UsernameDialog close={() => setModal(null)} />}
      {(forced || (modal && modal.tab !== 'username')) && <AccountDialog key={forced ? 'forced' : modal.tab} logo={logo} mode={mode}
        initial={forced ? 'change' : modal.tab} forced={forced} close={() => setModal(null)} />}
    </AuthContext.Provider>
  );
}

function passwordHint(password) {
  const n = [...password].length;
  if (!n) return '至少 8 位，需同时包含字母和数字';
  if (n < 8) return `密码长度不足：至少 8 位（当前 ${n} 位）`;
  if (n > 128) return '密码最长 128 位';
  if (!/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) return '需同时包含字母和数字';
  return '';
}

function AccountDialog({ initial, forced, mode, logo, close }) {
  const { login, register, change, logout } = useAuth();
  const [tab, setTab] = useState(initial);
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const changeMode = tab === 'change';
  const signup = tab === 'register';
  const hint = passwordHint(password);
  const switchTab = key => { setTab(key); setPassword(''); setError(''); };

  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    const { email, currentPassword, confirm, inviteCode } = Object.fromEntries(new FormData(event.currentTarget));
    if (tab !== 'login' && hint) return setError(hint);
    if (tab !== 'login' && password !== confirm) return setError('两次输入的密码不一致');
    setBusy(true);
    setError('');
    try {
      if (changeMode) {
        await change(forced ? { newPassword: password } : { currentPassword, newPassword: password });
        message.success('密码已修改');
      } else if (signup) await register({ email, password, inviteCode });
      else await login(email, password);
    } catch (e) { setError(e.response?.data?.error || '请求失败，请稍后重试'); }
    finally { setBusy(false); }
  }

  return (
    <Modal open centered width={420} className="auth-modal" footer={null} onCancel={close}
      closable={!forced && !busy} maskClosable={!forced && !busy} keyboard={!forced && !busy}>
      <Space align="center">{logo}<div><strong>仓位满上</strong><div className="auth-caption">TOP UP · 量化决策与策略信号</div></div></Space>
      {changeMode ? <h3>{forced ? '首次登录请设置新密码' : '修改密码'}</h3> :
        <div className="auth-tabs">{['login', 'register'].map(key =>
          <button key={key} disabled={busy} className={key === tab ? 'active' : ''} onClick={() => switchTab(key)}>
            {key === 'login' ? '登录' : '注册'}
          </button>)}</div>}
      <form key={tab} onSubmit={submit}>
        {error && <Alert type="error" showIcon message={error} />}
        {!changeMode && <label>邮箱<Input required type="email" name="email" autoComplete="username"
          prefix={<MailOutlined />} placeholder="name@example.com" /></label>}
        {changeMode && !forced && <label>当前密码<Input.Password required name="currentPassword"
          prefix={<LockOutlined />} autoComplete="current-password" /></label>}
        <label>{changeMode ? '新密码' : signup ? '设置密码' : '密码'}
          <Input.Password required prefix={<LockOutlined />} value={password} onChange={e => setPassword(e.target.value)}
            autoComplete={tab === 'login' ? 'current-password' : 'new-password'}
            placeholder={tab === 'login' ? '输入密码' : '至少 8 位，需同时包含字母和数字'} />
        </label>
        {tab !== 'login' && <>
          <div className="auth-caption" style={{ color: !password ? undefined : hint ? '#dc2626' : '#16a34a' }}>{hint || '✓ 密码符合要求'}</div>
          <label>{signup ? '确认密码' : '确认新密码'}<Input.Password required name="confirm" prefix={<LockOutlined />} autoComplete="new-password" /></label>
        </>}
        {signup && mode === 'invite' && <>
          <label>邀请码<Input required prefix={<KeyOutlined />} name="inviteCode" autoComplete="off" /></label>
          <div className="auth-caption">邀请码由管理员线下提供；没有邀请码无法注册</div>
        </>}
        {signup && mode === 'closed' && <Alert message="暂未开放注册" type="info" />}
        <Button type="primary" block size="large" loading={busy} htmlType="submit" disabled={signup && mode === 'closed'}>
          {changeMode ? '确认修改' : signup ? '注册并登录' : '登 录'}
        </Button>
      </form>
      <div className="auth-foot">
        {tab === 'login' && <>忘记密码？请联系管理员重置<br />还没有账号？<Button type="link" disabled={busy} onClick={() => switchTab('register')}>立即注册</Button></>}
        {signup && <>注册成功即自动登录，无需邮箱验证<br />忘记密码请联系管理员重置</>}
        {forced && <Button type="link" disabled={busy} onClick={logout}>退出登录</Button>}
      </div>
    </Modal>
  );
}

const USERNAME_RE = /^[一-龥A-Za-z0-9_.@#!?&*+=~$%-]{2,20}$/;
const USERNAME_PLACEHOLDER = '2–20字，中英文/数字/常用符号';

function usernameFormatError(name) {
  if (!name) return '请填写用户名';
  if (name.length < 2 || name.length > 20) return '长度需为 2–20 个字符';
  if (!USERNAME_RE.test(name)) return '仅支持中文、英文、数字及常用符号（_.-@#!?&*+=~$%），不支持空格';
  return '';
}

function UsernameDialog({ close }) {
  const { user, updateUsername } = useAuth();
  const firstSet = !user.username;
  const [value, setValue] = useState(user.username || '');
  const [quota, setQuota] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const name = value.trim();
  const formatErr = value ? usernameFormatError(value) : '';
  const blocked = !firstSet && quota?.remaining === 0;

  useEffect(() => {
    auth.usernameQuota().then(setQuota).catch(() => {});
  }, []);

  async function submit(event) {
    event.preventDefault();
    if (busy || formatErr || blocked) return;
    setBusy(true);
    setError('');
    try {
      await updateUsername(name);
      message.success(firstSet ? '用户名已设置' : '用户名已修改');
      close();
    } catch (e) {
      setError(e.response?.data?.error || '保存失败，请稍后重试');
      auth.usernameQuota().then(setQuota).catch(() => {});
    } finally { setBusy(false); }
  }

  const nextText = quota?.nextChangeAt
    ? new Date(quota.nextChangeAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })
    : null;

  return (
    <Modal open centered width={440} title={firstSet ? '设置用户名' : '修改用户名'} onCancel={() => !busy && close()}
      closable={!busy} maskClosable={!busy} footer={null}>
      <form onSubmit={submit}>
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          {quota && <div>
            {firstSet
              ? <Tag color="blue">首次设置免费，不占用修改次数</Tag>
              : <Tag color={quota.remaining > 0 ? 'blue' : 'red'}>近 365 天剩余可改：{quota.remaining} / {quota.limit} 次</Tag>}
          </div>}
          {blocked && <Alert type="warning" showIcon message={`已达 6 次修改上限${nextText ? `，最早可于 ${nextText}（北京时间）后再次修改` : ''}`} />}
          <Input value={value} onChange={e => { setValue(e.target.value); setError(''); }} maxLength={30}
            placeholder={USERNAME_PLACEHOLDER} autoFocus disabled={blocked} prefix={<UserOutlined />} />
          <div className="auth-caption" style={{ color: formatErr ? '#dc2626' : undefined }}>
            {formatErr || '规则：2–20 字，支持中文/英文/数字及常用符号（_.-@#!?&*+=~$%），不支持空格；仅作展示昵称，登录仍用邮箱'}
          </div>
          {error && <Alert type="error" showIcon message={error} />}
          <Space style={{ width: '100%', justifyContent: 'flex-end' }}>
            <Button onClick={close} disabled={busy}>取消</Button>
            <Button type="primary" htmlType="submit" loading={busy} disabled={!!formatErr || blocked || !name || name === user.username}>
              保存
            </Button>
          </Space>
        </Space>
      </form>
    </Modal>
  );
}

export function UserBadge() {
  const { user, open, logout } = useAuth();
  if (!user) return <Space><Button onClick={() => open('login')}>登录</Button>
    <Button type="primary" onClick={() => open('register')}>注册</Button></Space>;
  const admin = isAdminUser(user);
  const display = user.username || user.email;
  return (
    <Dropdown trigger={['click']} menu={{ items: [
      { key: 'account', disabled: true, label: <div style={{ lineHeight: 1.5 }}><div>{user.email}</div>
        {user.username && <div style={{ fontSize: 12, opacity: 0.65 }}>用户名：{user.username}</div>}</div> },
      { key: 'username', label: user.username ? '修改用户名' : '设置用户名', onClick: () => open('username') },
      { key: 'copy', label: '复制我的账号 ID', onClick: () => copyText(user.id) },
      { key: 'change', label: '修改密码', onClick: () => open('change') },
      { key: 'logout', label: '退出登录', danger: true, onClick: logout },
    ] }}>
      <button className="user-badge">
        <Tag color={user.role === 'super_admin' ? 'purple' : admin ? 'gold' : 'blue'}>{roleLabel(user.role)}</Tag>
        <Avatar size={28} style={{ background: '#0052ff' }}>{display[0].toUpperCase()}</Avatar>
        <span className="user-email" title={user.email}>{display}</span><DownOutlined />
      </button>
    </Dropdown>
  );
}

export function AuthGate({ title }) {
  const { user, open } = useAuth();
  return <div className="gate-wrap"><div className="gate-card">
    <div className="gate-ico"><LockOutlined /></div>
    <h2>{user ? '仅管理员可访问' : `登录后查看「${title}」`}</h2>
    <p>{user ? `「${title}」需要管理员权限。` : <>「{title}」仅向已登录用户开放。<br />登录后可查看完整信号、个股详情、模拟盘记录与策略结果。</>}</p>
    {!user && <Space size={12}>
      <Button size="large" type="primary" onClick={() => open('login')}>登 录</Button>
      <Button size="large" onClick={() => open('register')}>注册新账号</Button>
    </Space>}
    <Link to="/">← 返回市场总览</Link>
  </div></div>;
}
