import React from 'react';
import ReactDOM from 'react-dom/client';
import { ConfigProvider } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { BrowserRouter } from 'react-router-dom';
import App from './App';
import { initVersionSync } from './version';
import 'antd/dist/reset.css';

// 全局样式覆盖
const style = document.createElement('style');
style.textContent = `
  body { background: #FAFAFA !important; }

  /* AntD 组件全局样式 */
  .ant-layout-sider {
    box-shadow: none !important;
    border-right: 1px solid #E8E8ED !important;
  }
  .ant-layout-header {
    background: rgba(255,255,255,0.85) !important;
    backdrop-filter: saturate(180%) blur(20px);
    -webkit-backdrop-filter: saturate(180%) blur(20px);
    box-shadow: 0 1px 0 #E8E8ED !important;
    padding: 0 24px !important;
    height: 56px !important;
    line-height: 56px !important;
  }
  .ant-card {
    border-radius: 14px !important;
    border: 1px solid #E8E8ED !important;
    box-shadow: 0 1px 3px rgba(0,0,0,0.03) !important;
    transition: box-shadow 200ms ease;
  }
  .ant-card-head {
    border-bottom: 1px solid #F0F0F2 !important;
    min-height: 48px !important;
  }
  .ant-card-head-title {
    font-weight: 600 !important;
    font-size: 14px !important;
    color: #1A1A1E !important;
    padding: 12px 0 !important;
  }
  .ant-card-body { padding: 18px !important; }
  /* 首页 7 张指数卡：每张只有 ~110px 宽，全局 18px 内边距会把两位小数点位挤出卡片 */
  .mini-chart-card .ant-card-body { padding: 10px 12px !important; }
  /* 市场温度卡：卡片被右侧高卡拉伸，表体撑满并三段分配（仪表/数值/四维） */
  .temp-card { display: flex !important; flex-direction: column !important; }
  .temp-card .ant-card-body {
    flex: 1 1 auto !important;
    display: flex !important;
    flex-direction: column !important;
    justify-content: space-between !important;
    gap: 8px !important;
    padding: 6px 14px 12px !important;
  }
  .ant-statistic-title {
    font-size: 11px !important;
    color: #8E8E93 !important;
    margin-bottom: 4px !important;
    font-weight: 500 !important;
  }
  .ant-statistic-content {
    font-size: 22px !important;
    font-weight: 600 !important;
    font-family: 'SF Mono', 'JetBrains Mono', Menlo, Consolas, monospace !important;
    font-variant-numeric: tabular-nums;
  }
  .ant-table-thead > tr > th {
    background: #FAFAFA !important;
    font-weight: 600 !important;
    color: #64748B !important;
    font-size: 11px !important;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    border-bottom: 1px solid #E8E8ED !important;
    padding: 10px 12px !important;
  }
  .ant-table-tbody > tr > td {
    border-bottom: 1px solid #F5F5F7 !important;
    font-size: 13px !important;
    padding: 10px 12px !important;
  }
  .ant-table-tbody > tr:hover > td { background: #F8FAFC !important; }
  /* TOP 10 推荐表：数字列更宽、列间距加大，数值一行不折行 */
  .top-stocks-table .ant-table-thead > tr > th,
  .top-stocks-table .ant-table-tbody > tr > td {
    white-space: nowrap !important;
    padding-left: 14px !important;
    padding-right: 14px !important;
  }
  /* 加密成交记录表：11 列 + 展开列偏密，收窄左右内边距让 1280 宽度下无需横向滚动 */
  .crypto-trades-table .ant-table-thead > tr > th,
  .crypto-trades-table .ant-table-tbody > tr > td {
    white-space: nowrap !important;
    padding-left: 8px !important;
    padding-right: 8px !important;
  }
  .ant-tag {
    border-radius: 20px !important;
    font-size: 11px !important;
    line-height: 20px !important;
    padding: 0 8px !important;
    border: none !important;
  }
  .ant-progress-text { font-size: 11px !important; font-weight: 600 !important; }
  .ant-progress-bg { border-radius: 100px !important; }
  .ant-progress-inner { border-radius: 100px !important; background: #F1F5F9 !important; }
  .ant-divider { border-color: #F0F0F2 !important; margin: 16px 0 !important; }
  .ant-descriptions-bordered .ant-descriptions-item-label {
    background: #FAFAFA !important; font-weight: 500 !important; color: #64748B !important;
    width: 30% !important; font-size: 12px !important;
  }
  .ant-descriptions-bordered .ant-descriptions-item-content { font-size: 13px !important; }

  /* 浅色菜单 */
  .ant-menu-light { background: transparent !important; border-right: none !important; }
  /* 一级项：有下级（.ant-menu-submenu-title）与无下级（.ant-menu-item）共用同一套盒模型，
     否则 submenu-title 会沿用 antd 默认 margin/padding，两排尺寸对不上。 */
  .ant-menu-light .ant-menu-item,
  .ant-menu-light .ant-menu-submenu-title {
    margin: 4px 12px !important;
    width: calc(100% - 24px) !important;
    padding-left: 16px !important;
    padding-right: 12px !important;
    border-radius: 10px !important;
    height: 44px !important;
    line-height: 44px !important;
    color: #64748B !important;
    font-weight: 500 !important;
    font-size: 14px !important;
  }
  .ant-menu-light .ant-menu-item .anticon,
  .ant-menu-light .ant-menu-submenu-title .anticon {
    font-size: 17px !important;
  }
  .ant-menu-light .ant-menu-item:hover,
  .ant-menu-light .ant-menu-submenu-title:hover {
    background: #F1F5F9 !important;
    color: #1A1A1E !important;
  }
  .ant-menu-light .ant-menu-submenu-open > .ant-menu-submenu-title { color: #1A1A1E !important; }
  .ant-menu-light .ant-menu-submenu-arrow { color: #94A3B8 !important; font-size: 11px !important; }
  .ant-menu-light .ant-menu-item-selected {
    background: linear-gradient(135deg, #0052FF, #4D7CFF) !important;
    color: #fff !important;
    font-weight: 600 !important;
    /* 原来这里是 0 2px 8px rgba(0,82,255,0.2)：蓝色色块外圈再叠一层蓝色辉光，
       在白色侧边栏上显得糊成一团。选中态靠底色本身区分就够了，不要投影。 */
    box-shadow: none !important;
  }
  .ant-menu-light .ant-menu-item-selected .ant-menu-item-icon { color: #fff !important; }
  /* 二级项：比一级矮一档、字号小半号，缩进由 App.jsx 的 padding-left 控制 */
  .ant-menu-light .ant-menu-sub .ant-menu-item {
    height: 40px !important;
    line-height: 40px !important;
    font-size: 13.5px !important;
    margin-top: 2px !important;
    margin-bottom: 2px !important;
  }
  .ant-menu-light .ant-menu-sub .ant-menu-item .anticon { font-size: 15px !important; }
  .ant-menu-light .ant-menu-sub.ant-menu-inline { background: transparent !important; }
  .ant-layout-sider-trigger {
    background: #fff !important;
    border-right: none !important;
    border-top: 1px solid #E8E8ED !important;
    color: #8E8E93 !important;
  }
  .ant-layout-sider-trigger:hover { color: #0052FF !important; }

  /* 按钮 */
  .ant-btn {
    border-radius: 10px !important;
    font-weight: 500 !important;
    font-size: 12px !important;
    height: 32px !important;
    padding: 0 16px !important;
  }
  .ant-btn-primary {
    background: linear-gradient(135deg, #0052FF, #4D7CFF) !important;
    border: none !important;
    box-shadow: 0 2px 8px rgba(0,82,255,0.2) !important;
  }
  .ant-btn-primary:hover {
    transform: translateY(-1px) !important;
    box-shadow: 0 4px 14px rgba(0,82,255,0.3) !important;
  }
  .ant-btn-default {
    background: #fff !important;
    border-color: #E8E8ED !important;
    color: #1A1A1E !important;
  }
  .ant-btn-default:hover { border-color: #0052FF !important; color: #0052FF !important; }

  /* 输入框 */
  .ant-input, .ant-select-selector {
    border-radius: 10px !important;
    border-color: #E8E8ED !important;
  }
  .ant-input:focus, .ant-input-focused,
  .ant-select-focused .ant-select-selector {
    border-color: #0052FF !important;
    box-shadow: 0 0 0 2px rgba(0,82,255,0.1) !important;
  }

  /* Tabs */
  .ant-tabs-tab { font-size: 13px !important; font-weight: 500 !important; }
  .ant-tabs-tab-active { font-weight: 600 !important; }
  .ant-tabs-ink-bar { background: #0052FF !important; height: 2px !important; border-radius: 2px; }

  /* LIVE Badge */
  .live-dot {
    width: 6px; height: 6px; border-radius: 50%;
    background: #22C55E; display: inline-block;
    animation: livePulse 2s ease-in-out infinite;
  }
  @keyframes livePulse {
    0%, 100% { opacity: 1; box-shadow: 0 0 0 0 rgba(34,197,94,0.4); }
    50% { opacity: 0.7; box-shadow: 0 0 0 4px rgba(34,197,94,0); }
  }
  .live-pill {
    display: inline-flex; align-items: center; gap: 4px;
    height: 18px; padding: 0 6px; border-radius: 9px;
    background: rgba(34,197,94,0.08);
    font-size: 9px; color: #16A34A; font-weight: 600;
    font-family: 'SF Mono', Menlo, monospace;
    letter-spacing: 0.06em; line-height: 18px;
  }

  /* Skeleton */
  .ant-skeleton-content .ant-skeleton-title,
  .ant-skeleton-content .ant-skeleton-paragraph > li {
    background: linear-gradient(90deg, #F0F0F2 25%, #F8F8FA 50%, #F0F0F2 75%);
    background-size: 200% 100%;
    animation: skeletonShimmer 1.5s ease-in-out infinite;
    border-radius: 4px;
  }
  @keyframes skeletonShimmer {
    0% { background-position: 200% 0; }
    100% { background-position: -200% 0; }
  }

  /* Gauge */
  .gauge-container { position: relative; text-align: center; }

  /* Link hover */
  a { color: #0052FF; text-decoration: none; transition: color 150ms; }
  a:hover { color: #4D7CFF; }
`;
document.head.appendChild(style);

