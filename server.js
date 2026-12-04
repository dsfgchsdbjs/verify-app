const express = require('express');
const { createClient } = require('@libsql/client');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
if (!ADMIN_PASSWORD) { console.error('FEHLER: Bitte ADMIN_PASSWORD als Umgebungsvariable setzen.'); process.exit(1); }
const SECRET = process.env.SESSION_SECRET || crypto.createHash('sha256').update('s:' + ADMIN_PASSWORD).digest('hex');
const REJECTED_DAYS = Number(process.env.RETENTION_REJECTED_DAYS) || 14;
const PENDING_DAYS = Number(process.env.RETENTION_PENDING_DAYS) || 60;
const PRIVACY_CONTACT = process.env.PRIVACY_CONTACT || '';

let dbUrl = process.env.TURSO_DATABASE_URL;
if (!dbUrl) {
  const dir = process.env.DATA_DIR || path.join(__dirname, 'data');
  fs.mkdirSync(dir, { recursive: true });
  dbUrl = 'file:' + path.join(dir, 'verify.db');
  console.log('Hinweis: TURSO_DATABASE_URL fehlt, nutze lokale Datei (Daten gehen bei Render Free verloren!).');
}
const db = createClient({ url: dbUrl, authToken: process.env.TURSO_AUTH_TOKEN });

const BRANDS = ['Alfa Romeo','Aston Martin','Audi','Bentley','BMW','Chevrolet','Citroën','Cupra','Dacia','Dodge','Ferrari','Fiat','Ford','Honda','Hyundai','Jaguar','Jeep','Kia','Lamborghini','Land Rover','Lexus','Lotus','Maserati','Mazda','McLaren','Mercedes-Benz','Mini','Mitsubishi','Nissan','Opel','Peugeot','Porsche','Renault','Rolls-Royce','Seat','Skoda','Subaru','Suzuki','Tesla','Toyota','Volkswagen','Volvo'];
function canonBrand(s) {
  s = String(s || '').trim().replace(/\s+/g, ' ').slice(0, 30);
  if (!s) return '';
  const k = s.toLowerCase();
  const alias = { vw: 'Volkswagen', mercedes: 'Mercedes-Benz', benz: 'Mercedes-Benz', merc: 'Mercedes-Benz', skoda: 'Skoda', 'škoda': 'Skoda' };
  if (alias[k]) return alias[k];
  const hit = BRANDS.find((b) => b.toLowerCase() === k);
  return hit || s.charAt(0).toUpperCase() + s.slice(1);
}
const REASONS = ['', 'plate', 'proof', 'photo', 'insta'];
const cleanReason = (r) => (REASONS.includes(r) ? r : '');
const cleanModel = (s) => String(s || '').trim().replace(/\s+/g, ' ').slice(0, 40);
const plateKey = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9ÄÖÜ]/g, '');

async function initDb() {
  await db.batch([
    `CREATE TABLE IF NOT EXISTS submissions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token TEXT UNIQUE NOT NULL,
      plate TEXT NOT NULL,
      insta TEXT NOT NULL,
      photo TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS admins (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      pass_hash TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT 'admin',
      style TEXT NOT NULL DEFAULT 'plain',
      color TEXT NOT NULL DEFAULT '#ff1744',
      avatar TEXT NOT NULL DEFAULT '',
      last_seen INTEGER,
      created_at INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at INTEGER NOT NULL,
      admin_id INTEGER,
      admin_name TEXT NOT NULL DEFAULT '',
      action TEXT NOT NULL,
      target TEXT NOT NULL DEFAULT '',
      detail TEXT NOT NULL DEFAULT ''
    )`,
    `CREATE TABLE IF NOT EXISTS link_stats (
      sub_id INTEGER PRIMARY KEY,
      first_seen INTEGER,
      clicks INTEGER NOT NULL DEFAULT 0,
      copies INTEGER NOT NULL DEFAULT 0,
      last_click INTEGER,
      last_copy INTEGER,
      ips TEXT NOT NULL DEFAULT ''
    )`
  ], 'write');
  const info = await db.execute('PRAGMA table_info(submissions)');
  const have = new Set(info.rows.map((x) => String(x.name)));
  const add = [['premium', 'INTEGER NOT NULL DEFAULT 0'], ['brand', "TEXT NOT NULL DEFAULT ''"], ['model', "TEXT NOT NULL DEFAULT ''"], ['plate_key', "TEXT NOT NULL DEFAULT ''"], ['insta_key', "TEXT NOT NULL DEFAULT ''"], ['consent_at', 'INTEGER'], ['decided_at', 'INTEGER'], ['reject_reason', "TEXT NOT NULL DEFAULT ''"], ['last_seen', 'INTEGER']];
  for (const [c, d] of add) if (!have.has(c)) await db.execute('ALTER TABLE submissions ADD COLUMN ' + c + ' ' + d);
  await db.execute("UPDATE submissions SET plate_key=upper(replace(replace(replace(plate,' ',''),'-',''),'.','')) WHERE plate_key=''");
  await db.execute("UPDATE submissions SET insta_key=lower(insta) WHERE insta_key=''");
  await db.execute('CREATE INDEX IF NOT EXISTS idx_plate_key ON submissions(plate_key)');
  await db.execute('CREATE INDEX IF NOT EXISTS idx_insta_key ON submissions(insta_key)');
  await cleanup();
  setInterval(() => cleanup().catch((e) => console.error('Cleanup-Fehler', e.message)), 6 * 3600 * 1000).unref();
}
async function cleanup() {
  const now = Date.now();
  const a = await db.execute({ sql: "DELETE FROM submissions WHERE status='rejected' AND COALESCE(decided_at,created_at)<?", args: [now - REJECTED_DAYS * 864e5] });
  const b = await db.execute({ sql: "DELETE FROM submissions WHERE status='pending' AND created_at<?", args: [now - PENDING_DAYS * 864e5] });
  await db.execute('DELETE FROM link_stats WHERE sub_id NOT IN (SELECT id FROM submissions)');
  await db.execute({ sql: 'DELETE FROM audit_log WHERE at<?', args: [now - 180 * 864e5] });
  if (a.rowsAffected || b.rowsAffected) console.log('Aufgeräumt: ' + (a.rowsAffected + b.rowsAffected) + ' alte Einträge gelöscht.');
}
async function getSetting(k) {
  const r = await db.execute({ sql: 'SELECT value FROM settings WHERE key=?', args: [k] });
  return r.rows.length ? String(r.rows[0].value) : '';
}
async function setSetting(k, v) {
  await db.execute({ sql: 'INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', args: [k, v] });
}

const app = express();
app.set('trust proxy', 1);
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), payment=()');
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'");
  if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=15552000');
  if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
  next();
});
app.use(express.json({ limit: '700kb' }));
const ah = (fn) => (req, res, next) => fn(req, res, next).catch((e) => { console.error(e); res.status(500).json({ error: 'Serverfehler', code: 'server' }); });

const hits = new Map();
function limit(name, max, windowMs) {
  return (req, res, next) => {
    const key = name + ':' + req.ip, now = Date.now();
    const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
    if (arr.length >= max) return res.status(429).json({ error: 'Zu viele Versuche. Bitte später erneut probieren.', code: 'rate' });
    arr.push(now); hits.set(key, arr); next();
  };
}
setInterval(() => hits.clear(), 3600 * 1000).unref();

