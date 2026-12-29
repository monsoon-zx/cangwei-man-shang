const { createHash, randomBytes } = require('node:crypto');

function cookieName(env = process.env) {
  const local = env.NODE_ENV === 'localdev' || env.APP_ORIGIN?.startsWith('http://');
  return local ? 'cwms_sid' : '__Host-cwms_sid';
}

function cookie(token, env) {
  const name = cookieName(env);
  return `${name}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${token ? 432000 : 0}${name === 'cwms_sid' ? '' : '; Secure'}`;
}

function readToken(req) {
  const name = cookieName();
  const parts = (req.headers.cookie || '').split(';').map(s => s.trim()).filter(s => s.startsWith(name + '='));
  const token = parts.length === 1 && parts[0].slice(name.length + 1);
  return token && /^[\w-]{43}$/.test(token) ? token : null;
}

const digest = token => createHash('sha256').update(token).digest('hex');

async function issueSession(client, req, userId) {
  const token = randomBytes(32).toString('base64url');
  const old = readToken(req);
  if (old) await client.query('DELETE FROM app_private.sessions WHERE id=$1', [digest(old)]);
  await client.query(`INSERT INTO app_private.sessions (id,user_id,expires_at,user_agent,ip)
    VALUES ($1,$2,now()+interval '5 days',$3,$4)`, [digest(token), userId, req.headers['user-agent'], req.ip]);
  return token;
}

async function lookupSession(db, token, res) {
  if (!token) return null;
  const id = digest(token);
  const { rows: [row] } = await db.query(`SELECT u.id,u.email,u.username,u.role,u.must_change_password,
    u.status='active' AND s.expires_at > now() AS valid,
    s.last_seen_at < now()-interval '24 hours' AS renew
    FROM app_private.sessions s JOIN app_private.users u ON u.id=s.user_id WHERE s.id=$1`, [id]);
  if (!row?.valid) return null;
  if (res && row.renew) {
    const result = await db.query(`UPDATE app_private.sessions SET last_seen_at=now(), expires_at=now()+interval '5 days'
      WHERE id=$1 AND expires_at > now() AND last_seen_at < now()-interval '24 hours'`, [id]);
    if (result.rowCount) res.setHeader('Set-Cookie', cookie(token));
  }
  const { id: userId, email, role, must_change_password } = row;
  return { id: userId, email, username: row.username ?? null, role, must_change_password };
}

module.exports = { cookie, readToken, digest, issueSession, lookupSession };