// 版本同步：发现新版本只预取资源，等页面切到后台才静默切换（详见 ./version.js）。
// 原实现把版本号写死在这里（v1.4.0），又与 localStorage 标记互相覆盖，造成每 5 分钟
// 整页刷新 —— 那段已删，版本号改由 vite 从仓库根 VERSION 注入 __APP_VERSION__。
initVersionSync();

const root = ReactDOM.createRoot(document.getElementById('root'));
root.render(
  <ConfigProvider locale={zhCN} theme={{
    token: {
      colorPrimary: '#0052FF',
      colorSuccess: '#22C55E',
      colorWarning: '#F59E0B',
      colorError: '#EF4444',
      colorInfo: '#0052FF',
      borderRadius: 10,
      fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Display', 'PingFang SC', 'Helvetica Neue', sans-serif",
      fontSize: 13,
    },
    components: {
      Menu: { itemBg: 'transparent', itemSelectedBg: 'linear-gradient(135deg, #0052FF, #4D7CFF)', itemColor: '#64748B', itemSelectedColor: '#fff', itemHeight: 44, iconSize: 18 },
      Card: { borderRadiusLG: 14 },
      Table: { headerBg: '#FAFAFA', headerColor: '#64748B', rowHoverBg: '#F8FAFC' },
      Button: { borderRadius: 10, controlHeight: 32 },
      Tag: { borderRadiusSM: 20 },
    },
  }}>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </ConfigProvider>
);