const sign = (v) => crypto.createHmac('sha256', SECRET).update(v).digest('hex');
function safeEq(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}
function isJpegDataUrl(v, max) {
  if (typeof v !== 'string' || v.length > max || !/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(v)) return false;
  const b = Buffer.from(v.slice(23), 'base64');
  return b.length > 200 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff && b.includes(Buffer.from([0xff, 0xd9]));
}
const USER_RE = /^[a-z0-9._-]{3,24}$/;
const STYLES = ['plain', 'color', 'galaxy'];
const cleanName = (s) => String(s || '').trim().replace(/\s+/g, ' ').slice(0, 24);
const hashPw = (pw) => { const salt = crypto.randomBytes(16).toString('hex'); return salt + ':' + crypto.scryptSync(String(pw), salt, 64).toString('hex'); };
function checkPw(pw, stored) {
  const [salt, h] = String(stored || '').split(':');
  if (!salt || !h) return false;
  const a = Buffer.from(h, 'hex'), b = crypto.scryptSync(String(pw), salt, 64);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const pwver = (a) => String(a.pass_hash || '').slice(0, 16) || 'x';
const goSig = (id) => sign('go:' + id).slice(0, 16);
function setCookie(req, res, a) {
  const id = String(a.id), exp = String(Date.now() + 7 * 24 * 3600 * 1000);
  res.setHeader('Set-Cookie', 'adm=' + encodeURIComponent(id + '.' + exp + '.' + sign(id + '.' + exp + '.' + pwver(a))) + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800' + (req.secure ? '; Secure' : ''));
}
async function getAdmin(req) {
  const m = /(?:^|;\s*)adm=([^;]+)/.exec(req.headers.cookie || '');
  if (!m) return null;
  const p = decodeURIComponent(m[1]).split('.');
  if (p.length !== 3 || !(Number(p[1]) > Date.now())) return null;
  const r = await db.execute({ sql: 'SELECT * FROM admins WHERE id=?', args: [Number(p[0])] });
  if (!r.rows.length) return null;
  const a = r.rows[0];
  return safeEq(p[2], sign(p[0] + '.' + p[1] + '.' + pwver(a))) ? a : null;
}
const memOn = new Map(), dbSeen = new Map(), seenLinked = new Set();
const ONLINE_MS = 45000;
function touch(kind, id) {
  const k = kind + id, now = Date.now();
  memOn.set(k, now);
  if (now - (dbSeen.get(k) || 0) > 300000) {
    dbSeen.set(k, now);
    db.execute({ sql: kind === 'a' ? 'UPDATE admins SET last_seen=? WHERE id=?' : 'UPDATE submissions SET last_seen=? WHERE id=?', args: [now, id] }).catch(() => {});
  }
}
const loginFails = new Map();
const ipHash = (req) => crypto.createHash('sha256').update(SECRET + req.ip).digest('hex').slice(0, 8);
async function loginFailed(req, un) {
  if (!USER_RE.test(un)) return;
  const k = 'u:' + un, now = Date.now();
  let f = loginFails.get(k);
  if (!f || now - f.first > 15 * 60 * 1000) f = { n: 0, first: now, until: 0 };
  f.n++; if (f.n >= 8) f.until = now + 15 * 60 * 1000;
  loginFails.set(k, f);
  if (f.n === 1 || f.n === 5 || f.n === 8) await audit({ admin: null }, f.n === 8 ? 'login_lock' : 'login_fail', '@' + un, 'Versuch ' + f.n + ' · IP ' + ipHash(req));
}
setInterval(() => { const t = Date.now(); loginFails.forEach((v, k) => { if (t - v.first > 15 * 60 * 1000 && v.until < t) loginFails.delete(k); }); }, 10 * 60 * 1000).unref();
const needAdmin = ah(async (req, res, next) => {
  const a = await getAdmin(req);
  if (!a) return res.status(401).json({ error: 'Nicht angemeldet' });
  if (!a.pass_hash) return res.status(403).json({ error: 'Bitte zuerst ein eigenes Passwort festlegen.', code: 'mustset' });
  req.admin = a; touch('a', Number(a.id)); next();
});
const needOwner = (req, res, next) => (req.admin.role === 'owner' ? next() : res.status(403).json({ error: 'Nur der Hauptadmin darf das.' }));
async function audit(req, action, target, detail) {
  try {
    const a = req.admin;
    await db.execute({ sql: 'INSERT INTO audit_log(at,admin_id,admin_name,action,target,detail) VALUES(?,?,?,?,?,?)', args: [Date.now(), a ? Number(a.id) : null, a ? (a.name || a.username) : '', action, String(target || '').slice(0, 120), String(detail || '').slice(0, 200)] });
  } catch (e) { console.error('audit', e.message); }
}
async function labels(ids) {
  if (!ids.length) return new Map();
  const r = await db.execute({ sql: 'SELECT id,insta,plate FROM submissions WHERE id IN (' + ids.map(() => '?').join(',') + ')', args: ids });
  return new Map(r.rows.map((x) => [Number(x.id), '@' + x.insta + ' · ' + x.plate]));
}
const adminPub = (a) => ({ id: Number(a.id), username: a.username, name: a.name || a.username, role: a.role, style: a.style, color: a.color, hasAvatar: !!a.avatar });

app.get('/healthz', (req, res) => res.send('ok'));
const formToken = () => { const t = String(Date.now()); return t + '.' + sign('form:' + t).slice(0, 24); };
function formOk(ft) {
  const m = /^(\d{13})\.([0-9a-f]{24})$/.exec(String(ft || ''));
  if (!m || !safeEq(m[2], sign('form:' + m[1]).slice(0, 24))) return false;
  const age = Date.now() - Number(m[1]);
  return age >= 4000 && age <= 24 * 3600 * 1000;
}
app.get('/api/config', (req, res) => res.json({ rejectedDays: REJECTED_DAYS, pendingDays: PENDING_DAYS, contact: PRIVACY_CONTACT, brands: BRANDS, ft: formToken() }));

app.post('/api/admin/login', limit('login', 10, 15 * 60 * 1000), ah(async (req, res) => {
  const b = req.body || {}, un = String(b.username || '').trim().toLowerCase(), pw = String(b.password || '');
  const fail = async () => { await loginFailed(req, un); return res.status(401).json({ error: 'Benutzername oder Passwort falsch' }); };
  if (!USER_RE.test(un)) return fail();
  const lk = loginFails.get('u:' + un);
  if (lk && lk.until > Date.now()) return res.status(429).json({ error: 'Zu viele Fehlversuche. Bitte warte etwa 15 Minuten.' });
  const master = safeEq(pw, ADMIN_PASSWORD);
  const cnt = await db.execute('SELECT COUNT(*) AS c FROM admins');
  if (Number(cnt.rows[0].c) === 0) {
    if (!master) return fail();
    await db.execute({ sql: "INSERT INTO admins(username,name,role,created_at) VALUES(?,?,'owner',?)", args: [un, un, Date.now()] });
  }
  const r = await db.execute({ sql: 'SELECT * FROM admins WHERE username=?', args: [un] });
  const a = r.rows[0];
  if (!a) return fail();
  const ok = a.pass_hash ? (checkPw(pw, a.pass_hash) || (a.role === 'owner' && master)) : master;
  if (!ok) return fail();
  loginFails.delete('u:' + un);
  setCookie(req, res, a);
  await audit({ admin: a }, 'login', '', '');
  res.json({ ok: true, mustSet: !a.pass_hash });
}));
app.post('/api/admin/logout', (req, res) => {
  res.setHeader('Set-Cookie', 'adm=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
  res.json({ ok: true });
});
app.get('/api/admin/me', ah(async (req, res) => {
  const a = await getAdmin(req);
  res.json(a ? { admin: true, mustSet: !a.pass_hash, me: adminPub(a) } : { admin: false });
}));
app.post('/api/admin/setpassword', limit('setpw', 10, 15 * 60 * 1000), ah(async (req, res) => {
  const a = await getAdmin(req), b = req.body || {};
  if (!a) return res.status(401).json({ error: 'Nicht angemeldet' });
  const pw = String(b.password || '');
  if (a.pass_hash && !checkPw(String(b.old || ''), a.pass_hash)) return res.status(400).json({ error: 'Das alte Passwort stimmt nicht.' });
  if (pw.length < 8 || pw.length > 100) return res.status(400).json({ error: 'Das Passwort braucht mindestens 8 Zeichen.' });
  if (safeEq(pw, ADMIN_PASSWORD)) return res.status(400).json({ error: 'Bitte nicht das Haupt-Passwort verwenden.' });
  a.pass_hash = hashPw(pw);
  await db.execute({ sql: 'UPDATE admins SET pass_hash=? WHERE id=?', args: [a.pass_hash, Number(a.id)] });
  setCookie(req, res, a);
  res.json({ ok: true });
}));

/* ---- Öffentlich: Verifizierung absenden ---- */
app.post('/api/submit', limit('submit', 5, 60 * 60 * 1000), ah(async (req, res) => {
  const b = req.body || {};
  if (b.hp) return res.json({ token: crypto.randomBytes(24).toString('hex') });
  if (!formOk(b.ft)) return res.status(400).json({ error: 'Bitte kurz warten und noch einmal senden.', code: 'spam' });
  const plate = String(b.plate || '').trim().toUpperCase().replace(/\s+/g, ' ').slice(0, 20);
  const insta = String(b.insta || '').trim().replace(/^@/, '').slice(0, 40);
  const photo = String(b.photo || '');
  const brand = canonBrand(b.brand), model = cleanModel(b.model);
  if (b.consent !== true) return res.status(400).json({ error: 'Bitte stimme der Speicherung deiner Daten zu.', code: 'consent' });
  const pk = plateKey(plate);
  if (pk.length < 3 || !/^[A-Za-z0-9._]{1,40}$/.test(insta)) return res.status(400).json({ error: 'Bitte Kennzeichen und gültigen Instagram-Namen angeben.', code: 'input' });
  if (!brand) return res.status(400).json({ error: 'Bitte die Automarke angeben.', code: 'brand' });
  if (!isJpegDataUrl(photo, 600000)) return res.status(400).json({ error: 'Bitte ein gültiges Bild hochladen.', code: 'photo' });
  const ik = insta.toLowerCase();
  const dup = await db.execute({ sql: "SELECT status FROM submissions WHERE (plate_key=? OR insta_key=?) AND status IN ('pending','approved','banned')", args: [pk, ik] });
  if (dup.rows.some((x) => x.status === 'banned')) return res.status(403).json({ error: 'Für diese Angaben ist keine Anfrage möglich.', code: 'banned' });
  if (dup.rows.length) return res.status(409).json({ error: 'Für dieses Kennzeichen oder diesen Instagram-Namen gibt es bereits eine Anfrage.', code: 'dup' });
  const token = crypto.randomBytes(24).toString('hex');
  await db.execute({
    sql: 'INSERT INTO submissions(token,plate,insta,photo,brand,model,plate_key,insta_key,consent_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
    args: [token, plate, insta, photo, brand, model, pk, ik, Date.now(), Date.now()]
  });
  res.json({ token });
}));

app.get('/api/status', limit('status', 120, 60 * 1000), ah(async (req, res) => {
  const r = await db.execute({ sql: 'SELECT id, status, reject_reason, premium FROM submissions WHERE token=?', args: [String(req.query.token || '')] });
  if (!r.rows.length) return res.json({ status: 'unknown' });
  const status = String(r.rows[0].status);
  const out = { status };
  if (status === 'rejected') out.reason = String(r.rows[0].reject_reason || '');
  if (status === 'approved') {
    const releaseAt = await getSetting('releaseAt');
    out.releaseAt = releaseAt || null;
    const t = releaseAt ? new Date(releaseAt).getTime() : NaN;
    const sid = Number(r.rows[0].id);
    touch('m', sid);
    const prem = Number(r.rows[0].premium) === 1, lk = await getSetting('link'), le = await getSetting('linkEvents');
    if (prem) out.premium = true;
    if (!isNaN(t) && Date.now() >= t && (lk || (prem && le))) {
      const base = '/go/' + sid + '-' + goSig(sid);
      if (lk) out.link = base;
      if (prem) { out.links = []; if (lk) out.links.push({ k: 'spots', url: base }); if (le) out.links.push({ k: 'events', url: base + '?k=events' }); }
      if (!seenLinked.has(sid)) { seenLinked.add(sid); await db.execute({ sql: 'INSERT OR IGNORE INTO link_stats(sub_id,first_seen) VALUES(?,?)', args: [sid, Date.now()] }); }
    }
  }
  res.json(out);
}));

/* ---- Admin ---- */
app.get('/api/admin/submissions', needAdmin, ah(async (req, res) => {
  const r = await db.execute('SELECT id,plate,insta,brand,model,status,created_at,consent_at,reject_reason,premium FROM submissions ORDER BY id DESC');
  res.json(r.rows.map((x) => ({ id: Number(x.id), plate: x.plate, insta: x.insta, brand: x.brand, model: x.model, status: x.status, created_at: Number(x.created_at), consent_at: x.consent_at == null ? null : Number(x.consent_at), reason: String(x.reject_reason || ''), premium: Number(x.premium) === 1 })));
}));
app.get('/api/admin/photo/:id', needAdmin, ah(async (req, res) => {
  const r = await db.execute({ sql: 'SELECT photo FROM submissions WHERE id=?', args: [Number(req.params.id)] });
  if (!r.rows.length) return res.status(404).end();
  const buf = Buffer.from(String(r.rows[0].photo).split(',')[1] || '', 'base64');
  res.set({ 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=3600' }).send(buf);
}));
app.post('/api/admin/submissions/:id/status', needAdmin, ah(async (req, res) => {
  const id = Number(req.params.id), s = req.body && req.body.status;
  const lbl = (await labels([id])).get(id);
  if (s === 'delete') await db.batch([{ sql: 'DELETE FROM submissions WHERE id=?', args: [id] }, { sql: 'DELETE FROM link_stats WHERE sub_id=?', args: [id] }], 'write');
  else if (['pending', 'approved', 'rejected', 'banned'].includes(s)) await db.execute({ sql: 'UPDATE submissions SET status=?, decided_at=?, reject_reason=? WHERE id=?', args: [s, Date.now(), s === 'rejected' ? cleanReason(req.body.reason) : '', id] });
  else return res.status(400).json({ error: 'Ungültiger Status' });
  if (lbl) await audit(req, s, lbl, s === 'rejected' ? cleanReason(req.body.reason) : '');
  res.json({ ok: true });
}));
app.post('/api/admin/bulk', needAdmin, ah(async (req, res) => {
  const b = req.body || {};
  const ids = (Array.isArray(b.ids) ? b.ids : []).map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 200);
  if (!ids.length || !['approved', 'rejected', 'banned'].includes(b.status)) return res.status(400).json({ error: 'Ungültige Auswahl' });
  const reason = b.status === 'rejected' ? cleanReason(b.reason) : '';
  const now = Date.now();
  const lb = await labels(ids);
  await db.batch(ids.map((id) => ({ sql: 'UPDATE submissions SET status=?, decided_at=?, reject_reason=? WHERE id=?', args: [b.status, now, reason, id] })), 'write');
  for (const id of ids) if (lb.has(id)) await audit(req, b.status, lb.get(id), reason ? reason + ' (Sammelaktion)' : 'Sammelaktion');
  res.json({ ok: true, count: ids.length });
}));
app.post('/api/admin/submissions/:id/update', needAdmin, ah(async (req, res) => {
  const id = Number(req.params.id), b = req.body || {};
  const plate = String(b.plate || '').trim().toUpperCase().replace(/\s+/g, ' ').slice(0, 20);
  const insta = String(b.insta || '').trim().replace(/^@/, '').slice(0, 40);
  const brand = canonBrand(b.brand), model = cleanModel(b.model);
  const pk = plateKey(plate);
  if (pk.length < 3 || !/^[A-Za-z0-9._]{1,40}$/.test(insta)) return res.status(400).json({ error: 'Kennzeichen oder Instagram-Name ungültig.' });
  if (!brand) return res.status(400).json({ error: 'Marke fehlt.' });
  const ik = insta.toLowerCase();
  const dup = await db.execute({ sql: "SELECT id FROM submissions WHERE (plate_key=? OR insta_key=?) AND id<>? AND status IN ('pending','approved','banned') LIMIT 1", args: [pk, ik, id] });
  if (dup.rows.length) return res.status(409).json({ error: 'Kennzeichen oder Instagram-Name gibt es schon bei einem anderen Eintrag.' });
  const old = (await db.execute({ sql: 'SELECT plate,insta,brand,model FROM submissions WHERE id=?', args: [id] })).rows[0];
  await db.execute({ sql: 'UPDATE submissions SET plate=?, insta=?, brand=?, model=?, plate_key=?, insta_key=? WHERE id=?', args: [plate, insta, brand, model, pk, ik, id] });
  if (old) {
    const ch = [['plate', plate, 'Kennzeichen'], ['insta', insta, 'Instagram'], ['brand', brand, 'Marke'], ['model', model, 'Modell']].filter((f) => String(old[f[0]] || '') !== String(f[1] || '')).map((f) => f[2] + ': ' + (old[f[0]] || '–') + ' → ' + (f[1] || '–'));
    if (ch.length) await audit(req, 'edit', '@' + insta + ' · ' + plate, ch.join('; '));
  }
  res.json({ ok: true });
}));
app.post('/api/admin/submissions/:id/premium', needAdmin, ah(async (req, res) => {
  const id = Number(req.params.id), on = req.body && req.body.premium === true ? 1 : 0;
  const r = await db.execute({ sql: "SELECT insta,plate FROM submissions WHERE id=? AND status='approved'", args: [id] });
  if (!r.rows.length) return res.status(404).json({ error: 'Nur verifizierte Mitglieder können Premium bekommen.' });
  await db.execute({ sql: 'UPDATE submissions SET premium=? WHERE id=?', args: [on, id] });
  await audit(req, on ? 'premium_on' : 'premium_off', '@' + r.rows[0].insta + ' · ' + r.rows[0].plate, '');
  res.json({ ok: true });
}));
app.get('/api/admin/export.csv', needAdmin, ah(async (req, res) => {
  const r = await db.execute("SELECT plate,insta,brand,model FROM submissions WHERE status='approved' ORDER BY plate");
  const cell = (v) => { v = String(v == null ? '' : v); if (/^[=+\-@\t\r]/.test(v)) v = "'" + v; return '"' + v.replace(/"/g, '""') + '"'; };
  const lines = ['Kennzeichen;Instagram;Marke;Modell'].concat(r.rows.map((x) => [x.plate, '@' + x.insta, x.brand, x.model].map(cell).join(';')));
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="kennzeichen-liste.csv"' }).send('\ufeff' + lines.join('\r\n'));
}));
app.get('/api/admin/settings', needAdmin, ah(async (req, res) => res.json({ link: await getSetting('link'), linkEvents: await getSetting('linkEvents'), releaseAt: await getSetting('releaseAt'), rejectedDays: REJECTED_DAYS, pendingDays: PENDING_DAYS })));
app.post('/api/admin/settings', needAdmin, ah(async (req, res) => {
  const linkEvents = String(req.body.linkEvents || '').trim(), link = String(req.body.link || '').trim(), releaseAt = String(req.body.releaseAt || '').trim();
  if (link && !/^https?:\/\//i.test(link)) return res.status(400).json({ error: 'Link muss mit http:// oder https:// beginnen.' });
  if (linkEvents && !/^https?:\/\//i.test(linkEvents)) return res.status(400).json({ error: 'Events-Link muss mit http:// oder https:// beginnen.' });
  if (releaseAt && isNaN(new Date(releaseAt).getTime())) return res.status(400).json({ error: 'Ungültiges Datum.' });
  const oldLink = await getSetting('link'), oldRel = await getSetting('releaseAt');
  const oldEv = await getSetting('linkEvents'); await setSetting('linkEvents', linkEvents); await setSetting('link', link); await setSetting('releaseAt', releaseAt);
  const ch = [];
  if ((oldLink || '') !== link) ch.push('Link geändert');
  if ((oldEv || '') !== linkEvents) ch.push('Events-Link geändert');
  if ((oldRel || '') !== releaseAt) ch.push('Timer geändert: ' + (releaseAt || 'leer'));
  if (ch.length) await audit(req, 'settings', 'Einstellungen', ch.join('; '));
  res.json({ ok: true });
}));


/* ---- Link-Weiterleitung mit Zählung ---- */
app.get('/go/:code', limit('go', 60, 60 * 1000), ah(async (req, res) => {
  const m = /^(\d+)-([0-9a-f]{16})$/.exec(req.params.code);
  if (!m || !safeEq(m[2], goSig(m[1]))) return res.status(404).end();
  const id = Number(m[1]);
  const r = await db.execute({ sql: "SELECT id,premium FROM submissions WHERE id=? AND status='approved'", args: [id] });
  const ev = req.query.k === 'events';
  const link = ev ? (r.rows.length && Number(r.rows[0].premium) === 1 ? await getSetting('linkEvents') : '') : await getSetting('link'), ra = await getSetting('releaseAt'), t = ra ? new Date(ra).getTime() : NaN;
  if (!r.rows.length || !link || isNaN(t) || Date.now() < t) return res.status(404).end();
  const ipH = crypto.createHash('sha256').update(SECRET + req.ip).digest('hex').slice(0, 8);
  const cur = await db.execute({ sql: 'SELECT ips FROM link_stats WHERE sub_id=?', args: [id] });
  const ips = cur.rows.length ? String(cur.rows[0].ips || '').split(',').filter(Boolean) : [];
  if (!ips.includes(ipH) && ips.length < 20) ips.push(ipH);
  const now = Date.now();
  await db.execute({ sql: 'INSERT INTO link_stats(sub_id,first_seen,clicks,last_click,ips) VALUES(?,?,1,?,?) ON CONFLICT(sub_id) DO UPDATE SET clicks=clicks+1,last_click=excluded.last_click,ips=excluded.ips,first_seen=COALESCE(first_seen,excluded.first_seen)', args: [id, now, now, ips.join(',')] });
  res.set('Referrer-Policy', 'no-referrer').redirect(302, link);
}));
app.post('/api/linkevent', limit('linkev', 30, 60 * 1000), ah(async (req, res) => {
  const r = await db.execute({ sql: "SELECT id FROM submissions WHERE token=? AND status='approved'", args: [String((req.body && req.body.token) || '')] });
  if (r.rows.length) { const now = Date.now(); await db.execute({ sql: 'INSERT INTO link_stats(sub_id,first_seen,copies,last_copy) VALUES(?,?,1,?) ON CONFLICT(sub_id) DO UPDATE SET copies=copies+1,last_copy=excluded.last_copy', args: [Number(r.rows[0].id), now, now] }); }
  res.json({ ok: true });
}));

/* ---- Admin: Profil, Online-Liste, Link-Log, Konten ---- */
app.post('/api/admin/profile', needAdmin, ah(async (req, res) => {
  const b = req.body || {}, a = req.admin;
  const name = cleanName(b.name) || a.username;
  const style = STYLES.includes(b.style) ? b.style : 'plain';
  const color = /^#[0-9a-fA-F]{6}$/.test(String(b.color || '')) ? b.color : '#ff1744';
  let avatar = String(a.avatar || '');
  if (b.avatar === null) avatar = '';
  else if (typeof b.avatar === 'string' && b.avatar) {
    if (!isJpegDataUrl(b.avatar, 80000)) return res.status(400).json({ error: 'Ungültiges Profilbild.' });
    avatar = b.avatar;
  }
  await db.execute({ sql: 'UPDATE admins SET name=?, style=?, color=?, avatar=? WHERE id=?', args: [name, style, color, avatar, Number(a.id)] });
  res.json({ ok: true });
}));
app.get('/api/admin/avatar/:id', needAdmin, ah(async (req, res) => {
  const r = await db.execute({ sql: 'SELECT avatar FROM admins WHERE id=?', args: [Number(req.params.id)] });
  const v = r.rows.length ? String(r.rows[0].avatar || '') : '';
  if (!v) return res.status(404).end();
  res.set({ 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=3600' }).send(Buffer.from(v.split(',')[1] || '', 'base64'));
}));
app.get('/api/admin/presence', needAdmin, ah(async (req, res) => {
  const now = Date.now();
  const st = (k, d) => { const t = memOn.get(k) || 0; return { online: now - t < ONLINE_MS, lastSeen: Math.max(t, Number(d || 0)) || null }; };
  const ad = await db.execute("SELECT id,username,name,role,style,color,(avatar<>'') AS hasav,last_seen FROM admins WHERE pass_hash<>'' ORDER BY id");
  const mb = await db.execute("SELECT id,insta,plate,brand,model,last_seen FROM submissions WHERE status='approved' ORDER BY insta");
  res.json({
    admins: ad.rows.map((x) => Object.assign({ id: Number(x.id), name: x.name || x.username, style: x.style, color: x.color, role: x.role, hasAvatar: !!Number(x.hasav) }, st('a' + x.id, x.last_seen))),
    members: mb.rows.map((x) => Object.assign({ id: Number(x.id), insta: x.insta, plate: x.plate, brand: x.brand, model: x.model }, st('m' + x.id, x.last_seen)))
  });
}));
app.get('/api/admin/linklog', needAdmin, ah(async (req, res) => {
  const ra = await getSetting('releaseAt'), t = ra ? new Date(ra).getTime() : NaN;
  const r = await db.execute("SELECT s.id,s.insta,s.plate,s.brand,s.model,l.first_seen,l.clicks,l.copies,l.last_click,l.last_copy,l.ips FROM submissions s LEFT JOIN link_stats l ON l.sub_id=s.id WHERE s.status='approved' ORDER BY (l.first_seen IS NULL), l.first_seen DESC");
  const n = (v) => (v == null ? null : Number(v));
  res.json({ released: !isNaN(t) && Date.now() >= t, rows: r.rows.map((x) => ({ id: Number(x.id), insta: x.insta, plate: x.plate, brand: x.brand, model: x.model, firstSeen: n(x.first_seen), clicks: Number(x.clicks || 0), copies: Number(x.copies || 0), lastClick: n(x.last_click), lastCopy: n(x.last_copy), ips: String(x.ips || '').split(',').filter(Boolean).length })) });
}));
app.get('/api/admin/audit', needAdmin, ah(async (req, res) => {
  const r = await db.execute('SELECT at,admin_name,action,target,detail FROM audit_log ORDER BY id DESC LIMIT 300');
  res.json(r.rows.map((x) => ({ at: Number(x.at), admin: x.admin_name, action: x.action, target: x.target, detail: x.detail })));
}));
app.get('/api/admin/accounts', needAdmin, needOwner, ah(async (req, res) => {
  const r = await db.execute('SELECT id,username,name,role,pass_hash,last_seen FROM admins ORDER BY id');
  res.json(r.rows.map((x) => ({ id: Number(x.id), username: x.username, name: x.name || x.username, role: x.role, hasPw: !!x.pass_hash, lastSeen: x.last_seen == null ? null : Number(x.last_seen) })));
}));
app.post('/api/admin/accounts', needAdmin, needOwner, ah(async (req, res) => {
  const un = String((req.body && req.body.username) || '').trim().toLowerCase();
  if (!USER_RE.test(un)) return res.status(400).json({ error: 'Benutzername: 3–24 Zeichen, nur a–z, 0–9, Punkt, Strich, Unterstrich.' });
  try { await db.execute({ sql: "INSERT INTO admins(username,name,role,created_at) VALUES(?,?,'admin',?)", args: [un, un, Date.now()] }); }
  catch (e) { return res.status(409).json({ error: 'Diesen Benutzernamen gibt es schon.' }); }
  await audit(req, 'admin_new', '@' + un, '');
  res.json({ ok: true });
}));
app.post('/api/admin/accounts/:id/reset', needAdmin, needOwner, ah(async (req, res) => {
  const id = Number(req.params.id);
  if (id === Number(req.admin.id)) return res.status(400).json({ error: 'Das eigene Passwort änderst du unter Profil.' });
  const t = (await db.execute({ sql: "SELECT username FROM admins WHERE id=? AND role<>'owner'", args: [id] })).rows[0];
  await db.execute({ sql: "UPDATE admins SET pass_hash='' WHERE id=? AND role<>'owner'", args: [id] });
  if (t) await audit(req, 'admin_reset', '@' + t.username, '');
  res.json({ ok: true });
}));
app.post('/api/admin/accounts/:id/delete', needAdmin, needOwner, ah(async (req, res) => {
  const id = Number(req.params.id);
  if (id === Number(req.admin.id)) return res.status(400).json({ error: 'Du kannst dich nicht selbst löschen.' });
  const t = (await db.execute({ sql: "SELECT username FROM admins WHERE id=? AND role<>'owner'", args: [id] })).rows[0];
  await db.execute({ sql: "DELETE FROM admins WHERE id=? AND role<>'owner'", args: [id] });
  if (t) await audit(req, 'admin_del', '@' + t.username, '');
  res.json({ ok: true });
}));

/* ---- Uno (Admin-Minispiel, live per Abfrage) ---- */
const UCOL = ['r', 'y', 'g', 'b'], UNAME = { r: 'Rot', y: 'Gelb', g: 'Grün', b: 'Blau' };
const ushuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };
function newDeck() {
  const d = []; let n = 0; const add = (c, v) => d.push({ id: ++n, c, v });
  UCOL.forEach((c) => { add(c, '0'); for (let i = 1; i <= 9; i++) { add(c, String(i)); add(c, String(i)); } ['S', 'R', 'D2'].forEach((v) => { add(c, v); add(c, v); }); });
  for (let i = 0; i < 4; i++) { add('k', 'W'); add('k', 'W4'); }
  return ushuffle(d);
}
const G = { v: 1, status: 'lobby', round: 0, host: null, players: [], draw: [], disc: [], turn: 0, dir: 1, color: 'r', drawn: null, winner: null, log: [] };
const gbump = () => { G.v++; };
const gsay = (t) => { G.log.push(t); if (G.log.length > 8) G.log.shift(); };
const clabel = (c) => (c.c === 'k' ? (c.v === 'W4' ? '+4 Farbwahl' : 'Farbwahl') : UNAME[c.c] + ' ' + ({ S: 'Aussetzen', R: 'Richtungswechsel', D2: '+2' }[c.v] || c.v));
const gtop = () => G.disc[G.disc.length - 1];
const gplayable = (c) => c.c === 'k' || c.c === G.color || c.v === gtop().v;
function gdrawN(p, n) {
  for (let i = 0; i < n; i++) {
    if (!G.draw.length) { const t = G.disc.pop(); G.draw = ushuffle(G.disc); G.disc = [t]; }
    if (!G.draw.length) return;
    p.hand.push(G.draw.pop());
  }
}
function gnext(steps) { const n = G.players.length; G.turn = (((G.turn + G.dir * steps) % n) + n) % n; G.drawn = null; }
function gdeal() {
  G.draw = newDeck(); G.disc = []; G.dir = 1; G.drawn = null; G.winner = null; G.log = []; G.round++;
  G.players.forEach((p) => { p.hand = []; p.uno = false; gdrawN(p, 7); });
  let c = G.draw.pop();
  while (c.c === 'k' || isNaN(Number(c.v))) { G.draw.unshift(c); c = G.draw.pop(); }
  G.disc = [c]; G.color = c.c; G.turn = crypto.randomInt(G.players.length); G.status = 'playing';
  gsay('Runde ' + G.round + ' startet. ' + G.players[G.turn].name + ' beginnt.');
}
function greset() { G.status = 'lobby'; G.draw = []; G.disc = []; G.winner = null; G.drawn = null; G.log = []; G.players.forEach((p) => { p.hand = []; p.uno = false; }); }
function gleave(id) {
  const i = G.players.findIndex((p) => p.id === id);
  if (i < 0) return;
  const p = G.players[i];
  G.players.splice(i, 1);
  if (G.host === id) G.host = G.players.length ? G.players[0].id : null;
  if (G.status === 'playing') {
    G.draw.unshift(...p.hand);
    gsay(p.name + ' hat das Spiel verlassen.');
    if (G.players.length < 2) { G.status = 'ended'; G.winner = G.players.length ? G.players[0].id : null; return; }
    if (i < G.turn) G.turn--;
    if (G.turn >= G.players.length) G.turn = 0;
    G.drawn = null;
  } else if (!G.players.length) greset();
}
function gplay(p, cardId, color) {
  const i = p.hand.findIndex((c) => c.id === cardId);
  if (i < 0) return 'Karte nicht gefunden.';
  const c = p.hand[i];
  if (G.drawn && G.drawn !== c.id) return 'Du darfst nur die gezogene Karte legen oder passen.';
  if (!gplayable(c)) return 'Die Karte passt nicht.';
  if (c.c === 'k' && !UCOL.includes(color)) return 'Bitte eine Farbe wählen.';
  p.hand.splice(i, 1); G.disc.push(c); G.color = c.c === 'k' ? color : c.c;
  gsay(p.name + ' legt ' + clabel(c) + (c.c === 'k' ? ' → ' + UNAME[color] : ''));
  if (!p.hand.length) { G.status = 'ended'; G.winner = p.id; gsay(p.name + ' hat gewonnen!'); return null; }
  if (p.hand.length === 1 && !p.uno) { gdrawN(p, 2); gsay(p.name + ' hat UNO vergessen: +2 Karten'); }
  if (p.hand.length > 1) p.uno = false;
  const n = G.players.length; let steps = 1;
  if (c.v === 'R') { if (n === 2) steps = 2; else G.dir *= -1; }
  if (c.v === 'S') steps = 2;
  if (c.v === 'D2' || c.v === 'W4') {
    const nx = G.players[(((G.turn + G.dir) % n) + n) % n];
    gdrawN(nx, c.v === 'D2' ? 2 : 4); nx.uno = false; steps = 2;
    gsay(nx.name + ' zieht ' + (c.v === 'D2' ? 2 : 4) + ' und setzt aus');
  }
  gnext(steps);
  return null;
}
function gAction(a, id, isOwner, b, name) {
  const me = G.players.find((p) => p.id === id);
  const isHost = G.host === id || isOwner;
  if (a === 'join') {
    if (me) return null;
    if (G.status !== 'lobby') return 'Das Spiel läuft schon. Warte auf die nächste Runde.';
    if (G.players.length >= 6) return 'Der Tisch ist voll (6 Plätze).';
    G.players.push({ id, name, hand: [], uno: false }); if (!G.host) G.host = id;
  } else if (a === 'leave') { gleave(id); }
  else if (a === 'start') {
    if (!isHost) return 'Nur der Gastgeber kann starten.';
    if (G.status === 'playing') return 'Das Spiel läuft schon.';
    if (G.status === 'ended') greset();
    if (G.players.length < 2) return 'Zum Starten braucht ihr mindestens 2 Spieler.';
    gdeal();
  } else if (a === 'reset') {
    if (!isHost) return 'Nur der Gastgeber darf den Tisch zurücksetzen.';
    greset();
  } else if (a === 'skip') {
    if (!isHost || G.status !== 'playing') return 'Das geht jetzt nicht.';
    gsay(G.players[G.turn].name + ' wurde übersprungen.'); gnext(1);
  } else {
    if (G.status !== 'playing') return 'Es läuft kein Spiel.';
    if (!me) return 'Du sitzt nicht am Tisch.';
    if (a === 'uno') {
      if (me.hand.length > 2) return 'UNO geht erst bei 2 oder weniger Karten.';
      me.uno = true; gsay(me.name + ' ruft UNO!');
    } else {
      if (G.players[G.turn] !== me) return 'Du bist nicht dran.';
      if (a === 'play') { const e = gplay(me, Number(b.card), String(b.color || '')); if (e) return e; }
      else if (a === 'draw') {
        if (G.drawn) return 'Du hast schon gezogen.';
        gdrawN(me, 1); const c = me.hand[me.hand.length - 1];
        if (!c) return 'Der Stapel ist leer.';
        me.uno = false; gsay(me.name + ' zieht eine Karte');
        if (gplayable(c)) G.drawn = c.id; else gnext(1);
      } else if (a === 'pass') {
        if (!G.drawn) return 'Zuerst eine Karte ziehen.';
        gnext(1);
      } else return 'Unbekannte Aktion.';
    }
  }
  gbump();
  return null;
}
const infoCache = new Map();
async function adminInfo(ids) {
  const now = Date.now(), need = ids.filter((id) => !(infoCache.get(id) && now - infoCache.get(id).t < 60000));
  if (need.length) {
    const r = await db.execute({ sql: "SELECT id,username,name,style,color,(avatar<>'') AS hasav FROM admins WHERE id IN (" + need.map(() => '?').join(',') + ')', args: need });
    r.rows.forEach((x) => infoCache.set(Number(x.id), { t: now, d: { name: x.name || x.username, style: x.style, color: x.color, hasAvatar: !!Number(x.hasav) } }));
  }
  return (id) => (infoCache.get(id) ? infoCache.get(id).d : { name: '?', style: 'plain', color: '#ff1744', hasAvatar: false });
}
async function gameView(adm) {
  const meId = Number(adm.id), info = await adminInfo(G.players.map((p) => p.id));
  const mine = G.players.find((p) => p.id === meId), ord = { r: 0, y: 1, g: 2, b: 3, k: 4 }, now = Date.now();
  const hand = mine ? mine.hand.slice().sort((a, b) => ord[a.c] - ord[b.c] || String(a.v).localeCompare(String(b.v))).map((c) => ({ id: c.id, c: c.c, v: c.v })) : [];
  const t = gtop(), cur = G.status === 'playing' ? G.players[G.turn] : null;
  return {
    status: G.status, round: G.round, host: G.host, meId, seated: !!mine, isHost: G.host === meId || adm.role === 'owner',
    turn: cur ? cur.id : null, dir: G.dir, color: G.color, top: t && G.status !== 'lobby' ? { id: t.id, c: t.c, v: t.v } : null, drawLeft: G.draw.length,
    drawn: mine && cur === mine && G.drawn ? G.drawn : null, winner: G.winner, log: G.log.slice(-4), hand,
    players: G.players.map((p) => Object.assign({ id: p.id, count: p.hand.length, uno: p.uno, online: now - (memOn.get('a' + p.id) || 0) < ONLINE_MS * 2 }, info(p.id)))
  };
}
app.get('/api/admin/game', needAdmin, ah(async (req, res) => { res.json(await gameView(req.admin)); }));
app.post('/api/admin/game/:a', needAdmin, limit('game', 400, 60 * 1000), ah(async (req, res) => {
  const err = gAction(String(req.params.a), Number(req.admin.id), req.admin.role === 'owner', req.body || {}, req.admin.name || req.admin.username);
  if (err) return res.status(400).json({ error: err });
  res.json(await gameView(req.admin));
}));

/* ---- Blackjack (Admin-Minispiel, mehrere Spieler gegen die Bank) ---- */
const BJS = [['h', 'r'], ['d', 'y'], ['c', 'g'], ['s', 'b']], BJR = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'], BJCHIPS = [10, 50, 100, 250, 500];
function bjDeck() { const d = []; let n = 0; for (let k = 0; k < 2; k++) BJS.forEach((s) => BJR.forEach((v) => d.push({ id: ++n, c: s[1], s: s[0], v }))); return ushuffle(d); }
function bjVal(h) {
  let t = 0, a = 0;
  h.forEach((c) => { if (c.v === 'A') { a++; t += 11; } else if (c.v === '10' || 'JQK'.includes(c.v)) t += 10; else t += Number(c.v); });
  while (t > 21 && a) { t -= 10; a--; }
  return { t, soft: a > 0 };
}
const B = { v: 1, status: 'lobby', round: 0, host: null, players: [], dealer: [], deck: [], turn: -1, log: [] };
const bsay = (t) => { B.log.push(t); if (B.log.length > 8) B.log.shift(); };
const bjPull = () => { if (!B.deck.length) B.deck = bjDeck(); return B.deck.pop(); };
function bjAdvance() {
  for (let i = B.turn + 1; i < B.players.length; i++) if (B.players[i].state === 'play') { B.turn = i; return; }
  bjDealer();
}
function bjDealer() {
  B.turn = -1;
  if (B.players.some((p) => p.state === 'stand')) while (bjVal(B.dealer).t < 17) B.dealer.push(bjPull());
  const dv = bjVal(B.dealer).t, dbj = B.dealer.length === 2 && dv === 21;
  B.players.forEach((p) => {
    if (!p.bet) return;
    const pv = bjVal(p.hand).t; let res = 'lose', pay = 0;
    if (p.state === 'bj') { if (dbj) { res = 'push'; pay = p.bet; } else { res = 'bj'; pay = Math.floor(p.bet * 2.5); } }
    else if (p.state === 'bust') res = 'bust';
    else if (dbj) res = 'lose';
    else if (dv > 21 || pv > dv) { res = 'win'; pay = p.bet * 2; }
    else if (pv === dv) { res = 'push'; pay = p.bet; }
    p.chips += pay; p.delta = pay - p.bet; p.res = res;
  });
  B.status = 'result';
  bsay('Die Bank hat ' + dv + (dv > 21 ? ' (Bust)' : ''));
}
function bjDeal() {
  if (B.deck.length < 40) B.deck = bjDeck();
  B.dealer = []; B.round++; B.log = [];
  B.players.forEach((p) => { p.hand = []; p.res = null; p.delta = 0; p.state = 'wait'; if (p.bet > 0) { p.chips -= p.bet; p.state = 'play'; } });
  for (let k = 0; k < 2; k++) { B.players.forEach((p) => { if (p.state === 'play') p.hand.push(bjPull()); }); B.dealer.push(bjPull()); }
  B.players.forEach((p) => { if (p.state === 'play' && bjVal(p.hand).t === 21) p.state = 'bj'; });
  B.status = 'play'; B.turn = -1;
  bsay('Runde ' + B.round + ': Karten sind verteilt.');
  if (bjVal(B.dealer).t === 21) { bsay('Die Bank hat Blackjack.'); bjDealer(); return; }
  bjAdvance();
}
function bjReset() { B.status = 'lobby'; B.dealer = []; B.turn = -1; B.log = []; B.players.forEach((p) => { p.chips = 1000; p.bet = 0; p.hand = []; p.state = 'wait'; p.res = null; p.delta = 0; }); }
function bjLeave(id) {
  const i = B.players.findIndex((p) => p.id === id);
  if (i < 0) return;
  B.players.splice(i, 1);
  if (B.host === id) B.host = B.players.length ? B.players[0].id : null;
  if (!B.players.length) { bjReset(); return; }
  if (B.status === 'play') { const was = B.turn === i; if (i < B.turn) B.turn--; if (was) { B.turn = i - 1; bjAdvance(); } }
  else if (B.status === 'bet' && B.players.every((p) => p.bet > 0)) bjDeal();
}
function bjAction(a, id, isOwner, b, name) {
  const me = B.players.find((p) => p.id === id), isHost = B.host === id || isOwner;
  const needHost = () => (isHost ? null : 'Nur der Gastgeber darf das.');
  let e;
  if (a === 'join') {
    if (me) return null;
    if (B.players.length >= 6) return 'Der Tisch ist voll (6 Plätze).';
    B.players.push({ id, name, chips: 1000, bet: 0, hand: [], state: 'wait', res: null, delta: 0 }); if (!B.host) B.host = id;
  } else if (a === 'leave') bjLeave(id);
  else if (a === 'start') {
    if ((e = needHost())) return e;
    if (B.status !== 'lobby') return 'Es läuft schon.';
    if (!B.players.length) return 'Setz dich zuerst an den Tisch.';
    B.status = 'bet'; B.players.forEach((p) => { p.bet = 0; });
  } else if (a === 'reset') { if ((e = needHost())) return e; bjReset(); }
  else if (a === 'next') {
    if ((e = needHost())) return e;
    if (B.status !== 'result') return 'Die Runde läuft noch.';
    B.dealer = []; B.log = [];
    B.players.forEach((p) => { p.bet = 0; p.hand = []; p.state = 'wait'; p.res = null; p.delta = 0; if (p.chips < 10) { p.chips = 1000; bsay(p.name + ' bekommt neue Chips.'); } });
    B.status = 'bet';
  } else if (a === 'deal') {
    if ((e = needHost())) return e;
    if (B.status !== 'bet') return 'Gerade wird nicht gesetzt.';
    if (!B.players.some((p) => p.bet > 0)) return 'Mindestens ein Spieler muss einen Einsatz setzen.';
    bjDeal();
  } else if (a === 'bet' || a === 'clear') {
    if (!me) return 'Du sitzt nicht am Tisch.';
    if (B.status !== 'bet') return 'Gerade kann nicht gesetzt werden.';
    if (a === 'clear') me.bet = 0;
    else {
      const amt = Number(b.amount);
      if (!BJCHIPS.includes(amt)) return 'Ungültiger Einsatz.';
      if (amt > me.chips) return 'Du hast nicht genug Chips.';
      me.bet = amt;
      if (B.players.every((p) => p.bet > 0)) bjDeal();
    }
  } else if (a === 'skip') {
    if ((e = needHost())) return e;
    if (B.status !== 'play' || B.turn < 0) return 'Das geht jetzt nicht.';
    B.players[B.turn].state = 'stand'; bsay(B.players[B.turn].name + ' wurde übersprungen.'); bjAdvance();
  } else if (a === 'hit' || a === 'stand' || a === 'double') {
    if (B.status !== 'play' || !me || B.players[B.turn] !== me) return 'Du bist nicht dran.';
    if (a === 'stand') { me.state = 'stand'; bsay(me.name + ' hält.'); }
    else if (a === 'hit') {
      me.hand.push(bjPull()); const v = bjVal(me.hand).t;
      bsay(me.name + ' zieht eine Karte (' + v + ')');
      if (v > 21) me.state = 'bust'; else if (v === 21) me.state = 'stand'; else { B.v++; return null; }
    } else {
      if (me.hand.length !== 2) return 'Verdoppeln geht nur mit den ersten 2 Karten.';
      if (me.chips < me.bet) return 'Zu wenig Chips zum Verdoppeln.';
      me.chips -= me.bet; me.bet *= 2; me.hand.push(bjPull());
      me.state = bjVal(me.hand).t > 21 ? 'bust' : 'stand'; bsay(me.name + ' verdoppelt.');
    }
    bjAdvance();
  } else return 'Unbekannte Aktion.';
  B.v++;
  return null;
}
async function bjView(adm) {
  const meId = Number(adm.id), info = await adminInfo(B.players.map((p) => p.id)), now = Date.now();
  const mine = B.players.find((p) => p.id === meId), cur = B.status === 'play' && B.turn >= 0 ? B.players[B.turn] : null, hide = B.status === 'play';
  const cd = (c) => ({ id: c.id, c: c.c, s: c.s, v: c.v });
  return {
    status: B.status, round: B.round, host: B.host, meId, seated: !!mine, isHost: B.host === meId || adm.role === 'owner',
    turn: cur ? cur.id : null, chips: BJCHIPS, log: B.log.slice(-4),
    dealer: B.dealer.map((c, i) => (hide && i === 1 ? { hidden: true } : cd(c))),
    dealerTotal: B.dealer.length ? (hide ? bjVal([B.dealer[0]]).t : bjVal(B.dealer).t) : null,
    canDouble: !!(mine && cur === mine && mine.hand.length === 2 && mine.chips >= mine.bet),
    players: B.players.map((p) => Object.assign({ id: p.id, chips: p.chips, bet: p.bet, state: p.state, res: p.res, delta: p.delta, total: p.hand.length ? bjVal(p.hand).t : 0, hand: p.hand.map(cd), online: now - (memOn.get('a' + p.id) || 0) < ONLINE_MS * 2 }, info(p.id)))
  };
}
app.get('/api/admin/bj', needAdmin, ah(async (req, res) => { res.json(await bjView(req.admin)); }));
app.post('/api/admin/bj/:a', needAdmin, limit('bj', 400, 60 * 1000), ah(async (req, res) => {
  const err = bjAction(String(req.params.a), Number(req.admin.id), req.admin.role === 'owner', req.body || {}, req.admin.name || req.admin.username);
  if (err) return res.status(400).json({ error: err });
  res.json(await bjView(req.admin));
}));


const _idx = path.join(__dirname, 'public', 'index.html');
console.log('Ordner:', __dirname, '| public/index.html vorhanden:', require('fs').existsSync(_idx));
app.get('/', (req, res) => require('fs').existsSync(_idx) ? res.sendFile(_idx) : res.status(500).type('text').send('Server läuft, aber public/index.html fehlt in ' + __dirname + '. Bitte den Ordner "public" ins Repository hochladen.'));
app.get("/sw.js", (req, res) => res.set("Cache-Control", "no-cache").type("js").sendFile(path.join(__dirname, "public", "sw.js")));
app.use(express.static(path.join(__dirname, 'public')));
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));

initDb().then(() => app.listen(PORT, () => console.log('Läuft auf Port ' + PORT))).catch((e) => { console.error('Datenbank-Fehler:', e.message); process.exit(1); });
