import axios from 'axios';

const api = axios.create({ baseURL: '/api', timeout: 15000 });

api.interceptors.response.use(response => response, error => {
  if (error.response?.status === 401 && error.config?.url !== '/auth/login') {
    window.dispatchEvent(new Event('session-expired'));
  }
  return Promise.reject(error);
});

export const auth = {
  me: () => api.get('/auth/me'),
  login: (email, password) => api.post('/auth/login', { email, password }),
  register: values => api.post('/auth/register', values),
  changePassword: values => api.post('/auth/change-password', values),
  usernameQuota: () => api.get('/user/username').then(r => r.data),
  updateUsername: username => api.post('/user/username', { username }),
  logout: () => api.post('/auth/logout', {}),
};

export const users = {
  list: () => api.get('/admin/users').then(r => r.data),
  role: (id, role) => api.patch(`/admin/users/${id}/role`, { role }),
  status: (id, status) => api.patch(`/admin/users/${id}/status`, { status }),
  reset: id => api.post(`/admin/users/${id}/reset-password`, {}).then(r => r.data),
  remove: id => api.delete(`/admin/users/${id}`, { data: {} }),
};

export const getOverview = () => api.get('/market/overview').then(r => r.data);
export const getStocks = (params) => api.get('/stocks', { params }).then(r => r.data);
export const getStockDetail = (code) => api.get(`/stocks/${code}`).then(r => r.data);
export const getIndustries = () => api.get('/industries').then(r => r.data);
export const triggerSync = () => api.post('/sync', {}).then(r => r.data);

// 持仓管理
export const getPortfolio = () => api.get('/portfolio').then(r => r.data);
export const addHolding = (data) => api.post('/portfolio', data).then(r => r.data);
export const deleteHolding = (code) => api.delete(`/portfolio/${code}`, { data: {} }).then(r => r.data);

// 设置
export const getSettings = () => api.get('/settings').then(r => r.data);
export const saveSettings = (data) => api.post('/settings', data).then(r => r.data);
export const getStrategyOverview = () => api.get('/admin/strategy-overview', { timeout: 30000 }).then(r => r.data);

export const getPaper = (market) => api.get(`/paper/${market}`).then(r => r.data);
export const getOptionsPaper = () => api.get('/options/paper', { timeout: 25000 }).then(r => r.data);
export const getJobs = () => api.get('/jobs').then(r => r.data);
export const getOpsStatus = () => api.get('/ops/status').then(r => r.data);
export const runJob = name => api.post(`/jobs/${name}/run`, {}).then(r => r.data);

export default api;
