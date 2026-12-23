import axios from 'axios';

const api = axios.create({ baseURL: '/api', timeout: 15000 });

const ADMIN_SECRET_KEY = 'cwms_admin_secret';

export function getAdminSecret() {
  try {
    return sessionStorage.getItem(ADMIN_SECRET_KEY) || '';
  } catch {
    return '';
  }
}

export function setAdminSecret(v) {
  try {
    sessionStorage.setItem(ADMIN_SECRET_KEY, v);
  } catch {
    return '';
  }
}

export function clearAdminSecret() {
  try {
    sessionStorage.removeItem(ADMIN_SECRET_KEY);
  } catch {
    return '';
  }
}

api.interceptors.request.use(config => {
  if (['post', 'put', 'patch', 'delete'].includes(config.method?.toLowerCase())) {
    const secret = getAdminSecret();
    if (secret) config.headers['x-admin-secret'] = secret;
  }
  return config;
});

export const getOverview = () => api.get('/market/overview').then(r => r.data);
export const getStocks = (params) => api.get('/stocks', { params }).then(r => r.data);
export const getStockDetail = (code) => api.get(`/stocks/${code}`).then(r => r.data);
export const getIndustries = () => api.get('/industries').then(r => r.data);
export const triggerSync = () => api.post('/sync').then(r => r.data);

// 持仓管理
export const getPortfolio = () => api.get('/portfolio').then(r => r.data);
export const addHolding = (data) => api.post('/portfolio', data).then(r => r.data);
export const deleteHolding = (code) => api.delete(`/portfolio/${code}`).then(r => r.data);

// 设置
export const getSettings = () => api.get('/settings').then(r => r.data);
export const saveSettings = (data) => api.post('/settings', data).then(r => r.data);

export const getPaper = (market) => api.get(`/paper/${market}`).then(r => r.data);
export const getOptionsPaper = () => api.get('/options/paper', { timeout: 25000 }).then(r => r.data);
export const getJobs = () => api.get('/jobs').then(r => r.data);
export const getOpsStatus = () => api.get('/ops/status').then(r => r.data);
export const runJob = (name, secret) => api.post(`/jobs/${name}/run`, null, {
  headers: { Authorization: `Bearer ${secret}` },
}).then(r => r.data);

export default api;
