import React, { useState, useEffect } from 'react';
import { Layout, Menu, Typography, Badge, Space, Drawer } from 'antd';
import {
  DashboardOutlined,
  ThunderboltOutlined,
  WalletOutlined,
  StarOutlined,
  ControlOutlined,
  SettingOutlined,
  TeamOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  MenuOutlined,
  FundProjectionScreenOutlined,
  FundOutlined,
  LineChartOutlined,
  ScheduleOutlined,
} from '@ant-design/icons';
import { Routes, Route, useNavigate, useLocation, Navigate } from 'react-router-dom';
import { AuthProvider, AuthGate, UserBadge, useAuth, isAdminUser } from './auth';
import { useIsMobile } from './utils/useIsMobile';
import { getOpsStatus } from './api';
import Dashboard from './pages/Dashboard';
import Signals from './pages/Signals';
import StockDetail from './pages/StockDetail';
import Holdings from './pages/Holdings';
import Options from './pages/Options';
import OptionsPaper from './pages/OptionsPaper';
import Settings from './pages/Settings';
import UsersAdmin from './pages/UsersAdmin';
import { PaperPanel, LegacyPaperRedirect } from './pages/Paper';
import Jobs from './pages/Jobs';

const { Header, Sider, Content } = Layout;
const { Text } = Typography;

// C2 倾杯微澜 Logo（第三轮定稿，方案存档见 docs/logo-proposals/round3-refined）
function PixelLogo({ size = 36 }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 100 100"
      role="img"
      aria-label="仓位满上 Top Up"
      style={{ flexShrink: 0 }}
    >
      <g transform="translate(0.6 1.5) rotate(-10 50 50)">
        {/* 杯口 + 杯壁（连续描边） */}
        <path
          fill="none"
          stroke="#0F172A"
          strokeWidth="6"
          d="M13 16.5C13 5 87 5 87 16.5L85 59Q84 82 69 87Q50 92 31 87Q16 82 15 59ZM13 16.5C13 28 87 28 87 16.5"
        />
        {/* 酒液（扬波，约占杯内 2/3） */}
        <path
          fill="#0F172A"
          d="M21.5 38C40.5 23 59.5 53 78.5 38L77 59Q76 76 64 79Q50 83 36 79Q24 76 23 59Z"
        />
      </g>
    </svg>
  );
}

// 侧边栏菜单内容（桌面Sider和移动端Drawer共用）
function SidebarContent({ collapsed, onCollapse, onNavigate, currentPath, menuItems, isMobile, appVersion }) {
  const selected = currentPath.startsWith('/stock/') ? '/signals' : currentPath;
  const group = menuItems.find(item => item.children?.some(child => child.key === selected));

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: isMobile ? '100%' : '100vh' }}>
      {/* Logo */}
      <div className="nav-logo" style={collapsed ? { justifyContent: 'center', padding: '0 !important' } : undefined}>
        <PixelLogo size={collapsed ? 30 : 34} />
        {!collapsed && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 1, lineHeight: 1 }}>
            <div className="logo-text">仓位满上</div>
            <div className="logo-sub">TOP UP</div>
          </div>
        )}
      </div>

      {/* Menu */}
      <div style={{ flex: 1, overflowY: 'auto', overflowX: 'hidden', paddingTop: 10 }}>
        <style>{`
          .nav-menu.ant-menu-inline .ant-menu-sub .ant-menu-item { padding-left: 44px !important; }
          .nav-menu.ant-menu-inline-collapsed > .ant-menu-item,
          .nav-menu.ant-menu-inline-collapsed > .ant-menu-submenu > .ant-menu-submenu-title {
            margin: 4px 8px !important;
            width: calc(100% - 16px) !important;
            padding-inline: 12px !important;
            height: 44px !important;
            line-height: 44px !important;
          }
        `}</style>
        <Menu
          className="nav-menu"
          key={collapsed ? 'collapsed' : selected}
          theme="light"
          mode="inline"
          selectedKeys={[selected]}
          defaultOpenKeys={!collapsed && group ? [group.key] : []}
          items={menuItems}
          onClick={({ key }) => { onNavigate(key); if (isMobile) onCollapse(false); }}
          style={{ border: 'none' }}
        />
      </div>

      {/* 底栏：版本号 + 折叠按钮（仅桌面端显示） */}
      {!isMobile && (
        <div
          onClick={() => onCollapse(!collapsed)}
          style={{
            height: 40,
            borderTop: '1px solid #E8E8ED',
            display: 'flex',
            alignItems: 'center',
            justifyContent: collapsed ? 'center' : 'space-between',
            padding: collapsed ? 0 : '0 16px',
            cursor: 'pointer',
            color: '#8E8E93',
            fontSize: 11,
            flexShrink: 0,
          }}
          onMouseEnter={e => e.currentTarget.style.background = '#F5F5F7'}
          onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
        >
          {!collapsed && (
            <span className="num-mono" style={{ color: '#AEAEB2', letterSpacing: '0.05em' }}>{appVersion || '—'}</span>
          )}
          {collapsed
            ? <MenuUnfoldOutlined style={{ fontSize: 14 }} />
            : <MenuFoldOutlined style={{ fontSize: 14 }} />
          }
        </div>
      )}
    </div>
  );
}

