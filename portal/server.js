'use strict';
// Cop On Top client portal: logins, camera permissions, live video (via go2rtc) and PTZ.
// Uses only Node's built-in modules, so there is nothing to npm install.

const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const { spawn } = require('child_process');

const PORT = Number(process.env.COT_PORT || 3000);
const DATA_DIR = process.env.COT_DATA || '/var/lib/cop-on-top';
const DB_FILE = path.join(DATA_DIR, 'db.json');
const SETUP_FILE = path.join(DATA_DIR, 'setup-code.txt');
const PUB = path.join(__dirname, 'public');
const G2R = { host: '127.0.0.1', port: Number(process.env.COT_G2R_PORT || 1984) };
// Test copy of the portal shows a banner so nobody mistakes it for the real one.
const BANNER = process.env.COT_BANNER || '';
const SESSION_MS = 12 * 3600 * 1000;

// ---------------------------------------------------------------- storage
function loadDb() {
  try { return JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); }
  catch { return { users: [], cameras: [], setupCode: null }; }
}
let db = loadDb();
function saveDb() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, DB_FILE);
}
const newId = (p) => p + crypto.randomBytes(5).toString('hex');

// First run: create a one-time setup code that only someone with server access can read.
if (db.users.length === 0) {
  if (!db.setupCode) db.setupCode = crypto.randomBytes(4).toString('hex').toUpperCase();
  saveDb();
  try { fs.writeFileSync(SETUP_FILE, db.setupCode + '\n', { mode: 0o600 }); } catch (e) { console.error(e); }
  console.log('Setup code:', db.setupCode);
}

// ---------------------------------------------------------------- passwords + sessions
function hashPw(pw, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: crypto.scryptSync(String(pw), salt, 64).toString('hex') };
}
function checkPw(user, pw) {
  const h = Buffer.from(hashPw(pw, user.salt).hash, 'hex');
  const s = Buffer.from(user.hash, 'hex');
  return h.length === s.length && crypto.timingSafeEqual(h, s);
}
const sessions = new Map(); // token -> { uid, exp }
function getCookie(req, name) {
  const m = (req.headers.cookie || '').match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
  return m ? m[1] : null;
}
function currentUser(req) {
  const tok = getCookie(req, 'cot_s');
  if (!tok) return null;
  const s = sessions.get(tok);
  if (!s || s.exp < Date.now()) { sessions.delete(tok); return null; }
  return db.users.find(u => u.id === s.uid) || null;
}
const fails = new Map(); // ip -> { n, until }
function clientIp(req) {
  return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
}

// ---------------------------------------------------------------- helpers
function send(res, code, obj, headers = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(code, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, headers));
  res.end(body);
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > 65536) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(new Error('bad json')); } });
    req.on('error', reject);
  });
}
const publicUser = u => ({ id: u.id, name: u.name, username: u.username, role: u.role, cameras: u.cameras || [], hold: u.role === 'admin' ? null : (u.hold || null) });
// Scrolling text over the video, set per camera by an admin. style: 'label' (small strip) or 'big' (demo watermark).
const tickerOut = c => c.ticker && c.ticker.on && c.ticker.text ? { text: c.ticker.text, style: c.ticker.style } : null;
const aiReady = () => !!AI.key;
const publicCam = c => ({ id: c.id, name: c.name, site: c.site, ptz: !!c.ptz, hd: !!c.hdChannel, ticker: tickerOut(c) });
const adminCam = c => ({ id: c.id, name: c.name, site: c.site, host: c.host, webPort: c.webPort, rtspPort: c.rtspPort, channel: c.channel, hdChannel: c.hdChannel || null, ptz: !!c.ptz, camUser: c.camUser, hasPass: !!c.camPass, alerts: alertCfg(c), alertLog: (c.alertLog || []).slice(0, 10), listening: (alertConns.get(c.id) || {}).status || '', ticker: c.ticker || { on: false, text: '', style: 'label' } });
// A client on hold (billing or technical) can still log in but sees no cameras.
function camsFor(u) {
  if (u.role !== 'admin' && u.hold) return [];
  return u.role === 'admin' ? db.cameras : db.cameras.filter(c => (u.cameras || []).includes(c.id));
}
const clean = (v, max = 80) => String(v == null ? '' : v).trim().slice(0, max);
const port = v => { const n = Number(v); return Number.isInteger(n) && n > 0 && n < 65536 ? n : null; };


