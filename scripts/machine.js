// 仅供本站批处理脚本调用，第三方行情请求不使用此配置。
function headers(base) {
  if (base !== 'https://topupup.onrender.com') throw new Error('禁止向其他地址发送机器密钥');
  const secret = process.env.TOPUP_ADMIN_SECRET;
  if (!secret) throw new Error('请配置 TOPUP_ADMIN_SECRET');
  return { 'x-admin-secret': secret, 'Content-Type': 'application/json' };
}

function checkStatus(status) {
  if (status === 401 || status === 403) {
    console.error('机器认证失败，请检查 TOPUP_ADMIN_SECRET');
    process.exit(1);
  }
}

function client(base) {
  const api = require('axios').create({ baseURL: base, headers: headers(base), maxRedirects: 0 });
  api.interceptors.response.use(response => response, error => {
    checkStatus(error.response?.status);
    throw new Error(error.message);
  });
  return api;
}

module.exports = { headers, checkStatus, client };