// 侧边栏「任务中心」的状态灯：让定时任务是否正常一眼可见，不用点进页面。
// 只做粗粒度判断（正常/需留意/异常/上报过期），细节在任务中心页里看。
// 5 分钟拉一次即可——状态本身由本机每 20 分钟上报，且 CDN 还有 5 分钟缓存。
const OPS_BADGE = { ok: 'success', warn: 'warning', error: 'error', idle: 'default', pending: 'default' };

function useOpsHealth() {
  const [health, setHealth] = useState(null);
  useEffect(() => {
    let active = true;
    let timer;
    const load = async () => {
      try {
        const d = await getOpsStatus();
        if (!active) return;
        if (d.available === false) { setHealth({ overall: 'idle' }); }
        else {
          const ageMin = Math.round((Date.now() - new Date(d.generated_at).getTime()) / 60000);
          // 本机每 20 分钟上报，45 分钟还没新数据说明本机没在跑（关机/休眠/launchd 掉了）
          const stale = !Number.isFinite(ageMin) || ageMin > 45;
          setHealth({ overall: stale || d.stale ? 'error' : (d.overall || 'idle'), ageMin, stale });
        }
      } catch {
        if (active) setHealth({ overall: 'error', stale: true });
      }
      if (active) timer = setTimeout(load, 5 * 60 * 1000);
    };
    void load();
    return () => { active = false; clearTimeout(timer); };
  }, []);
  return health;
}

function JobsLabel() {
  const ops = useOpsHealth();
  return <Space size={6}>任务中心{ops?.overall && <Badge status={OPS_BADGE[ops.overall] || 'default'} />}</Space>;
}