// ---------------------------------------------------------------- quotes & contact messages (public website)
// Prices live here so the emailed quote can't be edited in the browser.
const PRICE_TOWER = 911, PRICE_MONITOR = 175;
const MAIL = { key: process.env.RESEND_API_KEY || '', from: process.env.MAIL_FROM || 'Cop On Top <quotes@cop-on-top.com>', to: (process.env.MAIL_TO || 'support@cop-on-top.com').split(',').map(x => x.trim()).filter(Boolean) };
const leadHits = new Map();
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = n => '$' + Number(n).toLocaleString('en-US');
function calcQuote(b) {
  const int = (v, lo, hi, d) => { const n = parseInt(v, 10); return isNaN(n) ? d : Math.min(hi, Math.max(lo, n)); };
  const t = int(b.towers, 1, 50, 1), m = int(b.months, 1, 36, 1), mon = !!b.monitoring, az = b.state !== 'out';
  const per = t * PRICE_TOWER + (mon ? t * PRICE_MONITOR : 0);
  return { towers: t, months: m, monitoring: mon, arizona: az, perMonth: per, total: per * m };
}
function sendMail(msg) {
  if (!MAIL.key) return Promise.resolve({ ok: false, why: 'email not set up yet' });
  const body = JSON.stringify(Object.assign({ from: MAIL.from }, msg));
  return new Promise(resolve => {
    const r = https.request({ host: 'api.resend.com', path: '/emails', method: 'POST', timeout: 15000, family: 4,
      headers: { Authorization: 'Bearer ' + MAIL.key, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, res => {
      let d = ''; res.on('data', x => d += x);
      res.on('end', () => resolve(res.statusCode < 300 ? { ok: true } : { ok: false, why: 'email service said ' + res.statusCode + ': ' + d.slice(0, 200) }));
    });
    r.on('timeout', () => r.destroy(new Error('timeout')));
    r.on('error', e => resolve({ ok: false, why: e.code || e.message }));
    r.end(body);
  });
}
function quoteRows(q) {
  return [[q.towers + ' tower' + (q.towers > 1 ? 's' : '') + ' × ' + money(PRICE_TOWER), money(q.towers * PRICE_TOWER) + '/mo'],
    ['Live monitoring', q.monitoring ? money(q.towers * PRICE_MONITOR) + '/mo' : 'Not included (alerts go to your crew)'],
    ['Delivery, setup & pickup', q.arizona ? 'Free (Arizona)' : "Outside Arizona: we'll quote delivery"],
    ['Per month', money(q.perMonth)],
    [q.months + ' month' + (q.months > 1 ? 's' : '') + ' total', money(q.total) + (q.arizona ? '' : ' + delivery')]];
}
function mailHtml(title, intro, rows, outro) {
  return `<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;color:#141829">
<div style="background:#141B3D;padding:20px 24px;border-top:6px solid #ECF20C"><span style="color:#fff;font-size:20px;font-weight:bold;letter-spacing:.04em">COP ON TOP</span><br><span style="color:#93A0C8;font-size:12px;letter-spacing:.14em">SMARTER SURVEILLANCE</span></div>
<div style="padding:24px;border:1px solid #DDE3F2;border-top:0"><h2 style="margin:0 0 10px;color:#141B3D">${esc(title)}</h2><p style="margin:0 0 18px;line-height:1.5">${intro}</p>
<table style="width:100%;border-collapse:collapse;font-size:15px">${rows.map(r => `<tr><td style="padding:9px 0;border-bottom:1px solid #EEF1F8;color:#4B5773">${esc(r[0])}</td><td style="padding:9px 0;border-bottom:1px solid #EEF1F8;text-align:right;font-weight:bold">${esc(r[1])}</td></tr>`).join('')}</table>
<p style="margin:18px 0 0;line-height:1.5;color:#4B5773;font-size:14px">${outro}</p></div></div>`;
}
async function handleLead(req, res) {
  const ip = clientIp(req), now = Date.now();
  const hits = (leadHits.get(ip) || []).filter(t => t > now - 10 * 60 * 1000);
  if (hits.length >= 6) return send(res, 429, { error: 'Too many requests. Give it a few minutes or just call us.' });
  hits.push(now); leadHits.set(ip, hits);
  const b = await readJson(req);
  if (b.website) return send(res, 200, { ok: true }); // bots fill the hidden field
  const kind = b.kind === 'contact' ? 'contact' : 'quote';
  const lead = { id: newId('l_'), at: new Date().toISOString(), kind, name: clean(b.name, 80), company: clean(b.company, 80),
    email: clean(b.email, 120), phone: clean(b.phone, 40), message: clean(b.message, 2000) };
  const emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(lead.email);
  if (kind === 'quote') {
    if (!emailOk || lead.phone.replace(/\D/g, '').length < 7) return send(res, 400, { error: 'Add a valid email and phone number.' });
    lead.quote = calcQuote(b);
  } else {
    if (!lead.name || !lead.message || (!emailOk && lead.phone.replace(/\D/g, '').length < 7)) return send(res, 400, { error: 'Add your name, a message, and a phone or email.' });
  }
  db.leads = db.leads || [];
  db.leads.unshift(lead); db.leads = db.leads.slice(0, 500); saveDb();

  const who = [lead.name, lead.company].filter(Boolean).join(' · ') || 'Someone';
  const contactRows = [['Name', lead.name || '—'], ['Company', lead.company || '—'], ['Email', lead.email || '—'], ['Phone', lead.phone || '—']];
  let mailed = { ok: false, why: 'email not set up yet' };
  if (kind === 'quote') {
    const q = lead.quote;
    mailed = await sendMail({ to: [lead.email], reply_to: MAIL.to[0], subject: 'Your Cop On Top quote: ' + money(q.perMonth) + '/mo',
      html: mailHtml('Your quote is ready', `Thanks${lead.name ? ', ' + esc(lead.name.split(' ')[0]) : ''}! Here's the setup you priced out. Month to month, no contract.`, quoteRows(q),
        `Questions or ready to go? Just reply to this email or call HQ at <b>602-699-4400</b>.${q.arizona ? '' : ' We\'ll follow up with your delivery cost.'}`) });
    await sendMail({ to: MAIL.to, reply_to: lead.email, subject: 'New quote: ' + who + ' · ' + q.towers + ' tower' + (q.towers > 1 ? 's' : '') + ' · ' + money(q.perMonth) + '/mo',
      html: mailHtml('New quote request', esc(who) + ' built a quote on the website. They already got a copy by email.', contactRows.concat(quoteRows(q)), 'Reply to this email to answer them directly.') });
  } else {
    mailed = await sendMail({ to: MAIL.to, reply_to: emailOk ? lead.email : undefined, subject: 'Website message from ' + who,
      html: mailHtml('New message from the website', esc(lead.message).replace(/\n/g, '<br>'), contactRows, emailOk ? 'Reply to this email to answer them directly.' : 'They left a phone number. Give them a call.') });
  }
  lead.emailed = mailed.ok; if (!mailed.ok) lead.emailError = mailed.why; saveDb();
  if (!mailed.ok && MAIL.key) console.error('lead email failed:', mailed.why);
  return send(res, 200, { ok: true, emailed: mailed.ok, quote: lead.quote || null });
}

// ---------------------------------------------------------------- go2rtc streams
function g2r(method, p) {
  return new Promise((resolve) => {
    const r = http.request({ host: G2R.host, port: G2R.port, method, path: p, timeout: 5000 }, res => {
      let d = ''; res.on('data', c => d += c); res.on('end', () => resolve({ status: res.statusCode, body: d }));
    });
    r.on('timeout', () => r.destroy());
    r.on('error', () => resolve({ status: 0, body: '' }));
    r.end();
  });
}
function rtspUrl(c, ch) {
  const auth = c.camUser ? encodeURIComponent(c.camUser) + ':' + encodeURIComponent(c.camPass || '') + '@' : '';
  return `rtsp://${auth}${c.host}:${c.rtspPort}/Streaming/Channels/${ch}`;
}
// Each camera gets a standard stream (id) and, if set, an HD stream (id_hd).
// go2rtc only pulls from the camera while someone is watching that stream.
function streamDefs(c) {
  const d = { [c.id]: rtspUrl(c, c.channel || 102) };
  if (c.hdChannel) d[c.id + '_hd'] = rtspUrl(c, c.hdChannel);
  return d;
}
async function pushStream(c) {
  await g2r('DELETE', '/api/streams?src=' + encodeURIComponent(c.id));
  await g2r('DELETE', '/api/streams?src=' + encodeURIComponent(c.id + '_hd'));
  for (const [name, src] of Object.entries(streamDefs(c))) {
    await g2r('PUT', '/api/streams?name=' + encodeURIComponent(name) + '&src=' + encodeURIComponent(src));
  }
}
async function syncStreams(force) {
  const r = await g2r('GET', '/api/streams');
  if (r.status !== 200) return false;
  let have = {}; try { have = JSON.parse(r.body) || {}; } catch {}
  const want = new Set();
  for (const c of db.cameras) {
    const names = Object.keys(streamDefs(c)); names.forEach(n => want.add(n));
    if (force || names.some(n => !have[n])) await pushStream(c);
  }
  for (const name of Object.keys(have)) if (!want.has(name) && !/_(pb|clip)_/.test(name)) await g2r('DELETE', '/api/streams?src=' + encodeURIComponent(name));
  return true;
}
(async function initialSync() {
  for (let i = 0; i < 30; i++) { if (await syncStreams(true)) return; await new Promise(r => setTimeout(r, 2000)); }
  console.error('go2rtc not reachable');
})();
setInterval(() => syncStreams(false), 5 * 60 * 1000);

// ---------------------------------------------------------------- camera HTTP (ISAPI) with Digest auth
function parseAuth(h) {
  const p = {};
  String(h).replace(/(\w+)=(?:"([^"]*)"|([^,\s]*))/g, (m, k, q, v) => { p[k.toLowerCase()] = q !== undefined ? q : v; });
  return p;
}
function digestHeader(h, method, uri, user, pass) {
  const p = parseAuth(h);
  const algo = (p.algorithm || 'MD5').toUpperCase();
  const H = s => crypto.createHash(/SHA-?256/.test(algo) ? 'sha256' : 'md5').update(s).digest('hex');
  const nc = '00000001', cnonce = crypto.randomBytes(8).toString('hex');
  let ha1 = H(`${user}:${p.realm}:${pass}`);
  if (/-SESS$/.test(algo)) ha1 = H(`${ha1}:${p.nonce}:${cnonce}`);
  const ha2 = H(`${method}:${uri}`);
  const qop = p.qop ? (p.qop.split(',').map(x => x.trim()).find(x => x === 'auth') || p.qop.split(',')[0].trim()) : '';
  const response = qop ? H(`${ha1}:${p.nonce}:${nc}:${cnonce}:${qop}:${ha2}`) : H(`${ha1}:${p.nonce}:${ha2}`);
  let out = `Digest username="${user}", realm="${p.realm}", nonce="${p.nonce}", uri="${uri}", response="${response}"`;
  if (p.opaque) out += `, opaque="${p.opaque}"`;
  if (p.algorithm) out += `, algorithm=${p.algorithm}`;
  if (qop) out += `, qop=${qop}, nc=${nc}, cnonce="${cnonce}"`;
  return out;
}
// Node joins repeated WWW-Authenticate headers with ", " which mangles them. Read them one by one.
function authHeaders(res) {
  const out = [];
  for (let i = 0; i < res.rawHeaders.length; i += 2) if (/^www-authenticate$/i.test(res.rawHeaders[i])) out.push(res.rawHeaders[i + 1]);
  return out;
}
// Prefer plain MD5 Digest (what every camera supports), then any Digest.
const isMd5 = x => !/algorithm=/i.test(x) || /algorithm="?MD5"?(?:[,\s]|$)/i.test(x);
const pickDigest = list => list.find(x => /^digest/i.test(x) && isMd5(x)) || list.find(x => /^digest/i.test(x));
function isapi(c, method, uri, body) {
  if (c.sess) return plainReq(c.host, c.webPort, method, uri, body, c.sess);
  return new Promise((resolve) => {
    const go = (auth) => {
      const headers = {};
      if (body) { headers['Content-Type'] = 'application/xml'; headers['Content-Length'] = Buffer.byteLength(body); }
      if (auth) headers.Authorization = auth;
      const r = http.request({ host: c.host, port: c.webPort, method, path: uri, headers, timeout: 6000 }, res => {
        let d = ''; res.on('data', x => d += x);
        res.on('end', () => {
          const list = authHeaders(res);
          if (res.statusCode === 401 && !auth && list.length) {
            const dig = (c.algo ? list.find(x => new RegExp('algorithm="?' + c.algo, 'i').test(x)) : null) || pickDigest(list);
            if (dig) return go(digestHeader(dig, method, uri, c.camUser || '', c.camPass || ''));
            if (list.find(x => /^basic/i.test(x))) return go('Basic ' + Buffer.from(`${c.camUser}:${c.camPass}`).toString('base64'));
          }
          resolve({ status: res.statusCode, body: d, auth: list, sent: auth ? auth.replace(/response="[^"]*"/, 'response="…"') : null });
        });
      });
      r.on('timeout', () => r.destroy(new Error('timeout')));
      r.on('error', e => resolve({ status: 0, body: e.message }));
      if (body) r.write(body);
      r.end();
    };
    go(null);
  });
}
const ptzTimers = new Map();
function ptzMove(c, pan, tilt, zoom) {
  const xml = `<?xml version="1.0" encoding="UTF-8"?><PTZData><pan>${pan}</pan><tilt>${tilt}</tilt><zoom>${zoom}</zoom></PTZData>`;
  return isapi(c, 'PUT', '/ISAPI/PTZCtrl/channels/1/continuous', xml);
}
function armWatchdog(c) {
  clearTimeout(ptzTimers.get(c.id));
  ptzTimers.set(c.id, setTimeout(() => { ptzMove(c, 0, 0, 0); ptzTimers.delete(c.id); }, 1600));
}
function tcpCheck(host, p, ms = 5000) {
  return new Promise(resolve => {
    const s = net.connect({ host, port: p });
    const done = ok => { s.destroy(); resolve(ok); };
    s.setTimeout(ms, () => done(false));
    s.on('connect', () => done(true));
    s.on('error', () => done(false));
  });
}

// ---------------------------------------------------------------- automatic tower setup (Hikvision ISAPI)
// Uses the camera's admin password for this one setup only. It is never saved.
const xmlVal = (x, tag) => { const m = String(x).match(new RegExp('<' + tag + '[^>]*>([^<]*)</' + tag + '>')); return m ? m[1] : ''; };
const xmlEsc = s => String(s).replace(/[<>&'"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));
const setTag = (x, tag, val) => x.replace(new RegExp('(<' + tag + '(?:\\s[^>]*)?>)[^<]*(</' + tag + '>)', 'g'), '$1' + val + '$2');
const okXml = r => r.status === 200 && !/<statusCode>(?!1<)\d+</.test(r.body);
const errText = r => r.status === 0 ? "can't reach the camera" : r.status === 401 ? 'admin password was rejected' : (xmlVal(r.body, 'subStatusCode') || xmlVal(r.body, 'statusString') || 'HTTP ' + r.status);

// sess = { cookie, tag } from sessionLogin(). Newer firmware uses a SessionTag header instead of a cookie.
function plainReq(host, p, method, uri, body, sess) {
  return new Promise(resolve => {
    const headers = {};
    if (body) { headers['Content-Type'] = 'application/xml'; headers['Content-Length'] = Buffer.byteLength(body); }
    if (sess && sess.cookie) headers.Cookie = sess.cookie;
    if (sess && sess.tag) headers.SessionTag = sess.tag;
    const r = http.request({ host, port: p, method, path: uri, headers, timeout: 8000 }, res => {
      let d = ''; res.on('data', x => d += x);
      res.on('end', () => resolve({ status: res.statusCode, body: d, cookies: [].concat(res.headers['set-cookie'] || []) }));
    });
    r.on('timeout', () => r.destroy(new Error('timeout')));
    r.on('error', e => resolve({ status: 0, body: e.message, cookies: [] }));
    if (body) r.write(body);
    r.end();
  });
}
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
// Same password hashing the camera's own login page uses.
function encodePwd(pw, o, irreversible) {
  let s;
  if (irreversible) { s = sha256(o.userName + o.salt + pw); s = sha256(s + o.challenge); for (let i = 2; i < o.iterations; i++) s = sha256(s); }
  else { s = sha256(pw) + o.challenge; for (let i = 1; i < o.iterations; i++) s = sha256(s); }
  return s;
}
// The camera's web page encrypts user names and passwords ("security=1") when saving users.
// Key: sha256 chain of the logged-in user's password, same as the page's _strToAESKey().
// Firmware differs in exactly how it builds the key, so secCtx returns every likely recipe and
// verifySec picks the one that decrypts the admin's own name. Nothing is changed while testing.
const AES_K = 'AaBbCcDd1234!@#$';
async function secCtx(c, user, pass) {
  const r = await isapi(c, 'GET', '/ISAPI/Security/capabilities?username=' + encodeURIComponent(user));
  if (r.status !== 200) return null;
  const m = r.body.match(/<securityVersion[^>]*opt="([^"]*)"/);
  const vers = m ? m[1].split(',').map(Number) : [];
  const ver = vers.includes(1) ? 1 : (vers[0] || 0);
  const iter = Number(xmlVal(r.body, 'keyIterateNum')) || 100;
  const salt = xmlVal(r.body, 'salt'), salt2 = xmlVal(r.body, 'salt2'), irr = xmlVal(r.body, 'isIrreversible') === 'true';
  const info = `v${vers.join('/') || '?'} it${iter}${irr ? ' irr' : ''}${salt ? ' s1' : ''}${salt2 ? ' s2' : ''}`;
  if (!ver) return { info, cands: [] };
  const bases = [['p', pass]];
  if (salt) { const h = sha256(user + salt + pass); bases.unshift(['h', h]); bases.push(['hz', sha256(user + salt + '\0'.repeat(Math.max(0, 64 - Buffer.byteLength(salt))) + pass)]); if (salt2) { bases.unshift(['h2', sha256(h + salt2)]); bases.push(['u2', sha256(user + salt2 + pass)]); } }
  const cands = [];
  for (const [bn, base] of bases) for (const mix of ['a', 'b']) for (const extra of [0, 1]) for (const b64 of [true, false]) {
    let t = mix === 'a' ? sha256(base + AES_K) : sha256(sha256(base) + AES_K);
    for (let i = 1; i < iter + extra; i++) t = sha256(t);
    cands.push({ ver, key: t.slice(0, 32), b64, name: bn + mix + extra + (b64 ? '' : 'r') });
  }
  return { info, cands };
}
// Hikvision pads with zeros, not the usual PKCS#7 (ISAPI developer guide, AESEncryption sample).
function aesEnc(ctx, iv, val) {
  const ci = crypto.createCipheriv('aes-128-cbc', Buffer.from(ctx.key, 'hex'), Buffer.from(iv, 'hex'));
  ci.setAutoPadding(false);
  let plain = ctx.b64 === false ? Buffer.from(String(val), 'utf8') : Buffer.from(Buffer.from(String(val), 'utf8').toString('base64'), 'utf8');
  if (plain.length % 16) plain = Buffer.concat([plain, Buffer.alloc(16 - plain.length % 16)]);
  return Buffer.concat([ci.update(plain), ci.final()]).toString('hex');
}
function aesDec(ctx, iv, hex) {
  try {
    const raw = Buffer.from(hex, 'hex');
    if (!raw.length || raw.length % 16) return null;
    const de = crypto.createDecipheriv('aes-128-cbc', Buffer.from(ctx.key, 'hex'), Buffer.from(iv, 'hex'));
    de.setAutoPadding(false);
    let out = Buffer.concat([de.update(raw), de.final()]);
    const last = out[out.length - 1];
    if (last > 0 && last <= 16 && out.subarray(out.length - last).every(x => x === last)) out = out.subarray(0, out.length - last);
    let end = out.length; while (end > 0 && out[end - 1] === 0) end--;
    const txt = out.subarray(0, end).toString('utf8');
    return ctx.b64 === false ? txt : Buffer.from(txt, 'base64').toString('utf8');
  } catch { return null; }
}
const newIv = () => crypto.createHash('md5').update(String(Date.now()) + Math.random()).digest('hex');
// Read the user list encrypted once and find the recipe that decrypts our own name.
// Returns { ctx } on success, { plain: true } if names come back unencrypted, or { why }.
async function verifySec(c, sc, user) {
  if (!sc.cands.length) return { why: 'no encryption offered (' + sc.info + ')' };
  const iv = newIv(), ver = sc.cands[0].ver;
  const r = await isapi(c, 'GET', `/ISAPI/Security/users?security=${ver}&iv=${iv}`);
  if (r.status !== 200) return { why: 'users list ' + errText(r) };
  const raw = (r.body.match(/<userName>([^<]*)<\/userName>/g) || []).map(x => x.replace(/<\/?userName>/g, ''));
  for (const k of sc.cands) if (raw.some(x => aesDec(k, iv, x) === user)) return { ctx: Object.assign({ encNames: true }, k) };
  // Guide: security=1 encrypts only passwords. If names come back plain, prove the key on a password-free read isn't possible,
  // so use the guide's standard recipe and leave names unencrypted.
  if (raw.includes(user)) return { plain: true };
  return { why: 'no recipe decrypted the names (' + sc.info + ', ' + raw.length + ' users, ' + sc.cands.length + ' tried)' };
}
function userXmlSec(ctx, iv, id, user, loginPw, pw, inherent) {
  const f = s => ctx ? aesEnc(ctx, iv, s) : xmlEsc(s);
  const n = ctx && ctx.encNames !== false ? f(user) : xmlEsc(user);
  return `<?xml version="1.0" encoding="UTF-8"?><User><id>${id}</id><userName>${n}</userName><loginPassword>${f(loginPw)}</loginPassword><password>${f(pw)}</password><bondIpList><bondIp><id>1</id><ipAddress>0.0.0.0</ipAddress><ipv6Address>::</ipv6Address></bondIp></bondIpList><macAddress></macAddress><userLevel>Operator</userLevel><attribute><inherent>${inherent || 'false'}</inherent></attribute></User>`;
}
const secQ = (ctx, iv) => ctx ? `?security=${ctx.ver}&iv=${iv}` : '';

async function sessionLogin(host, p, user, pw) {
  const cap = await plainReq(host, p, 'GET', '/ISAPI/Security/sessionLogin/capabilities?username=' + encodeURIComponent(user));
  if (cap.status !== 200) return { ok: false, why: 'login capabilities ' + errText(cap) };
  const o = { userName: user, salt: xmlVal(cap.body, 'salt'), challenge: xmlVal(cap.body, 'challenge'), iterations: Number(xmlVal(cap.body, 'iterations')) || 100 };
  const irr = xmlVal(cap.body, 'isIrreversible') === 'true';
  const sid = xmlVal(cap.body, 'sessionID');
  let body = `<SessionLogin><userName>${xmlEsc(user)}</userName><password>${encodePwd(pw, o, irr)}</password><sessionID>${sid}</sessionID>`;
  const ver = xmlVal(cap.body, 'sessionIDVersion');
  if (ver) body += `<isSessionIDValidLongTerm>false</isSessionIDValidLongTerm><sessionIDVersion>${ver}</sessionIDVersion>`;
  if (xmlVal(cap.body, 'isSupportSessionTag') === 'true') body += '<isNeedSessionTag>true</isNeedSessionTag>';
  body += '</SessionLogin>';
  const r = await plainReq(host, p, 'POST', '/ISAPI/Security/sessionLogin?timeStamp=' + Date.now(), body);
  if (!okXml(r)) {
    const lock = xmlVal(r.body, 'lockStatus') === 'lock' ? ' (account locked' + (xmlVal(r.body, 'unlockTime') ? ' for ' + xmlVal(r.body, 'unlockTime') + 's' : '') + ')' : '';
    const left = xmlVal(r.body, 'retryLoginTime') ? ', ' + xmlVal(r.body, 'retryLoginTime') + ' tries left' : '';
    return { ok: false, why: (r.status === 401 ? 'password rejected' : 'web login ' + errText(r)) + lock + left };
  }
  const cookie = r.cookies.map(c => c.split(';')[0]).join('; ');
  return { ok: true, sess: { cookie, tag: xmlVal(r.body, 'sessionTag') } };
}

// Log in as admin: try Digest first, then the camera web page's own session login.
async function adminConnect(host, webPort, pass) {
  const c = { host, webPort, camUser: 'admin', camPass: pass };
  const info = await isapi(c, 'GET', '/ISAPI/System/deviceInfo');
  if (info.status === 200) return { ok: true, c, info };
  if (info.status !== 401) return { ok: false, status: info.status, why: errText(info) };
  const s = await sessionLogin(host, webPort, 'admin', pass);
  if (!s.ok) return { ok: false, status: 401, why: s.why };
  c.sess = s.sess;
  const info2 = await isapi(c, 'GET', '/ISAPI/System/deviceInfo');
  if (info2.status === 200) return { ok: true, c, info: info2 };
  return { ok: false, status: info2.status, why: 'logged in, but the camera still refused: ' + errText(info2) };
}

async function scanTower(host, adminPass, extra) {
  const ports = new Set();
  for (let p = 80; p <= 130; p++) ports.add(p);
  for (let p = 8080; p <= 8090; p++) ports.add(p);
  for (const p of extra) ports.add(p);
  const list = [...ports];
  const open = [];
  for (let i = 0; i < list.length; i += 25) {
    const chunk = list.slice(i, i + 25);
    const res = await Promise.all(chunk.map(p => tcpCheck(host, p, 2500)));
    chunk.forEach((p, j) => { if (res[j]) open.push(p); });
  }
  const found = [];
  for (const webPort of open) {
    const probe = await plainReq(host, webPort, 'GET', '/ISAPI/System/deviceInfo');
    if (probe.status !== 401 && probe.status !== 200) continue;
    const con = await adminConnect(host, webPort, adminPass);
    if (!con.ok) { found.push({ webPort, error: 'Found a camera here, but admin login failed: ' + con.why }); continue; }
    const c = con.c, info = con.info;
    if (!/<DeviceInfo/i.test(info.body)) continue;
    const item = { webPort, model: xmlVal(info.body, 'model'), deviceName: xmlVal(info.body, 'deviceName'), serial: xmlVal(info.body, 'serialNumber'), type: xmlVal(info.body, 'deviceType') };
    const acc = await isapi(c, 'GET', '/ISAPI/Security/adminAccesses');
    const m = acc.body.match(/<protocol>RTSP<\/protocol>\s*<portNo>(\d+)<\/portNo>/i);
    item.rtspPort = m ? Number(m[1]) : null;
    item.rtspOpen = item.rtspPort ? await tcpCheck(host, item.rtspPort) : false;
    const ptz = await isapi(c, 'GET', '/ISAPI/PTZCtrl/channels/1/capabilities');
    item.ptz = ptz.status === 200 && /PTZChanelCap|PTZChannelCap|ContinuousPanTiltSpace/i.test(ptz.body);
    const ex = db.cameras.find(x => x.host === host && x.webPort === webPort);
    item.existing = ex ? ex.name : null;
    found.push(item);
  }
  return { open, found };
}

async function configStream(c, ch, opts) {
  const g = await isapi(c, 'GET', '/ISAPI/Streaming/channels/' + ch);
  if (g.status !== 200) return { ok: false, detail: 'read failed: ' + errText(g) };
  let x = g.body;
  x = setTag(x, 'videoCodecType', 'H.264');
  x = x.replace(/<H265Profile>[^<]*<\/H265Profile>/g, '<H264Profile>Main</H264Profile>');
  x = setTag(x, 'videoQualityControlType', 'VBR');
  x = setTag(x, 'vbrUpperCap', String(opts.kbps));
  x = setTag(x, 'maxFrameRate', String(opts.fps * 100));
  x = setTag(x, 'GovLength', String(opts.gop));
  if (opts.width) { x = setTag(x, 'videoResolutionWidth', String(opts.width)); x = setTag(x, 'videoResolutionHeight', String(opts.height)); }
  x = x.replace(/(<Audio[^>]*>[\s\S]*?<enabled>)true(<\/enabled>)/, '$1false$2');
  const p = await isapi(c, 'PUT', '/ISAPI/Streaming/channels/' + ch, x);
  return okXml(p) ? { ok: true, detail: `${opts.width ? opts.width + '×' + opts.height + ', ' : ''}H.264, ${opts.fps} fps, ${opts.kbps} Kbps` } : { ok: false, detail: errText(p) };
}

// Set the camera clock: first to our server's time right now (Arizona, no daylight saving),
// then keep it right with an internet time server. NTP is given by IP address too, in case the
// tower has no working DNS.
async function setupClock(c) {
  const az = new Date(Date.now() - 7 * 3600e3).toISOString().slice(0, 19) + '-07:00';
  const t = await isapi(c, 'GET', '/ISAPI/System/time');
  if (t.status !== 200) return { label: 'Clock', ok: false, detail: 'could not read (' + errText(t) + ')' };
  let x = setTag(setTag(t.body, 'timeMode', 'manual'), 'timeZone', 'MST+7:00:00');
  x = /<localTime>/.test(x) ? setTag(x, 'localTime', az) : x.replace('</timeMode>', '</timeMode><localTime>' + az + '</localTime>');
  const setNow = okXml(await isapi(c, 'PUT', '/ISAPI/System/time', x));
  const ntp = await isapi(c, 'GET', '/ISAPI/System/time/ntpServers/1');
  let ntpOk = false;
  if (ntp.status === 200) {
    let n = setTag(setTag(ntp.body, 'addressingFormatType', 'ipaddress'), 'ipAddress', '129.6.15.28');
    if (!/<ipAddress>/.test(n)) n = n.replace('</addressingFormatType>', '</addressingFormatType><ipAddress>129.6.15.28</ipAddress>');
    n = setTag(n, 'synchronizeInterval', '60');
    ntpOk = okXml(await isapi(c, 'PUT', '/ISAPI/System/time/ntpServers/1', n));
  }
  if (ntpOk) { const t2 = await isapi(c, 'GET', '/ISAPI/System/time'); if (t2.status === 200) await isapi(c, 'PUT', '/ISAPI/System/time', setTag(setTag(t2.body, 'timeMode', 'NTP'), 'timeZone', 'MST+7:00:00')); }
  const chk = await isapi(c, 'GET', '/ISAPI/System/time');
  const now = xmlVal(chk.body, 'localTime');
  return { label: 'Clock', ok: setNow, detail: (setNow ? 'set to ' : 'could not set (' + errText(chk) + '), camera says ') + (now ? now.slice(0, 16).replace('T', ' ') : '?') + ' Arizona' + (ntpOk ? ', internet time on' : ', internet time not saved') };
}

// Burn "COP ON TOP" into the camera's own picture, so it shows in SD card recordings too.
async function setupOsd(c) {
  const base = '/ISAPI/System/Video/inputs/channels/1/overlays/text';
  const g = await isapi(c, 'GET', base + '/1');
  let r;
  if (g.status === 200 && /<TextOverlay/.test(g.body)) {
    let x = setTag(setTag(g.body, 'enabled', 'true'), 'displayText', 'COP ON TOP');
    r = await isapi(c, 'PUT', base + '/1', x);
  } else {
    r = await isapi(c, 'POST', base, '<?xml version="1.0" encoding="UTF-8"?><TextOverlay><id>1</id><enabled>true</enabled><positionX>16</positionX><positionY>32</positionY><displayText>COP ON TOP</displayText></TextOverlay>');
  }
  return { label: 'Name on video', ok: okXml(r), detail: okXml(r) ? '"COP ON TOP" burned into the picture' : errText(r) + ' (not critical)' };
}

// The portal's own camera login ("webportal") is a manager, not the admin: live view, camera
// controls, playback, settings (clock, name on video) and restart. It can't change users or
// passwords, so the camera's real admin password never needs to be stored.
const PORTAL_PERMS = ['preview', 'ptzControl', 'playBack', 'parameterConfig', 'restartOrShutdown', 'logOrStateCheck', 'alarmOutOrUpload'];
async function setPortalPerms(c, uid) {
  const label = 'Portal login permissions';
  const perms = await isapi(c, 'GET', '/ISAPI/Security/UserPermission');
  const pb = (perms.body.match(/<UserPermission[\s>][\s\S]*?<\/UserPermission>/g) || []).find(b => Number(xmlVal(b, 'userID')) === uid);
  if (!pb) return { label, ok: false, detail: 'could not read (' + errText(perms) + ')' };
  const nb = pb.replace(/<remotePermission>([\s\S]*?)<\/remotePermission>/, (m, inner) => {
    inner = inner.replace(/<(\w+)>(true|false)<\/\1>/g, (t, k) => `<${k}>${PORTAL_PERMS.includes(k)}</${k}>`);
    return '<remotePermission>' + inner + '</remotePermission>';
  });
  const pr = await isapi(c, 'PUT', '/ISAPI/Security/UserPermission/' + xmlVal(pb, 'id'), '<?xml version="1.0" encoding="UTF-8"?>' + nb);
  return { label, ok: okXml(pr), detail: okXml(pr) ? 'live view, controls, playback, settings, restart' : errText(pr) };
}

async function setupWebUser(c, adminPass, finalPass) {
  const steps = [];
  if (finalPass.length < 8 || finalPass.length > 16) return [{ label: 'Website login', ok: false, detail: "the portal's camera password must be 8 to 16 characters" }];
  const users = await isapi(c, 'GET', '/ISAPI/Security/users');
  if (users.status !== 200) return [{ label: 'Website login', ok: false, detail: 'could not read users: ' + errText(users) }];
  const blocks = users.body.match(/<User[\s>][\s\S]*?<\/User>/g) || [];
  const parsed = blocks.map(b => ({ id: Number(xmlVal(b, 'id')), name: xmlVal(b, 'userName'), inherent: xmlVal(b, 'inherent') }));
  let u = parsed.find(x => x.name === 'webportal');
  // Hikvision passwords are 8 to 16 characters; longer ones get cut off by the camera.
  const temp = 'Tm' + crypto.randomBytes(5).toString('hex') + 'x9Q';

  // Work out how this camera wants user passwords sent, and prove it before changing anything.
  const diag = [];
  const aSess = await sessionLogin(c.host, c.webPort, 'admin', adminPass);
  diag.push('admin web login ' + (aSess.ok ? 'ok' : 'failed (' + aSess.why + ')'));
  let ctx = null, wc0 = c;
  for (const [label, client] of [['digest', c], ['session', aSess.ok ? { host: c.host, webPort: c.webPort, sess: aSess.sess } : null]]) {
    if (!client || ctx) continue;
    const sc = await secCtx(client, 'admin', adminPass);
    if (!sc) { diag.push(label + ': no security info'); continue; }
    const v = await verifySec(client, sc, 'admin');
    if (v.ctx) { ctx = v.ctx; wc0 = client; diag.push(label + ': encryption verified (' + v.ctx.name + ')'); }
    else if (v.plain) { ctx = Object.assign({ encNames: false }, sc.cands.find(k => k.name === 'ha0') || sc.cands[0]); wc0 = client; diag.push(label + ': reads not encrypted, using standard key'); }
    else diag.push(label + ': ' + v.why);
  }
  if (!ctx) {
    if (aSess.ok) plainReq(c.host, c.webPort, 'PUT', '/ISAPI/Security/sessionLogout', null, aSess.sess);
    const out = [{ label: 'Website login', ok: false, detail: 'stopped before changing anything: ' + diag.join('; ') }];
    // The portal's login already exists on this camera: still upgrade what it's allowed to do.
    if (u) out.push(await setPortalPerms(c, u.id));
    return out;
  }
  let iv = newIv(), r;
  if (u) r = await isapi(wc0, 'PUT', '/ISAPI/Security/users/' + u.id + secQ(ctx, iv), userXmlSec(ctx, iv, u.id, 'webportal', adminPass, temp, u.inherent));
  else {
    const used = new Set(parsed.map(x => x.id)); let id = 2; while (used.has(id)) id++;
    r = await isapi(wc0, 'POST', '/ISAPI/Security/users' + secQ(ctx, iv), userXmlSec(ctx, iv, id, 'webportal', adminPass, temp, 'false'));
    if (okXml(r)) { const again = await isapi(c, 'GET', '/ISAPI/Security/users'); const b = (again.body.match(/<User[\s>][\s\S]*?<\/User>/g) || []).find(b => xmlVal(b, 'userName') === 'webportal'); u = b ? { id: Number(xmlVal(b, 'id')), inherent: xmlVal(b, 'inherent') } : { id, inherent: 'false' }; }
  }
  if (aSess.ok) plainReq(c.host, c.webPort, 'PUT', '/ISAPI/Security/sessionLogout', null, aSess.sess);
  if (!okXml(r)) return [{ label: 'Website login', ok: false, detail: (u ? 'update' : 'create') + ' failed: ' + errText(r) }];
  steps.push({ label: 'Website login (webportal)', ok: true, detail: (ctx ? 'encrypted' : 'plain') + ' · ' + diag.join('; '), tempPass: temp });

  steps.push(await setPortalPerms(c, u.id));

  // Activate: log in once as webportal and set the real password, like the camera's login page does.
  if (!ctx) { steps.push({ label: 'Activate login', ok: false, detail: 'skipped to avoid lockout (encryption could not be verified): ' + diag.join('; ') }); return steps; }
  const s = await sessionLogin(c.host, c.webPort, 'webportal', temp);
  if (!s.ok) { steps.push({ label: 'Activate login', ok: false, detail: s.why }); return steps; }
  const wc = { host: c.host, webPort: c.webPort, sess: s.sess };
  let wctx = null;
  if (ctx) { const wsc = await secCtx(wc, 'webportal', temp); const k = wsc && (wsc.cands.find(k => k.name === ctx.name) || wsc.cands[0]); wctx = k ? Object.assign({ encNames: ctx.encNames }, k) : null; }
  iv = newIv();
  const ch = await isapi(wc, 'PUT', '/ISAPI/Security/users/' + u.id + secQ(wctx, iv), userXmlSec(wctx, iv, u.id, 'webportal', temp, finalPass, u.inherent));
  steps.push({ label: 'Activate login', ok: okXml(ch), detail: okXml(ch) ? 'done' : errText(ch) });
  plainReq(c.host, c.webPort, 'PUT', '/ISAPI/Security/sessionLogout', null, s.sess);
  return steps;
}


// Camera login check: shows exactly how the camera answers, without exposing passwords.
function rtspProbe(c, ch) {
  return new Promise(resolve => {
    const url = `rtsp://${c.host}:${c.rtspPort}/Streaming/Channels/${ch}`;
    const sock = net.connect(c.rtspPort, c.host);
    let buf = '', step = 0, cseq = 1; const out = {};
    const send = (auth) => sock.write(`DESCRIBE ${url} RTSP/1.0\r\nCSeq: ${cseq++}\r\nAccept: application/sdp\r\n${auth ? 'Authorization: ' + auth + '\r\n' : ''}User-Agent: cot\r\n\r\n`);
    const done = () => { sock.destroy(); resolve(out); };
    sock.setTimeout(6000, () => { out.error = out.error || 'timeout'; done(); });
    sock.on('error', e => { out.error = e.message; done(); });
    sock.on('connect', () => send(null));
    sock.on('data', d => {
      buf += d.toString('latin1');
      const end = buf.indexOf('\r\n\r\n'); if (end < 0) return;
      const head = buf.slice(0, end); buf = '';
      const status = (head.match(/^RTSP\/1\.0 (\d+[^\r]*)/) || [])[1] || head.split('\r\n')[0];
      const auths = head.split('\r\n').filter(l => /^www-authenticate:/i.test(l)).map(l => l.replace(/^[^:]+:\s*/, ''));
      const server = (head.match(/\r\nServer:\s*([^\r]*)/i) || [])[1];
      if (step === 0) {
        out.noLogin = status; out.offers = auths.map(a => a.replace(/nonce="[^"]*"/, 'nonce="…"')); if (server) out.server = server;
        const dig = pickDigest(auths);
        if (!/^401/.test(status) || !dig) return done();
        step = 1; send(digestHeader(dig, 'DESCRIBE', url, c.camUser || '', c.camPass || ''));
      } else { out.withLogin = status; done(); }
    });
  });
}
async function camDiag(c) {
  const out = { camera: c.name, user: c.camUser, passwordLength: (c.camPass || '').length };
  const raw = await plainReq(c.host, c.webPort, 'GET', '/ISAPI/System/deviceInfo');
  out.web = { noLogin: raw.status };
  const r1 = await isapi(c, 'GET', '/ISAPI/System/deviceInfo');
  out.web.offers = (r1.auth || []).map(a => a.replace(/nonce="[^"]*"/, 'nonce="…"'));
  out.web.digest = r1.status + (r1.status !== 200 ? ' ' + (xmlVal(r1.body, 'subStatusCode') || xmlVal(r1.body, 'statusString') || '').trim() : '');
  out.web.sent = r1.sent;
  if (r1.status === 401) {
    const s = await sessionLogin(c.host, c.webPort, c.camUser, c.camPass || '');
    out.web.pageLogin = s.ok ? 'ok' : s.why;
    if (s.ok) plainReq(c.host, c.webPort, 'PUT', '/ISAPI/Security/sessionLogout', null, s.sess);
  }
  out.video = await rtspProbe(c, c.channel || 102);
  const g = await g2r('GET', '/api/streams?src=' + encodeURIComponent(c.id));
  out.relay = String(g.body || g.status).replace(/rtsp:\/\/[^@\s"]*@/g, 'rtsp://***@').slice(0, 600);
  return out;
}

async function setupCamera(b) {
  const host = clean(b.host, 100), webPort = port(b.webPort), rtspPort = port(b.rtspPort);
  const steps = [];
  if (!host || !webPort || !rtspPort) return { steps: [{ label: 'Check details', ok: false, detail: 'missing IP or ports' }] };
  let portalPass = String(b.portalPass || '');
  let hd = null;
  let admin = null;
  if (b.configure) {
    const con = await adminConnect(host, webPort, String(b.adminPass || ''));
    if (!con.ok) return { steps: [{ label: 'Connect as admin', ok: false, detail: con.why }] };
    admin = con.c;
    const s1 = await configStream(admin, 102, { kbps: 512, fps: 15, gop: 30 });
    steps.push({ label: 'Standard stream', ok: s1.ok, detail: s1.detail });
    const s2 = await configStream(admin, 103, { kbps: 2048, fps: 10, gop: 20, width: 1920, height: 1080 });
    steps.push({ label: 'HD stream', ok: s2.ok, detail: s2.detail });
    if (s2.ok) hd = 103;
    steps.push(await setupClock(admin));
    steps.push(await setupOsd(admin));
    steps.push(await setupMotion(admin));
    const ws = await setupWebUser(admin, admin.camPass, portalPass);
    steps.push(...ws);
    // If the login setup didn't finish, keep the camera's old working password instead of saving the new one.
    const ex0 = db.cameras.find(x => x.host === host && x.webPort === webPort);
    const created = ws.find(x => x.tempPass);
    const activated = ws.some(x => x.label === 'Activate login' && x.ok);
    if (created && !activated) portalPass = created.tempPass; // the camera now has the temporary password; keep them in step
    else if (!created && ws.some(x => !x.ok && /Website login/.test(x.label)) && ex0 && ex0.camPass) portalPass = ex0.camPass;
    ws.forEach(x => delete x.tempPass);
  } else hd = port(b.hdChannel) || null;
  const test = await isapi({ host, webPort, camUser: 'webportal', camPass: portalPass }, 'GET', '/ISAPI/System/deviceInfo');
  steps.push({ label: 'Portal can log in to camera', ok: test.status === 200, detail: test.status === 200 ? 'yes' : test.status === 401 ? 'webportal password rejected' : errText(test) });
  const vid = await tcpCheck(host, rtspPort);
  steps.push({ label: 'Video port reachable', ok: vid, detail: vid ? String(rtspPort) : 'port ' + rtspPort + ' closed. Check the Milesight port forward.' });
  let cam = db.cameras.find(x => x.host === host && x.webPort === webPort);
  const isNew = !cam;
  if (!cam) { cam = { id: newId('c_') }; db.cameras.push(cam); }
  Object.assign(cam, { name: clean(b.name) || cam.name || 'Camera', site: clean(b.site) || cam.site || 'Site', host, webPort, rtspPort,
    channel: 102, hdChannel: hd || cam.hdChannel || null, ptz: !!b.ptz, camUser: 'webportal', camPass: portalPass });
  saveDb(); await pushStream(cam);
  steps.push({ label: isNew ? 'Added to portal' : 'Updated in portal', ok: true, detail: cam.name });
  return { steps, id: cam.id };
}

// ---------------------------------------------------------------- playback from the camera's SD card
// Hikvision cameras treat search times as their own local clock, written with a Z.
const PB_RE = /^\d{8}T\d{6}Z$/;
const compactToIso = t => `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}T${t.slice(9, 11)}:${t.slice(11, 13)}:${t.slice(13, 15)}Z`;
const isoToCompact = t => t.replace(/[-:]/g, '').replace(/\.\d+/, '');
async function recSearch(c, date) {
  const spans = [];
  for (let pos = 0, page = 0; page < 6; page++) {
    const xml = `<?xml version="1.0" encoding="UTF-8"?><CMSearchDescription><searchID>${crypto.randomUUID().toUpperCase()}</searchID><trackList><trackID>101</trackID></trackList><timeSpanList><timeSpan><startTime>${date}T00:00:00Z</startTime><endTime>${date}T23:59:59Z</endTime></timeSpan></timeSpanList><maxResults>100</maxResults><searchResultPostion>${pos}</searchResultPostion><metadataList><metadataDescriptor>//recordType.meta.std-cgi.com</metadataDescriptor></metadataList></CMSearchDescription>`;
    const r = await isapi(c, 'POST', '/ISAPI/ContentMgmt/search', xml);
    if (r.status !== 200) return { error: r.status === 401 || r.status === 403 ? "The camera didn't allow playback for the portal's login." : r.status === 0 ? "Can't reach the camera." : 'The camera could not search its recordings (' + errText(r) + ').' };
    const items = r.body.match(/<searchMatchItem>[\s\S]*?<\/searchMatchItem>/g) || [];
    for (const it of items) { const a = xmlVal(it, 'startTime'), b = xmlVal(it, 'endTime'); if (a && b) spans.push([a.slice(11, 19), b.slice(11, 19), a.slice(0, 10), b.slice(0, 10)]); }
    pos += items.length;
    if (!items.length || xmlVal(r.body, 'responseStatusStrg') !== 'MORE') break;
  }
  return { spans: spans.map(([a, b, da, db]) => ({ from: da < date ? '00:00:00' : a, to: db > date ? '23:59:59' : b })) };
}
function pbUrl(c, start, end) {
  const auth = c.camUser ? encodeURIComponent(c.camUser) + ':' + encodeURIComponent(c.camPass || '') + '@' : '';
  return `rtsp://${auth}${c.host}:${c.rtspPort}/Streaming/tracks/101/?starttime=${start}${end ? '&endtime=' + end : ''}`;
}
const pbName = (c, u, kind) => `${c.id}_${kind}_${crypto.createHash('sha1').update(u.id).digest('hex').slice(0, 8)}`;

// ---------------------------------------------------------------- AI search ("guy in a red shirt around 11pm")
// Grabs still frames from the camera's recordings over a time window, then asks Claude which
// frames match. Costs a few cents per search. Needs ANTHROPIC_API_KEY (set-ai.sh).
const AI = { key: process.env.ANTHROPIC_API_KEY || '', model: process.env.COT_AI_MODEL || 'claude-haiku-5-5' };
const aiJobs = new Map();
function grabFrame(url) {
  return new Promise(resolve => {
    const ff = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-rtsp_transport', 'tcp', '-i', url, '-frames:v', '1', '-vf', 'scale=512:-2', '-q:v', '7', '-f', 'image2', '-vcodec', 'mjpeg', 'pipe:1']);
    const chunks = []; let done = false;
    const fin = v => { if (done) return; done = true; clearTimeout(tm); try { ff.kill('SIGKILL'); } catch {} resolve(v); };
    const tm = setTimeout(() => fin(null), 20000);
    ff.stdout.on('data', d => chunks.push(d));
    ff.on('error', () => fin(null));
    ff.on('close', () => fin(chunks.length ? Buffer.concat(chunks) : null));
  });
}
function claude(content) {
  return new Promise(resolve => {
    const body = JSON.stringify({ model: AI.model, max_tokens: 1500, messages: [{ role: 'user', content }] });
    const r = https.request({ host: 'api.anthropic.com', path: '/v1/messages', method: 'POST', family: 4, timeout: 90000,
      headers: { 'content-type': 'application/json', 'x-api-key': AI.key, 'anthropic-version': '2023-06-01', 'content-length': Buffer.byteLength(body) } }, res => {
      let d = ''; res.on('data', x => d += x);
      res.on('end', () => { try { const j = JSON.parse(d); if (res.statusCode !== 200) return resolve({ error: (j.error && j.error.message) || 'AI error ' + res.statusCode }); resolve({ text: (j.content || []).map(x => x.text || '').join('') }); } catch { resolve({ error: 'AI gave a bad reply' }); } });
    });
    r.on('timeout', () => r.destroy(new Error('timeout')));
    r.on('error', e => resolve({ error: e.message }));
    r.end(body);
  });
}
async function runAiJob(job, c) {
  try {
    job.phase = 'Checking recordings';
    const day = await recSearch(c, job.date);
    if (day.error) throw new Error(day.error);
    const sec = t => { const [h, m, x] = t.split(':').map(Number); return h * 3600 + m * 60 + (x || 0); };
    const a = sec(job.from), b = sec(job.to);
    const spans = day.spans.map(s => [Math.max(a, sec(s.from)), Math.min(b, sec(s.to))]).filter(([x, y]) => y > x);
    const total = spans.reduce((n, [x, y]) => n + (y - x), 0);
    if (!total) throw new Error('Nothing was recorded in that time window.');
    const step = Math.max(15, Math.ceil(total / 160));
    const times = [];
    for (const [x, y] of spans) for (let t = x; t < y; t += step) times.push(t);
    const hhmmss = t => [Math.floor(t / 3600), Math.floor(t / 60) % 60, t % 60].map(n => String(n).padStart(2, '0')).join(':');
    job.total = times.length; job.step = step; job.phase = 'Grabbing frames';
    const frames = [];
    let i = 0;
    const worker = async () => { while (i < times.length && !job.cancel) { const t = times[i++]; const img = await grabFrame(pbUrl(c, job.date.replace(/-/g, '') + 'T' + hhmmss(t).replace(/:/g, '') + 'Z')); job.done++; if (img && img.length > 2000) frames.push({ t: hhmmss(t), img }); } };
    await Promise.all([worker(), worker()]);
    if (job.cancel) throw new Error('Cancelled.');
    if (!frames.length) throw new Error("Couldn't get any pictures from the recordings.");
    frames.sort((x, y) => x.t < y.t ? -1 : 1);
    job.phase = 'AI is looking'; job.aiDone = 0; job.aiTotal = Math.ceil(frames.length / 12);
    const hits = [];
    for (let k = 0; k < frames.length; k += 12) {
      const batch = frames.slice(k, k + 12);
      const content = [{ type: 'text', text: `These are ${batch.length} still frames from a security camera. The person searching wants: "${job.query}". For each image, give a match score from 0 (no match) to 10 (clear match) and a few words on what you see that matches. Night footage may be black and white; judge colors only if visible. Reply with JSON only, like [{"i":1,"score":7,"why":"man in red shirt by gate"}].` }];
      batch.forEach((f, n) => { content.push({ type: 'text', text: 'Image ' + (n + 1) + ' (' + f.t + ')' }); content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: f.img.toString('base64') } }); });
      const r = await claude(content);
      if (r.error) throw new Error('AI: ' + r.error);
      let arr = []; try { arr = JSON.parse((r.text.match(/\[[\s\S]*\]/) || ['[]'])[0]); } catch {}
      for (const o of arr) { const f = batch[(Number(o.i) || 0) - 1]; if (f && Number(o.score) >= 4) hits.push({ t: f.t, score: Number(o.score), why: String(o.why || '').slice(0, 120), img: 'data:image/jpeg;base64,' + f.img.toString('base64') }); }
      job.aiDone++;
    }
    hits.sort((x, y) => y.score - x.score || (x.t < y.t ? -1 : 1));
    job.results = hits.slice(0, 24); job.frames = frames.length; job.status = 'done'; job.phase = 'Done';
  } catch (e) { job.status = 'error'; job.error = e.message; }
  setTimeout(() => aiJobs.delete(job.id), 30 * 60 * 1000);
}


// ---------------------------------------------------------------- motion alerts by email
// The camera's own motion detector (built into the camera, not Hikvision's cloud) reports
// events to us over a small always-open connection. We grab a snapshot, optionally ask the AI
// whether there's really a person or vehicle in it, and email the people listed for that camera.
const ALERT_DEFAULT = { on: false, emails: '', from: '18:00', to: '06:00', ai: true, cooldown: 5 };
const alertCfg = c => Object.assign({}, ALERT_DEFAULT, c.alerts || {});
const azMinutes = () => { const d = new Date(Date.now() - 7 * 3600e3); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
const hm = t => { const [h, m] = String(t).split(':').map(Number); return (h || 0) * 60 + (m || 0); };
function inHours(a) { const n = azMinutes(), f = hm(a.from), t = hm(a.to); return f === t ? true : f < t ? n >= f && n < t : n >= f || n < t; }
const alertConns = new Map(); // camera id -> { req, stop }
const lastAlert = new Map();

async function snapshot(c) {
  const r = await isapiBin(c, '/ISAPI/Streaming/channels/' + (c.hdChannel || 101) + '/picture');
  return r && r.length > 2000 ? r : null;
}
// Same as isapi() but returns the raw bytes (for pictures).
function isapiBin(c, pth) {
  return new Promise(resolve => {
    const go = (auth) => {
      const r = http.request({ host: c.host, port: c.webPort, path: pth, method: 'GET', timeout: 15000, headers: auth ? { Authorization: auth } : {} }, res => {
        const list = authHeaders(res);
        if (res.statusCode === 401 && !auth && list.length) { res.resume(); const dig = pickDigest(list); return dig ? go(digestHeader(dig, 'GET', pth, c.camUser || '', c.camPass || '')) : resolve(null); }
        const ch = []; res.on('data', d => ch.push(d)); res.on('end', () => resolve(res.statusCode === 200 ? Buffer.concat(ch) : null));
      });
      r.on('timeout', () => r.destroy(new Error('timeout')));
      r.on('error', () => resolve(null));
      r.end();
    };
    go(null);
  });
}
async function aiConfirm(img) {
  if (!AI.key) return { yes: true, why: '' };
  const r = await claude([{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: img.toString('base64') } },
    { type: 'text', text: 'Security camera snapshot from a construction site or lot. Is there a person or a vehicle clearly in this picture? Reply with JSON only: {"yes":true,"what":"one short phrase, like: man in dark hoodie by the gate"}. Ignore shadows, lights, rain, bugs and moving plants.' }]);
  if (r.error) return { yes: true, why: '(AI check failed: ' + r.error + ')' };
  try { const j = JSON.parse((r.text.match(/\{[\s\S]*\}/) || ['{}'])[0]); return { yes: !!j.yes, why: String(j.what || '').slice(0, 120) }; } catch { return { yes: true, why: '' }; }
}
function logAlert(c, entry) {
  c.alertLog = [Object.assign({ at: new Date().toISOString() }, entry)].concat(c.alertLog || []).slice(0, 30);
  saveDb();
}
async function fireAlert(c, kind, test) {
  const a = alertCfg(c);
  const to = a.emails.split(/[\s,;]+/).filter(e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)).slice(0, 10);
  if (!to.length) return { ok: false, why: 'no email addresses set for this camera' };
  if (!test) {
    const last = lastAlert.get(c.id) || 0;
    if (Date.now() - last < a.cooldown * 60000) return { ok: false, why: 'cooldown' };
    lastAlert.set(c.id, Date.now());
  }
  const img = await snapshot(c);
  let why = '';
  if (a.ai && img && !test) {
    const v = await aiConfirm(img);
    if (!v.yes) { lastAlert.set(c.id, 0); logAlert(c, { kind, sent: false, note: 'AI saw no person or vehicle' }); return { ok: false, why: 'AI saw no person or vehicle' }; }
    why = v.why;
  }
  const when = new Date(Date.now() - 7 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');
  const title = test ? 'Test alert' : (why ? 'Activity: ' + why : 'Motion detected');
  const html = mailHtml(title, `${esc(c.name)} at <b>${esc(c.site)}</b>${img ? '. Snapshot attached.' : '.'}`,
    [['Camera', c.name], ['Site', c.site], ['Time (Arizona)', when], ['What', test ? 'Test from the Manage page' : (why || kind)]],
    'Open the portal to watch live or play back: <a href="https://copontop.net/portal/">copontop.net/portal</a>');
  const msg = { to, subject: (test ? 'TEST · ' : '🚨 ') + c.site + ' · ' + c.name + ' · ' + when.slice(11), html };
  if (img) msg.attachments = [{ filename: 'snapshot.jpg', content: img.toString('base64') }];
  const r = await sendMail(msg);
  if (!test) logAlert(c, { kind, sent: r.ok, note: r.ok ? (why || 'motion') : r.why });
  return r.ok ? { ok: true, to: to.join(', '), img: !!img } : { ok: false, why: r.why };
}
// Keep one event connection open per camera that has alerts on, only during its alert hours.
function listen(c) {
  if (alertConns.has(c.id)) return;
  const st = { stop: false, req: null };
  alertConns.set(c.id, st);
  const pth = '/ISAPI/Event/notification/alertStream';
  const open = (auth) => {
    if (st.stop) return;
    const r = http.request({ host: c.host, port: c.webPort, path: pth, method: 'GET', headers: auth ? { Authorization: auth } : {} }, res => {
      const list = authHeaders(res);
      if (res.statusCode === 401 && !auth && list.length) { res.resume(); const dig = pickDigest(list); return dig ? open(digestHeader(dig, 'GET', pth, c.camUser || '', c.camPass || '')) : retry(); }
      if (res.statusCode !== 200) { st.status = 'camera said ' + res.statusCode; res.resume(); return retry(); }
      st.status = 'listening'; st.since = Date.now();
      let buf = '';
      res.setEncoding('latin1');
      res.on('data', d => {
        buf += d; if (buf.length > 200000) buf = buf.slice(-50000);
        let m;
        while ((m = buf.match(/<EventNotificationAlert[\s\S]*?<\/EventNotificationAlert>/))) {
          buf = buf.slice(m.index + m[0].length);
          const type = xmlVal(m[0], 'eventType'), state = xmlVal(m[0], 'eventState');
          if (state === 'active' && /VMD|fielddetection|linedetection|regionEntrance|intrusion/i.test(type)) {
            const cam = db.cameras.find(x => x.id === c.id);
            if (cam && alertCfg(cam).on && inHours(alertCfg(cam))) fireAlert(cam, type).catch(() => {});
          }
        }
      });
      res.on('end', retry); res.on('error', retry);
    });
    r.on('error', e => { st.status = e.message; retry(); });
    r.setTimeout(120000, () => r.destroy(new Error('no heartbeat')));
    st.req = r; r.end();
  };
  let waiting = false;
  const retry = () => { if (st.stop || waiting) return; waiting = true; setTimeout(() => { waiting = false; open(null); }, 30000); };
  open(null);
}
function unlisten(id) { const st = alertConns.get(id); if (!st) return; st.stop = true; try { st.req && st.req.destroy(); } catch {} alertConns.delete(id); }
function syncAlerts() {
  for (const c of db.cameras) {
    const a = alertCfg(c);
    // Start a few minutes early so it's connected when the hours begin.
    const want = a.on && (inHours(a) || inHours({ from: String(Math.floor((hm(a.from) + 1435) % 1440 / 60)).padStart(2, '0') + ':' + String((hm(a.from) + 1435) % 60).padStart(2, '0'), to: a.to }));
    if (want) listen(c); else unlisten(c.id);
  }
  for (const id of alertConns.keys()) if (!db.cameras.find(c => c.id === id)) unlisten(id);
}
// Turn on the camera's motion detector and make it report to "the surveillance center" (us).
async function setupMotion(c) {
  const base = '/ISAPI/System/Video/inputs/channels/1/motionDetection';
  const g = await isapi(c, 'GET', base);
  if (g.status !== 200) return { label: 'Motion detection', ok: false, detail: errText(g) + ' (not critical)' };
  const on = okXml(await isapi(c, 'PUT', base, setTag(g.body, 'enabled', 'true')));
  const t = await isapi(c, 'GET', '/ISAPI/Event/triggers/VMD-1');
  let linked = false;
  if (t.status === 200) {
    if (/<notificationMethod>center<\/notificationMethod>/.test(t.body)) linked = true;
    else {
      const add = '<EventTriggerNotification><id>center</id><notificationMethod>center</notificationMethod><notificationRecurrence>beginning</notificationRecurrence></EventTriggerNotification>';
      const body = /<EventTriggerNotificationList\s*\/>/.test(t.body) ? t.body.replace(/<EventTriggerNotificationList\s*\/>/, '<EventTriggerNotificationList>' + add + '</EventTriggerNotificationList>')
        : t.body.replace('</EventTriggerNotificationList>', add + '</EventTriggerNotificationList>');
      linked = okXml(await isapi(c, 'PUT', '/ISAPI/Event/triggers/VMD-1', body));
    }
  }
  return { label: 'Motion detection', ok: on && linked, detail: on ? (linked ? 'on, reports to the portal' : 'on, but could not link it to the portal') : 'could not turn on' };
}
setInterval(syncAlerts, 60000);
setTimeout(syncAlerts, 5000);

// ---------------------------------------------------------------- API
async function api(req, res, u, url) {
  const p = url.pathname;
  const m = req.method;
  if (m !== 'GET' && req.headers['x-cot'] !== '1') return send(res, 403, { error: 'Bad request' });

  if (p === '/api/state' && m === 'GET') return send(res, 200, { needsSetup: db.users.length === 0 });

  if (p === '/api/setup' && m === 'POST') {
    if (db.users.length) return send(res, 400, { error: 'The portal is already set up.' });
    const b = await readJson(req);
    if (!db.setupCode || clean(b.code, 20).toUpperCase() !== db.setupCode) return send(res, 400, { error: 'That setup code is wrong. Check it in the server console.' });
    const username = clean(b.username, 40).toLowerCase();
    if (!/^[a-z0-9._-]{3,40}$/.test(username)) return send(res, 400, { error: 'Usernames use 3 to 40 letters, numbers, dots, dashes or underscores.' });
    if (String(b.password || '').length < 10) return send(res, 400, { error: 'Use a password of at least 10 characters.' });
    const user = Object.assign({ id: newId('u_'), name: clean(b.name) || username, username, role: 'admin', cameras: [] }, hashPw(b.password));
    db.users.push(user); db.setupCode = null; saveDb();
    try { fs.unlinkSync(SETUP_FILE); } catch {}
    return send(res, 200, { ok: true });
  }

  if (p === '/api/login' && m === 'POST') {
    const ip = clientIp(req);
    const f = fails.get(ip);
    if (f && f.n >= 8 && f.until > Date.now()) return send(res, 429, { error: 'Too many tries. Wait 15 minutes and try again.' });
    const b = await readJson(req);
    const user = db.users.find(x => x.username === clean(b.username, 40).toLowerCase());
    if (!user || !checkPw(user, String(b.password || ''))) {
      const n = (f && f.until > Date.now() ? f.n : 0) + 1;
      fails.set(ip, { n, until: Date.now() + 15 * 60 * 1000 });
      return send(res, 401, { error: "That username and password don't match." });
    }
    fails.delete(ip);
    const tok = crypto.randomBytes(32).toString('hex');
    sessions.set(tok, { uid: user.id, exp: Date.now() + SESSION_MS });
    return send(res, 200, { ok: true, role: user.role }, { 'Set-Cookie': `cot_s=${tok}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_MS / 1000}` });
  }

  if (p === '/api/lead' && m === 'POST') return handleLead(req, res);

  if (p === '/api/logout' && m === 'POST') {
    const tok = getCookie(req, 'cot_s'); if (tok) sessions.delete(tok);
    return send(res, 200, { ok: true }, { 'Set-Cookie': 'cot_s=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0' });
  }

  if (!u) return send(res, 401, { error: 'Please log in.' });

  if (p === '/api/me' && m === 'GET') return send(res, 200, publicUser(u));
  if (p === '/api/cameras' && m === 'GET') return send(res, 200, camsFor(u).map(c => Object.assign(publicCam(c), { ai: u.role === 'admin' && aiReady() })));

  if (p === '/api/password' && m === 'POST') {
    const b = await readJson(req);
    if (!checkPw(u, String(b.current || ''))) return send(res, 400, { error: 'Your current password is wrong.' });
    if (String(b.next || '').length < 10) return send(res, 400, { error: 'Use a new password of at least 10 characters.' });
    Object.assign(u, hashPw(b.next)); saveDb();
    return send(res, 200, { ok: true });
  }

  if (p === '/api/ptz' && m === 'POST') {
    const b = await readJson(req);
    const c = camsFor(u).find(x => x.id === b.cam);
    if (!c) return send(res, 404, { error: 'Camera not found.' });
    if (!c.ptz) return send(res, 400, { error: 'This camera has no PTZ.' });
    const lim = v => Math.max(-100, Math.min(100, Math.round(Number(v) || 0)));
    let r;
    if (b.action === 'move') { r = await ptzMove(c, lim(b.pan), lim(b.tilt), lim(b.zoom)); armWatchdog(c); }
    else if (b.action === 'stop') { clearTimeout(ptzTimers.get(c.id)); r = await ptzMove(c, 0, 0, 0); }
    else if (b.action === 'home') {
      r = await isapi(c, 'PUT', '/ISAPI/PTZCtrl/channels/1/homeposition/goto');
      if (r.status !== 200) r = await isapi(c, 'PUT', '/ISAPI/PTZCtrl/channels/1/presets/1/goto');
      if (r.status !== 200 && r.status !== 401 && r.status !== 0) return send(res, 400, { error: u.role === 'admin' ? 'No Home position saved yet. Point the camera, then click "Save this view as Home".' : 'No Home position is set on this camera yet.' });
    }
    else if (b.action === 'sethome') {
      if (u.role !== 'admin') return send(res, 403, { error: 'Admins only.' });
      r = await isapi(c, 'PUT', '/ISAPI/PTZCtrl/channels/1/homeposition');
      if (r.status !== 200) return send(res, 400, { error: r.status === 401 || r.status === 403 ? "The camera's webportal user isn't allowed to save Home. Set it in the camera's own PTZ settings instead." : 'The camera refused to save Home (code ' + r.status + ').' });
    }
    else return send(res, 400, { error: 'Unknown action.' });
    if (r.status === 200) return send(res, 200, { ok: true });
    return send(res, 502, { error: r.status === 401 ? 'The camera rejected the portal login.' : r.status === 0 ? "Can't reach the camera." : 'The camera refused that command.' });
  }

  if (p === '/api/ai/search' && m === 'POST') {
    if (u.role !== 'admin') return send(res, 403, { error: 'Admins only for now.' });
    if (!AI.key) return send(res, 400, { error: 'AI search is not connected yet. Run the set-ai command on the server.' });
    const b = await readJson(req);
    const c = camsFor(u).find(x => x.id === b.cam);
    const tm = /^\d{2}:\d{2}(:\d{2})?$/;
    if (!c || !/^\d{4}-\d{2}-\d{2}$/.test(String(b.date)) || !tm.test(String(b.from)) || !tm.test(String(b.to))) return send(res, 400, { error: 'Pick a camera, day and time window.' });
    const query = clean(b.query, 200);
    if (query.length < 3) return send(res, 400, { error: 'Describe what to look for.' });
    for (const j of aiJobs.values()) if (j.user === u.id && j.status === 'running') j.cancel = true;
    const job = { id: newId('ai_'), user: u.id, cam: c.id, date: b.date, from: b.from.length === 5 ? b.from + ':00' : b.from, to: b.to.length === 5 ? b.to + ':00' : b.to, query, status: 'running', phase: 'Starting', done: 0, total: 0 };
    aiJobs.set(job.id, job); runAiJob(job, c);
    return send(res, 200, { id: job.id });
  }
  if (p === '/api/ai/job' && m === 'GET') {
    const j = aiJobs.get(url.searchParams.get('id'));
    if (!j || j.user !== u.id) return send(res, 404, { error: 'Search not found.' });
    if (url.searchParams.get('cancel')) j.cancel = true;
    const { user, cancel, ...out } = j;
    return send(res, 200, out);
  }
  if (p === '/api/playback/search' && m === 'POST') {
    const b = await readJson(req);
    const c = camsFor(u).find(x => x.id === b.cam);
    if (!c) return send(res, 404, { error: 'Camera not found.' });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.date))) return send(res, 400, { error: 'Pick a date.' });
    const r = await recSearch(c, b.date);
    return r.error ? send(res, 502, r) : send(res, 200, r);
  }
  // Download a recorded clip as MP4. The camera plays it back in real time, so a 5 minute clip takes about 5 minutes.
  if (p === '/api/playback/clip' && m === 'GET') {
    const c = camsFor(u).find(x => x.id === url.searchParams.get('cam'));
    const start = url.searchParams.get('start') || '';
    const mins = Math.max(1, Math.min(10, Number(url.searchParams.get('min')) || 2));
    if (!c || !PB_RE.test(start)) return send(res, 400, { error: 'Bad clip request.' });
    const endD = new Date(new Date(compactToIso(start)).getTime() + mins * 60000);
    const end = isoToCompact(endD.toISOString());
    const name = pbName(c, u, 'clip');
    await g2r('PUT', '/api/streams?name=' + encodeURIComponent(name) + '&src=' + encodeURIComponent(pbUrl(c, start, end)));
    const file = `${c.name}-${start}`.replace(/[^\w.-]+/g, '_') + '.mp4';
    const up = http.request({ host: G2R.host, port: G2R.port, path: `/api/stream.mp4?src=${encodeURIComponent(name)}&duration=${mins * 60}`, method: 'GET' }, r2 => {
      res.writeHead(r2.statusCode === 200 ? 200 : 502, { 'Content-Type': 'video/mp4', 'Content-Disposition': `attachment; filename="${file}"`, 'Cache-Control': 'no-store' });
      r2.pipe(res);
      r2.on('end', () => g2r('DELETE', '/api/streams?src=' + encodeURIComponent(name)));
    });
    up.on('error', () => { if (!res.headersSent) send(res, 502, { error: 'Clip failed.' }); else res.end(); });
    req.on('close', () => { up.destroy(); g2r('DELETE', '/api/streams?src=' + encodeURIComponent(name)); });
    up.end();
    return;
  }

  // ------------- admin only
  if (!p.startsWith('/api/admin/')) return send(res, 404, { error: 'Not found' });
  if (u.role !== 'admin') return send(res, 403, { error: 'Admins only.' });

  if (p === '/api/admin/data' && m === 'GET') {
    return send(res, 200, { cameras: db.cameras.map(adminCam), users: db.users.map(publicUser), me: u.id, leads: (db.leads || []).slice(0, 200), mailReady: !!MAIL.key });
  }

  if (p === '/api/admin/test-email' && m === 'POST') {
    if (!MAIL.key) return send(res, 400, { error: 'Email is not connected yet. Run the set-email command on the server.' });
    const r = await sendMail({ to: MAIL.to, subject: 'Cop On Top test email', html: mailHtml('It works!', 'This test came from the Manage page. Quote emails are set up.', [['Sent to', MAIL.to.join(', ')], ['From', MAIL.from]], 'You can delete this email.') });
    return r.ok ? send(res, 200, { ok: true, to: MAIL.to.join(', ') }) : send(res, 502, { error: 'Send failed: ' + r.why });
  }

  if (p === '/api/admin/leads' && m === 'DELETE') {
    const id = new URL(req.url, 'http://x').searchParams.get('id');
    db.leads = (db.leads || []).filter(l => l.id !== id); saveDb();
    return send(res, 200, { ok: true });
  }

  if (p === '/api/admin/cameras' && m === 'POST') {
    const b = await readJson(req);
    const existing = b.id ? db.cameras.find(c => c.id === b.id) : null;
    if (b.id && !existing) return send(res, 404, { error: 'Camera not found.' });
    const host = clean(b.host, 100);
    if (!/^[a-zA-Z0-9.-]+$/.test(host)) return send(res, 400, { error: 'Enter the IP address only, like 75.122.251.0 (no http:// or port).' });
    const webPort = port(b.webPort), rtspPort = port(b.rtspPort);
    if (!webPort || !rtspPort) return send(res, 400, { error: 'Enter both port numbers.' });
    const cam = existing || { id: newId('c_') };
    Object.assign(cam, {
      name: clean(b.name) || 'Camera', site: clean(b.site) || 'Site', host, webPort, rtspPort,
      channel: port(b.channel) || 102, hdChannel: port(b.hdChannel), ptz: !!b.ptz, camUser: clean(b.camUser, 40),
    });
    if (b.camPass) cam.camPass = String(b.camPass).slice(0, 100);
    if (b.alerts && typeof b.alerts === 'object') {
      const t = v => /^\d{2}:\d{2}$/.test(String(v)) ? String(v) : null;
      cam.alerts = { on: !!b.alerts.on, emails: clean(b.alerts.emails, 400), from: t(b.alerts.from) || '18:00', to: t(b.alerts.to) || '06:00', ai: b.alerts.ai !== false, cooldown: Math.max(1, Math.min(120, Number(b.alerts.cooldown) || 5)) };
    }
    if (b.ticker && typeof b.ticker === 'object') cam.ticker = { on: !!b.ticker.on, text: clean(b.ticker.text, 120), style: b.ticker.style === 'big' ? 'big' : 'label' };
    if (!existing) db.cameras.push(cam);
    saveDb();
    await pushStream(cam);
    unlisten(cam.id); syncAlerts();
    return send(res, 200, { ok: true, id: cam.id });
  }
  if (p === '/api/admin/cameras' && m === 'DELETE') {
    const id = url.searchParams.get('id');
    db.cameras = db.cameras.filter(c => c.id !== id);
    db.users.forEach(x => { x.cameras = (x.cameras || []).filter(cid => cid !== id); });
    saveDb(); await g2r('DELETE', '/api/streams?src=' + encodeURIComponent(id)); await g2r('DELETE', '/api/streams?src=' + encodeURIComponent(id + '_hd'));
    return send(res, 200, { ok: true });
  }
  if (p === '/api/admin/test-alert' && m === 'POST') {
    const b = await readJson(req);
    const c = db.cameras.find(x => x.id === b.id);
    if (!c) return send(res, 404, { error: 'Camera not found.' });
    if (!MAIL.key) return send(res, 400, { error: 'Email is not connected on this portal yet.' });
    return send(res, 200, await fireAlert(c, 'test', true));
  }
  // Re-apply Cop On Top camera settings using the portal's own login (no Hikvision password needed).
  if (p === '/api/admin/apply' && m === 'POST') {
    const b = await readJson(req);
    const c = db.cameras.find(x => x.id === b.id);
    if (!c) return send(res, 404, { error: 'Camera not found.' });
    return send(res, 200, { steps: [await setupClock(c), await setupOsd(c), await setupMotion(c)] });
  }
  if (p === '/api/admin/diag' && m === 'POST') {
    const b = await readJson(req);
    const c = db.cameras.find(x => x.id === b.id);
    if (!c) return send(res, 404, { error: 'Camera not found.' });
    return send(res, 200, await camDiag(c));
  }
  if (p === '/api/admin/test' && m === 'POST') {
    const b = await readJson(req);
    const c = db.cameras.find(x => x.id === b.id);
    if (!c) return send(res, 404, { error: 'Camera not found.' });
    const [web, video] = await Promise.all([tcpCheck(c.host, c.webPort), tcpCheck(c.host, c.rtspPort)]);
    let login = 'skipped';
    if (web) {
      const r = await isapi(c, 'GET', '/ISAPI/System/deviceInfo');
      login = r.status === 200 ? 'ok' : r.status === 401 ? 'rejected' : 'error ' + r.status;
    }
    return send(res, 200, { web, video, login });
  }

  if (p === '/api/admin/scan' && m === 'POST') {
    const b = await readJson(req);
    const host = clean(b.host, 100);
    if (!/^[a-zA-Z0-9.-]+$/.test(host)) return send(res, 400, { error: 'Enter the tower IP only, like 75.122.251.0.' });
    if (!b.adminPass) return send(res, 400, { error: "Enter the cameras' admin password." });
    const extra = String(b.extraPorts || '').split(/[\s,]+/).map(port).filter(Boolean).slice(0, 20);
    return send(res, 200, await scanTower(host, String(b.adminPass), extra));
  }
  if (p === '/api/admin/setup-camera' && m === 'POST') {
    const b = await readJson(req);
    if (String(b.portalPass || '').length < 8) return send(res, 400, { error: 'The website camera password needs at least 8 characters.' });
    return send(res, 200, await setupCamera(b));
  }

  if (p === '/api/admin/users' && m === 'POST') {
    const b = await readJson(req);
    const existing = b.id ? db.users.find(x => x.id === b.id) : null;
    if (b.id && !existing) return send(res, 404, { error: 'User not found.' });
    const username = clean(b.username, 40).toLowerCase();
    if (!/^[a-z0-9._-]{3,40}$/.test(username)) return send(res, 400, { error: 'Usernames use 3 to 40 letters, numbers, dots, dashes or underscores.' });
    if (db.users.find(x => x.username === username && x !== existing)) return send(res, 400, { error: 'That username is taken.' });
    if (!existing && String(b.password || '').length < 10) return send(res, 400, { error: 'Use a password of at least 10 characters.' });
    if (b.password && String(b.password).length < 10) return send(res, 400, { error: 'Use a password of at least 10 characters.' });
    const role = b.role === 'admin' ? 'admin' : 'client';
    if (existing && existing.id === u.id && role !== 'admin') return send(res, 400, { error: "You can't remove your own admin access." });
    const user = existing || { id: newId('u_') };
    Object.assign(user, {
      name: clean(b.name) || username, username, role,
      cameras: Array.isArray(b.cameras) ? b.cameras.filter(id => db.cameras.find(c => c.id === id)) : [],
    });
    if (b.password) Object.assign(user, hashPw(b.password));
    if (!existing) db.users.push(user);
    if (b.password && existing) for (const [tok, s] of sessions) if (s.uid === user.id && user.id !== u.id) sessions.delete(tok);
    saveDb();
    return send(res, 200, { ok: true, id: user.id });
  }
  if (p === '/api/admin/users/hold' && m === 'POST') {
    const b = await readJson(req);
    const user = db.users.find(x => x.id === b.id);
    if (!user || user.role === 'admin') return send(res, 404, { error: 'Client not found.' });
    user.hold = b.hold === 'billing' || b.hold === 'tech' ? b.hold : null;
    saveDb();
    return send(res, 200, { ok: true, hold: user.hold });
  }
  if (p === '/api/admin/users' && m === 'DELETE') {
    const id = url.searchParams.get('id');
    if (id === u.id) return send(res, 400, { error: "You can't delete your own account." });
    db.users = db.users.filter(x => x.id !== id);
    for (const [tok, s] of sessions) if (s.uid === id) sessions.delete(tok);
    saveDb();
    return send(res, 200, { ok: true });
  }

  return send(res, 404, { error: 'Not found' });
}

// ---------------------------------------------------------------- pages
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml' };
const SEC = { 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
function serveFile(res, file, extra = {}) {
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    if (BANNER && path.extname(file) === '.html') data = Buffer.from(String(data).replace(/<body([^>]*)>/, `<body$1><div style="position:sticky;top:0;z-index:9999;background:#ECF20C;color:#121C3F;font:800 13px/1 Inter,Arial,sans-serif;letter-spacing:.14em;text-transform:uppercase;text-align:center;padding:8px">${esc(BANNER)}</div>`));
    res.writeHead(200, Object.assign({ 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' }, SEC, extra));
    res.end(data);
  });
}
function redirect(res, to) { res.writeHead(302, { Location: to }); res.end(); }
function proxyVendor(res, name) {
  const r = http.request({ host: G2R.host, port: G2R.port, path: '/' + name, method: 'GET' }, up => {
    res.writeHead(up.statusCode, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'max-age=3600' });
    up.pipe(res);
  });
  r.on('error', () => { res.writeHead(502); res.end(); });
  r.end();
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://local');
  const p = url.pathname;
  const u = currentUser(req);

  if (p.startsWith('/api/')) return api(req, res, u, url);
  if (p === '/portal') return redirect(res, '/portal/');
  if (p === '/portal/vendor/video-stream.js' || p === '/portal/vendor/video-rtc.js') return proxyVendor(res, path.basename(p));
  if (p === '/portal/portal.css') return serveFile(res, path.join(PUB, 'portal.css'));
  if (p === '/portal/setup') return db.users.length ? redirect(res, '/portal/login') : serveFile(res, path.join(PUB, 'setup.html'));
  if (p === '/portal/login') {
    if (!db.users.length) return redirect(res, '/portal/setup');
    return u ? redirect(res, u.role === 'admin' ? '/portal/admin' : '/portal/') : serveFile(res, path.join(PUB, 'login.html'));
  }
  if (p === '/portal/') {
    if (!db.users.length) return redirect(res, '/portal/setup');
    return u ? serveFile(res, path.join(PUB, 'index.html')) : redirect(res, '/portal/login');
  }
  if (p === '/portal/admin') {
    if (!u) return redirect(res, '/portal/login');
    return u.role === 'admin' ? serveFile(res, path.join(PUB, 'admin.html')) : redirect(res, '/portal/');
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found');
}

const server = http.createServer((req, res) => {
  handle(req, res).catch(e => { console.error(e); if (!res.headersSent) send(res, 500, { error: 'Something went wrong on the server.' }); else res.end(); });
});

// Live video: the browser opens a WebSocket to /api/ws?cam=ID. We check the login and the
// camera permission here, then hand the connection to go2rtc on localhost.
server.on('upgrade', async (req, socket, head) => {
  const url = new URL(req.url, 'http://local');
  const u = currentUser(req);
  const cam = u && url.pathname === '/api/ws' ? camsFor(u).find(c => c.id === url.searchParams.get('cam')) : null;
  if (!cam) { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
  let src = url.searchParams.get('q') === 'hd' && cam.hdChannel ? cam.id + '_hd' : cam.id;
  const pb = url.searchParams.get('pb');
  if (pb) {
    if (!PB_RE.test(pb)) { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return; }
    src = pbName(cam, u, 'pb');
    await g2r('PUT', '/api/streams?name=' + encodeURIComponent(src) + '&src=' + encodeURIComponent(pbUrl(cam, pb)));
  }
  const up = net.connect(G2R.port, G2R.host, () => {
    const skip = new Set(['cookie', 'origin', 'host']);
    let raw = `GET /api/ws?src=${encodeURIComponent(src)} HTTP/1.1\r\nHost: ${G2R.host}:${G2R.port}\r\n`;
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      if (!skip.has(req.rawHeaders[i].toLowerCase())) raw += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
    }
    up.write(raw + '\r\n');
    if (head && head.length) up.write(head);
    up.pipe(socket); socket.pipe(up);
  });
  const close = () => { up.destroy(); socket.destroy(); };
  up.on('error', close); socket.on('error', close);
  up.on('close', close); socket.on('close', close);
});

setInterval(() => { const now = Date.now(); for (const [t, s] of sessions) if (s.exp < now) sessions.delete(t); }, 3600 * 1000);

server.listen(PORT, '127.0.0.1', () => console.log('Cop On Top portal on 127.0.0.1:' + PORT));
