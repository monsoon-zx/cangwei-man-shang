const { createHash, randomBytes, randomInt, scrypt, timingSafeEqual } = require('node:crypto');
const derive = require('node:util').promisify(scrypt);
const params = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const waiting = [];
let busy = false;

async function key(password, salt) {
  if (busy) {
    if (waiting.length >= 4) throw Object.assign(new Error('认证繁忙，请稍后重试'), { status: 503 });
    await new Promise(resolve => waiting.push(resolve));
  }
  busy = true;
  try {
    return await derive(password, salt, 64, params);
  } finally {
    if (waiting.length) waiting.shift()();
    else busy = false;
  }
}

function passwordError(value) {
  if (typeof value !== 'string' || [...value].length < 8 || !/[a-zA-Z]/.test(value) || !/[0-9]/.test(value)) {
    return '至少 8 位，需同时包含字母和数字';
  }
  if ([...value].length > 128) return '密码最长 128 位';
  return null;
}

async function hashPassword(password) {
  const salt = randomBytes(16);
  const result = await key(password, salt);
  return ['scrypt', 'v1', salt.toString('base64url'), result.toString('base64url')].join('$');
}

async function verifyPassword(password, hash) {
  const match = typeof hash === 'string' && /^scrypt\$v1\$([\w-]{22})\$([\w-]{86})$/.exec(hash);
  if (!match) {
    // 未知邮箱也消耗一次同参数派生。
    await key(password, Buffer.alloc(16));
    return false;
  }
  const salt = Buffer.from(match[1], 'base64url');
  const expected = Buffer.from(match[2], 'base64url');
  if (salt.toString('base64url') !== match[1] || expected.toString('base64url') !== match[2]) return false;
  return timingSafeEqual(await key(password, salt), expected);
}

function secretMatches(actual, expected) {
  if (typeof actual !== 'string' || !expected?.trim()) return false;
  const digest = value => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(actual), digest(expected));
}

function inviteAllowed(code, env = process.env) {
  const mode = env.AUTH_REGISTER_MODE ?? 'invite';
  return mode === 'open' || (mode === 'invite' && secretMatches(code, env.REGISTER_INVITE_CODE));
}

function temporaryPassword() {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let password;
  do {
    password = Array.from({ length: 16 }, () => chars[randomInt(chars.length)]).join('');
  } while (!/[A-Z]/.test(password) || !/[a-z]/.test(password) || !/[0-9]/.test(password));
  return password;
}

module.exports = { passwordError, hashPassword, verifyPassword, secretMatches, inviteAllowed, temporaryPassword };