function AppShell() {
  const navigate = useNavigate();
  const location = useLocation();
  const { user } = useAuth();
  const isMobile = useIsMobile();
  const [collapsed, setCollapsed] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  // 切换到移动端时重置折叠状态
  useEffect(() => {
    if (isMobile) setCollapsed(false);
  }, [isMobile]);

  // 侧边栏版本号改为读后端 /api/version（原来硬编码 v1.6.0，早就和实际版本脱节了）
  const [appVersion, setAppVersion] = useState('');
  useEffect(() => {
    let active = true;
    fetch('/api/version')
      .then(r => r.json())
      .then(d => { if (active && d?.version) setAppVersion(d.version); })
      .catch(() => {});
    return () => { active = false; };
  }, []);

  const allMenuItems = [
    { key: '/', icon: <DashboardOutlined />, label: '市场总览' },
    {
      key: 'value', icon: <ThunderboltOutlined />, label: '价值信号',
      children: [
        { key: '/signals', icon: <ThunderboltOutlined />, label: '价值信号' },
        { key: '/signals/paper', icon: <LineChartOutlined />, label: '股票模拟盘' },
      ],
    },
    {
      key: 'crypto', icon: <WalletOutlined />, label: '加密货币',
      children: [
        { key: '/crypto/paper', icon: <LineChartOutlined />, label: '加密模拟盘', title: '加密模拟盘' },
        { key: '/crypto/options/paper', icon: <FundOutlined />, label: '期权模拟盘' },
        { key: '/crypto/options', icon: <FundProjectionScreenOutlined />, label: '期权策略' },
      ],
    },
    { key: '/holdings', icon: <StarOutlined />, label: '自选持仓', adminOnly: true },
    {
      key: 'admin-center',
      icon: <ControlOutlined />,
      label: '管理中心',
      title: '管理中心',
      adminOnly: true,
      children: [
        { key: '/admin/strategy', icon: <SettingOutlined />, label: '策略配置', title: '策略配置' },
        { key: '/admin/users', icon: <TeamOutlined />, label: '用户管理', title: '用户管理' },
        { key: '/jobs', icon: <ScheduleOutlined />, label: <JobsLabel />, title: '任务中心' },
      ],
    },
  ];

  const menuItems = allMenuItems.filter(item => !item.adminOnly || isAdminUser(user));
  const currentPath = location.pathname.toLowerCase().replace(/\/+$/, '') || '/';

  const getPageTitle = () => {
    const item = allMenuItems.flatMap(i => i.children || i).find(i => i.key === currentPath);
    return item?.title || item?.label || (currentPath.startsWith('/stock/') ? '个股详情' : '');
  };

  const gate = (page, admin = false) => {
    if (!user || (admin && !isAdminUser(user))) return <AuthGate title={getPageTitle()} />;
    return page;
  };
  const currentTime = new Date();

  // 移动端路由切换时自动关闭菜单
  useEffect(() => {
    setMobileMenuOpen(false);
  }, [location.pathname]);

  return (
    <Layout style={{ minHeight: '100vh', background: '#FAFAFA' }}>
      {/* 桌面端固定侧边栏 */}
      {!isMobile && (
        <Sider
          collapsible
          collapsed={collapsed}
          onCollapse={setCollapsed}
          width={220}
          collapsedWidth={60}
          trigger={null}
          style={{
            background: '#fff',
            position: 'fixed',
            height: '100vh',
            zIndex: 100,
            overflow: 'hidden',
            borderRight: '1px solid #E8E8ED',
          }}
        >
          <SidebarContent
            collapsed={collapsed}
            onCollapse={setCollapsed}
            onNavigate={navigate}
            currentPath={currentPath}
            menuItems={menuItems}
            isMobile={false}
            appVersion={appVersion}
          />
        </Sider>
      )}

      {/* 移动端抽屉菜单 */}
      {isMobile && (
        <Drawer
          title={null}
          placement="left"
          closable={false}
          onClose={() => setMobileMenuOpen(false)}
          open={mobileMenuOpen}
          width={260}
          bodyStyle={{ padding: 0, background: '#fff' }}
          styles={{ body: { padding: 0, background: '#fff' } }}
        >
          <SidebarContent
            collapsed={false}
            onCollapse={setMobileMenuOpen}
            onNavigate={navigate}
            currentPath={currentPath}
            menuItems={menuItems}
            isMobile={true}
            appVersion={appVersion}
          />
        </Drawer>
      )}

      <Layout style={{ marginLeft: isMobile ? 0 : (collapsed ? 60 : 220), transition: 'margin-left 0.2s ease' }}>
        <Header style={{
          padding: isMobile ? '0 12px' : '0 24px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          position: 'sticky', top: 0, zIndex: 99, height: isMobile ? 48 : 56,
          background: '#fff',
          borderBottom: '1px solid #F0F0F0',
        }}>
          <Space align="center" size={isMobile ? 8 : 12}>
            {isMobile && (
              <MenuOutlined
                onClick={() => setMobileMenuOpen(true)}
                style={{ fontSize: 18, color: '#1A1A1E', cursor: 'pointer', padding: '4px 0' }}
              />
            )}
            <Text strong style={{ fontSize: isMobile ? 14 : 15, color: '#1A1A1E', fontWeight: 600 }}>
              {getPageTitle()}
            </Text>
            {!isMobile && (
              <span className="live-pill">
                <span className="live-dot" style={{ width: 5, height: 5 }}/>
                LIVE
              </span>
            )}
          </Space>
          <Space size={isMobile ? 8 : 14}>
            {!isMobile && (
              <Text type="secondary" style={{ fontSize: 12, color: '#8E8E93' }}>
                {currentTime.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric', weekday: 'short' })}
              </Text>
            )}
            <UserBadge />
          </Space>
        </Header>
        {!user && <div className="guest-bar">
          访客浏览模式：仅开放 <b>市场总览</b>。登录后可查看完整信号、个股详情、模拟盘与策略结果。
        </div>}
        <Content style={{
          padding: isMobile ? '12px 12px 24px' : '20px 24px',
          minHeight: isMobile ? 'calc(100vh - 48px)' : 'calc(100vh - 56px)',
        }}>
          <Routes>
            <Route path="/" element={<Dashboard />} />
            <Route path="/signals" element={gate(<Signals />)} />
            <Route path="/signals/paper" element={gate(<PaperPanel key="ashare" market="ashare" />)} />
            <Route path="/crypto/paper" element={gate(<PaperPanel key="crypto" market="crypto" />)} />
            <Route path="/crypto/options" element={gate(<Options />)} />
            <Route path="/crypto/options/paper" element={gate(<OptionsPaper />)} />
            <Route path="/crypto" element={<Navigate to="/crypto/paper" replace />} />
            <Route path="/paper" element={<LegacyPaperRedirect />} />
            <Route path="/paper/:market" element={<LegacyPaperRedirect />} />
            <Route path="/options" element={<Navigate to="/crypto/options" replace />} />
            <Route path="/jobs" element={gate(<Jobs />, true)} />
            <Route path="/stock/:code" element={gate(<StockDetail />)} />
            <Route path="/holdings" element={gate(<Holdings />, true)} />
            <Route path="/admin/strategy" element={gate(<Settings />, true)} />
            <Route path="/admin/users" element={gate(<UsersAdmin />, true)} />
            <Route path="/settings" element={<Navigate to="/admin/strategy" replace />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </Content>
      </Layout>
    </Layout>
  );
}

export default function App() {
  return (
    <AuthProvider logo={<PixelLogo size={34} />}>
      <AppShell />
    </AuthProvider>
  );
}
