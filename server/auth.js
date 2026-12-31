'use strict';
/**
 * Token không trạng thái (HMAC) có hạn dùng: <loại>.<hạn, giây>.<chữ ký>.
 * Token đội tự hết hiệu lực khi Operator đổi PIN.
 * Token operator tự hết hiệu lực khi đổi OPERATOR_PASSWORD.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function loadSecret(dataDir) {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  const f = path.join(dataDir, 'secret.key');
  try {
    return fs.readFileSync(f, 'utf8').trim();
  } catch {
    const s = crypto.randomBytes(32).toString('hex');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(f, s, { mode: 0o600 });
    return s;
  }
}

function createAuth({ dataDir, operatorPassword, sessionHours, obsDays }) {
  const secret = loadSecret(dataDir);
  const mac = (msg) => crypto.createHmac('sha256', secret).update(msg).digest('base64url');
  const safeEq = (a, b) => {
    const A = Buffer.from(String(a));
    const B = Buffer.from(String(b));
    return A.length === B.length && crypto.timingSafeEqual(A, B);
  };

  const sessionSec = (Number(sessionHours) > 0 ? Number(sessionHours) : 72) * 3600;
  const obsSec = (Number(obsDays) > 0 ? Number(obsDays) : 30) * 86400;
  const now = () => Math.floor(Date.now() / 1000);
  const sign = (kind, ttl, subject) => {
    const head = `${kind}.${now() + ttl}`;
    return `${head}.${mac(head + ':' + subject)}`;
  };
  const verify = (tok, kind, subject) => {
    const [k, exp, sig, extra] = String(tok || '').split('.');
    if (k !== kind || !/^\d+$/.test(exp || '') || !sig || extra !== undefined) return false;
    return safeEq(sig, mac(`${k}.${exp}:${subject}`)) && Number(exp) > now();
  };
  const teamSubject = (team) => 'team:' + team.id + ':' + team.pin;

  // Chống dò PIN: tối đa 8 lần sai / 5 phút / IP
  const attempts = new Map();
  function tooMany(ip) {
    const now = Date.now();
    const a = attempts.get(ip);
    if (!a || now - a.t > 5 * 60_000) return false;
    return a.n >= 8;
  }
  function fail(ip) {
    const now = Date.now();
    const a = attempts.get(ip);
    if (!a || now - a.t > 5 * 60_000) attempts.set(ip, { n: 1, t: now });
    else a.n++;
  }

  return {
    tooMany,
    fail,
    checkPassword: (pw) => !!operatorPassword && safeEq(pw, operatorPassword),
    operatorToken: () => sign('op', sessionSec, operatorPassword),
    verifyOperator: (tok) => !!operatorPassword && verify(tok, 'op', operatorPassword),
    // Token chỉ-xem cho Program Output / OBS Browser Source: nhúng được vào URL mà không lộ quyền điều khiển Operator
    programToken: () => sign('pg', obsSec, operatorPassword),
    verifyProgram: (tok) => !!operatorPassword && (verify(tok, 'op', operatorPassword) || verify(tok, 'pg', operatorPassword)),
    teamToken: (team) => sign('tm', sessionSec, teamSubject(team)),
    verifyTeam: (tok, team) => !!team && verify(tok, 'tm', teamSubject(team)),
  };
}

module.exports = { createAuth };
