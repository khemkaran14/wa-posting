'use strict';
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { db, tx, now, getSetting, setSetting, allSettings } = require('./db');
const { readXlsx } = require('./xlsx');
const { rowsToContacts, cleanTags, tagsToDb, tagsFromDb, toCSV, normalizePhone } = require('./util');
const wa = require('./whatsapp');
const worker = require('./worker');

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(express.json({ limit: '30mb', verify: (req, _res, buf) => { req.rawBody = buf; } }));

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  next();
});

// =====================================================================
// Auth (single admin, password hashed with scrypt, signed cookie)
// =====================================================================
const SESSION_DAYS = 14;
const secret = () => getSetting('session_secret');
const sign = v => crypto.createHmac('sha256', secret()).update(v).digest('hex');

function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(pw, salt, 64).toString('hex');
}
function checkPassword(pw) {
  if (process.env.ADMIN_PASSWORD) {
    const a = Buffer.from(sign(pw)), b = Buffer.from(sign(process.env.ADMIN_PASSWORD));
    return crypto.timingSafeEqual(a, b);
  }
  const stored = getSetting('password_hash');
  if (!stored) return false;
  const [salt, hash] = stored.split(':');
  const test = crypto.scryptSync(pw, salt, 64);
  return crypto.timingSafeEqual(test, Buffer.from(hash, 'hex'));
}
const setupNeeded = () => !process.env.ADMIN_PASSWORD && !getSetting('password_hash');

function readCookie(req, name) {
  const m = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(name + '='));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : null;
}
function isLoggedIn(req) {
  const c = readCookie(req, 'wap_sid');
  if (!c) return false;
  const [exp, ver, sig] = c.split('.');
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  if (ver !== (getSetting('session_version') || '1')) return false;
  const expected = sign(exp + '.' + ver);
  return sig.length === expected.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
}
function startSession(req, res) {
  const exp = String(Date.now() + SESSION_DAYS * 86400000);
  const ver = getSetting('session_version') || '1';
  res.setHeader('Set-Cookie', `wap_sid=${exp}.${ver}.${sign(exp + '.' + ver)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${req.secure ? '; Secure' : ''}`);
}

const attempts = new Map();
function throttle(req, res) {
  const key = req.ip;
  const a = attempts.get(key) || { n: 0, reset: Date.now() + 15 * 60000 };
  if (Date.now() > a.reset) { a.n = 0; a.reset = Date.now() + 15 * 60000; }
  a.n++; attempts.set(key, a);
  if (a.n > 10) { res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' }); return true; }
  return false;
}

app.get('/api/auth/state', (req, res) => res.json({ setupNeeded: setupNeeded(), loggedIn: isLoggedIn(req) }));
app.post('/api/auth/setup', (req, res) => {
  if (!setupNeeded()) return res.status(400).json({ error: 'Already set up' });
  const pw = String(req.body.password || '');
  if (pw.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
  setSetting('password_hash', hashPassword(pw));
  startSession(req, res);
  res.json({ ok: true });
});
app.post('/api/auth/login', (req, res) => {
  if (throttle(req, res)) return;
  if (!checkPassword(String(req.body.password || ''))) return res.status(401).json({ error: 'Wrong password' });
  attempts.delete(req.ip);
  startSession(req, res);
  res.json({ ok: true });
});
app.post('/api/auth/logout', (req, res) => {
  res.setHeader('Set-Cookie', 'wap_sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  res.json({ ok: true });
});

// Everything below /api needs login. Mutating calls must be JSON (blocks cross-site form posts).
app.use('/api', (req, res, next) => {
  if (!isLoggedIn(req)) return res.status(401).json({ error: 'Not logged in' });
  if (!['GET', 'HEAD', 'DELETE'].includes(req.method) && !req.is('application/json'))
    return res.status(415).json({ error: 'JSON required' });
  next();
});

const ah = fn => (req, res) => Promise.resolve().then(() => fn(req, res)).catch(e => {
  if (!e.status && !(e instanceof wa.WAError) && !/required|invalid|not found|choose|no contacts|template|nothing|already|password|empty|pause/i.test(e.message)) console.error(e);
  res.status(e.status || 400).json({ error: e.message || 'Error' });
});

// =====================================================================
// Settings
// =====================================================================
const SECRET_KEYS = ['access_token', 'app_secret'];
const mask = v => (v ? v.slice(0, 4) + '•'.repeat(8) + v.slice(-4) : '');

app.get('/api/settings', (req, res) => {
  const s = allSettings();
  for (const k of SECRET_KEYS) { s[k + '_set'] = !!s[k]; s[k] = mask(s[k]); }
  s.webhook_url = `${req.protocol}://${req.get('host')}/webhook`;
  res.json(s);
});
app.post('/api/settings', ah((req, res) => {
  const editable = ['phone_number_id', 'access_token', 'waba_id', 'app_id', 'app_secret', 'verify_token', 'api_version',
    'default_country_code', 'send_rate', 'daily_limit', 'fallback_name', 'optout_keywords', 'optin_keywords'];
  for (const k of editable) {
    if (!(k in req.body)) continue;
    let v = String(req.body[k] ?? '').trim();
    if (SECRET_KEYS.includes(k) && v.includes('•')) continue; // unchanged masked value
    if (k === 'default_country_code') v = v.replace(/\D/g, '');
    if (k === 'send_rate') v = String(Math.max(1, Math.min(80, parseInt(v, 10) || 20)));
    if (k === 'daily_limit') v = String(Math.max(0, parseInt(v, 10) || 0));
    setSetting(k, v);
  }
  res.json({ ok: true });
}));
app.post('/api/settings/test', ah(async (req, res) => {
  const info = await wa.phoneInfo();
  let templates = null;
  try { templates = (await wa.listTemplates()).length; } catch (e) { templates = 'Error: ' + e.message; }
  res.json({ ok: true, info, templates });
}));
app.post('/api/settings/password', ah((req, res) => {
  if (process.env.ADMIN_PASSWORD) throw new Error('Password is set by ADMIN_PASSWORD in the server .env file');
  if (!checkPassword(String(req.body.current || ''))) throw new Error('Current password is wrong');
  const pw = String(req.body.password || '');
  if (pw.length < 8) throw new Error('New password must be at least 8 characters');
  setSetting('password_hash', hashPassword(pw));
  setSetting('session_version', String(Number(getSetting('session_version') || '1') + 1)); // log out other sessions
  startSession(req, res);
  res.json({ ok: true });
}));

// =====================================================================
// Dashboard
// =====================================================================
app.get('/api/stats', (req, res) => {
  const since = new Date(Date.now() - 86400000).toISOString();
  const c = db.prepare('SELECT COUNT(*) total, SUM(opted_out) optedOut FROM contacts').get();
  const m24 = db.prepare(`SELECT
      SUM(status IN ('sent','delivered','read') AND sent_at >= ?) sent,
      SUM(status IN ('delivered','read')) delivered,
      SUM(status = 'read') read,
      SUM(status = 'failed') failed
    FROM messages WHERE sent_at >= ? OR (status='failed' AND updated_at >= ?)`).get(since, since, since);
  const all = db.prepare(`SELECT COUNT(*) total, SUM(status IN ('sent','delivered','read')) sent,
      SUM(status IN ('delivered','read')) delivered, SUM(status='read') read, SUM(status='failed') failed FROM messages`).get();
  const running = db.prepare("SELECT COUNT(*) n FROM campaigns WHERE status IN ('running','scheduled')").get().n;
  const queued = db.prepare("SELECT COUNT(*) n FROM messages m JOIN campaigns c ON c.id=m.campaign_id WHERE m.status='queued' AND c.status IN ('running','scheduled')").get().n;
  const unreadReplies = db.prepare("SELECT COUNT(*) n FROM chats WHERE direction='in' AND created_at >= ?").get(since).n;
  res.json({
    contacts: c.total || 0, optedOut: c.optedOut || 0,
    last24h: { sent: m24.sent || 0, delivered: m24.delivered || 0, read: m24.read || 0, failed: m24.failed || 0 },
    allTime: { sent: all.sent || 0, delivered: all.delivered || 0, read: all.read || 0, failed: all.failed || 0 },
    activeCampaigns: running, queued, repliesLast24h: unreadReplies,
    worker: { ...worker.state, dailyLimit: Number(getSetting('daily_limit')) || 0, sendRate: Number(getSetting('send_rate')) },
    fallbackName: getSetting('fallback_name'),
    configured: !!(getSetting('access_token') && getSetting('phone_number_id') && getSetting('waba_id')),
  });
});

// =====================================================================
// Contacts
// =====================================================================
function contactFilter(q, tag, status) {
  const where = [], args = [];
  if (q) { where.push('(phone LIKE ? OR name LIKE ? OR fields LIKE ?)'); args.push(`%${q}%`, `%${q}%`, `%${q}%`); }
  if (tag) { where.push('tags LIKE ?'); args.push(`%,${tag},%`); }
  if (status === 'opted_out') where.push('opted_out = 1');
  if (status === 'active') where.push('opted_out = 0');
  return { sql: where.length ? 'WHERE ' + where.join(' AND ') : '', args };
}
const contactOut = r => ({ ...r, tags: tagsFromDb(r.tags), fields: JSON.parse(r.fields || '{}') });

app.get('/api/contacts', (req, res) => {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1), size = 50;
  const f = contactFilter(req.query.q, req.query.tag, req.query.status);
  const total = db.prepare(`SELECT COUNT(*) n FROM contacts ${f.sql}`).get(...f.args).n;
  const rows = db.prepare(`SELECT * FROM contacts ${f.sql} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...f.args, size, (page - 1) * size);
  res.json({ total, page, pages: Math.max(1, Math.ceil(total / size)), rows: rows.map(contactOut) });
});

app.get('/api/tags', (req, res) => {
  const counts = {};
  for (const r of db.prepare("SELECT tags, opted_out FROM contacts WHERE tags <> ','").iterate()) {
    for (const t of tagsFromDb(r.tags)) { counts[t] = counts[t] || { tag: t, count: 0, active: 0 }; counts[t].count++; if (!r.opted_out) counts[t].active++; }
  }
  res.json(Object.values(counts).sort((a, b) => a.tag.localeCompare(b.tag)));
});

app.get('/api/contacts/fields', (req, res) => {
  const keys = new Set();
  for (const r of db.prepare("SELECT fields FROM contacts WHERE fields <> '{}' LIMIT 2000").iterate())
    Object.keys(JSON.parse(r.fields)).forEach(k => keys.add(k));
  res.json(['name', 'first_name', 'phone', ...keys]);
});

function upsertContacts(list, tags, overwriteNames = true) {
  const get = db.prepare('SELECT * FROM contacts WHERE phone = ?');
  const ins = db.prepare('INSERT INTO contacts(phone, name, tags, fields, created_at, updated_at) VALUES(?,?,?,?,?,?)');
  const upd = db.prepare('UPDATE contacts SET name=?, tags=?, fields=?, updated_at=? WHERE id=?');
  let added = 0, updated = 0;
  const t = now();
  tx(() => {
    for (const c of list) {
      const ex = get.get(c.phone);
      if (!ex) { ins.run(c.phone, c.name || '', tagsToDb(tags), JSON.stringify(c.fields || {}), t, t); added++; }
      else {
        const name = c.name && (overwriteNames || !ex.name) ? c.name : ex.name;
        const fields = { ...JSON.parse(ex.fields || '{}'), ...(c.fields || {}) };
        upd.run(name, tagsToDb([...tagsFromDb(ex.tags), ...tags]), JSON.stringify(fields), t, ex.id);
        updated++;
      }
    }
  });
  return { added, updated };
}

app.post('/api/contacts/import', ah((req, res) => {
  const cc = req.body.country_code ?? getSetting('default_country_code');
  const tags = cleanTags(req.body.tags);
  let input = req.body.text || '';
  if (req.body.file_base64) {
    const buf = Buffer.from(String(req.body.file_base64), 'base64');
    if (/\.xlsx$/i.test(req.body.filename || '') || buf.subarray(0, 2).toString() === 'PK') input = readXlsx(buf);
    else if (/\.xls$/i.test(req.body.filename || '')) throw new Error('Old .xls files are not supported – open it in Excel and save as .xlsx or .csv');
    else input = buf.toString('utf8');
  }
  const { contacts, invalid, duplicates } = rowsToContacts(input, cc);
  if (!contacts.length) throw new Error(invalid.length ? `No valid numbers found (${invalid.length} invalid). Example: ${invalid[0]}` : 'Nothing to import');
  const r = upsertContacts(contacts, tags, true);
  res.json({ ...r, invalid: invalid.length, invalidSamples: invalid.slice(0, 20), duplicatesInFile: duplicates });
}));

app.post('/api/contacts', ah((req, res) => {
  const phone = normalizePhone(req.body.phone, getSetting('default_country_code'));
  if (!phone) throw new Error('Invalid phone number');
  const r = upsertContacts([{ phone, name: String(req.body.name || '').trim(), fields: {} }], cleanTags(req.body.tags));
  res.json(r);
}));

app.patch('/api/contacts/:id', ah((req, res) => {
  const ex = db.prepare('SELECT * FROM contacts WHERE id = ?').get(req.params.id);
  if (!ex) throw Object.assign(new Error('Not found'), { status: 404 });
  const b = req.body;
  db.prepare('UPDATE contacts SET name=?, tags=?, opted_out=?, updated_at=? WHERE id=?').run(
    b.name !== undefined ? String(b.name).trim() : ex.name,
    b.tags !== undefined ? tagsToDb(cleanTags(b.tags)) : ex.tags,
    b.opted_out !== undefined ? (b.opted_out ? 1 : 0) : ex.opted_out,
    now(), ex.id);
  res.json({ ok: true });
}));

app.post('/api/contacts/bulk', ah((req, res) => {
  const { action, ids, tag, filter } = req.body;
  let target;
  if (Array.isArray(ids) && ids.length) {
    target = { sql: `WHERE id IN (${ids.map(() => '?').join(',')})`, args: ids.map(Number) };
  } else if (filter) {
    target = contactFilter(filter.q, filter.tag, filter.status);
  } else throw new Error('Nothing selected');
  let n = 0;
  tx(() => {
    if (action === 'delete') n = Number(db.prepare(`DELETE FROM contacts ${target.sql}`).run(...target.args).changes);
    else if (action === 'optout' || action === 'optin')
      n = Number(db.prepare(`UPDATE contacts SET opted_out=?, updated_at=? ${target.sql}`).run(action === 'optout' ? 1 : 0, now(), ...target.args).changes);
    else if (action === 'add_tag' || action === 'remove_tag') {
      const tg = cleanTags(tag)[0];
      if (!tg) throw new Error('Tag required');
      const upd = db.prepare('UPDATE contacts SET tags=? WHERE id=?');
      for (const r of db.prepare(`SELECT id, tags FROM contacts ${target.sql}`).all(...target.args)) {
        const cur = tagsFromDb(r.tags);
        upd.run(tagsToDb(action === 'add_tag' ? [...cur, tg] : cur.filter(x => x !== tg)), r.id);
        n++;
      }
    } else throw new Error('Unknown action');
  });
  res.json({ ok: true, affected: n });
}));

app.get('/api/contacts/export', (req, res) => {
  const f = contactFilter(req.query.q, req.query.tag, req.query.status);
  const rows = db.prepare(`SELECT * FROM contacts ${f.sql} ORDER BY id`).all(...f.args).map(contactOut);
  const keys = [...new Set(rows.flatMap(r => Object.keys(r.fields)))];
  const csv = toCSV([['phone', 'name', 'tags', 'opted_out', 'created_at', ...keys],
    ...rows.map(r => [r.phone, r.name, r.tags.join(' '), r.opted_out ? 'yes' : 'no', r.created_at, ...keys.map(k => r.fields[k] ?? '')])]);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="contacts.csv"');
  res.send(csv);
});

// =====================================================================
// Templates
// =====================================================================
const tplOut = r => ({ ...r, components: JSON.parse(r.components || '[]'), info: wa.analyzeTemplate(r) });
app.get('/api/templates', (req, res) => {
  res.json(db.prepare('SELECT * FROM templates ORDER BY status = \'APPROVED\' DESC, name').all().map(tplOut));
});
app.post('/api/templates/sync', ah(async (req, res) => {
  const list = await wa.listTemplates();
  const t = now();
  tx(() => {
    db.prepare('DELETE FROM templates').run();
    const ins = db.prepare('INSERT INTO templates(id,name,language,category,status,parameter_format,components,synced_at) VALUES(?,?,?,?,?,?,?,?)');
    for (const x of list) ins.run(x.id, x.name, x.language, x.category || '', x.status || '', x.parameter_format || 'POSITIONAL', JSON.stringify(x.components || []), t);
  });
  res.json({ ok: true, count: list.length });
}));

const MEDIA_RULES = {
  'image/jpeg': { kind: 'IMAGE', max: 5 }, 'image/png': { kind: 'IMAGE', max: 5 },
  'video/mp4': { kind: 'VIDEO', max: 16 }, 'video/3gpp': { kind: 'VIDEO', max: 16 },
  'application/pdf': { kind: 'DOCUMENT', max: 20 },
};
function decodeUpload(body) {
  const mime = String(body.mime || '').toLowerCase();
  const rule = MEDIA_RULES[mime];
  if (!rule) throw new Error('Unsupported file type. Use JPG/PNG images, MP4 videos or PDF documents.');
  const buf = Buffer.from(String(body.data_base64 || ''), 'base64');
  if (!buf.length) throw new Error('Empty file');
  if (buf.length > rule.max * 1024 * 1024) throw new Error(`File is too large – WhatsApp allows up to ${rule.max} MB for this type`);
  const filename = String(body.filename || 'file').replace(/[^\w.\- ]+/g, '_').slice(0, 100);
  return { buf, mime, filename, kind: rule.kind };
}

// Upload a header image/video/PDF for a campaign (stored by WhatsApp; no public URL needed)
app.post('/api/media', ah(async (req, res) => {
  const f = decodeUpload(req.body);
  try {
    const id = await wa.uploadMedia(f.buf, f.mime, f.filename);
    res.json({ ok: true, id, kind: f.kind, filename: f.filename });
  } catch (e) { throw new Error(wa.friendly(e.code, e.message)); }
}));

// Create a template and submit it to Meta for approval
app.post('/api/templates', ah(async (req, res) => {
  const b = req.body;
  const name = String(b.name || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!/^[a-z0-9_]{1,512}$/.test(name)) throw new Error('Template name may only contain lowercase letters, numbers and underscores');
  const body = String(b.body || '').trim();
  if (!body) throw new Error('Message text is required');
  if (body.length > 1024) throw new Error('Message text must be 1024 characters or less');
  const vars = [...new Set([...body.matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map(m => Number(m[1])))].sort((x, y) => x - y);
  if (vars.some((v, i) => v !== i + 1)) throw new Error('Variables must be numbered {{1}}, {{2}}, {{3}}… without gaps');
  if (/^\s*\{\{/.test(body) || /\}\}\s*$/.test(body)) throw new Error('The message cannot start or end with a variable – add some text before/after it');
  const examples = (b.examples || []).map(x => String(x || '').trim());
  if (vars.length && (examples.length < vars.length || examples.slice(0, vars.length).some(x => !x)))
    throw new Error('Give an example value for every variable (Meta needs them to review the template)');

  const components = [];
  const header = b.header || { type: 'NONE' };
  if (header.type === 'TEXT') {
    const t = String(header.text || '').trim();
    if (!t) throw new Error('Header text is empty');
    if (t.length > 60) throw new Error('Header text must be 60 characters or less');
    if (/\{\{/.test(t)) throw new Error('Variables are not supported in the header here – put them in the message text');
    components.push({ type: 'HEADER', format: 'TEXT', text: t });
  } else if (['IMAGE', 'VIDEO', 'DOCUMENT'].includes(header.type)) {
    if (!getSetting('app_id')) throw new Error('To create templates with an image/video/document header, add your Meta App ID in Settings first');
    const f = decodeUpload(header.sample || {});
    if (f.kind !== header.type) throw new Error(`The sample file must be a ${header.type.toLowerCase()}`);
    let handle;
    try { handle = await wa.uploadSampleForTemplate(f.buf, f.mime, f.filename); }
    catch (e) { throw new Error('Could not upload the sample file: ' + wa.friendly(e.code, e.message)); }
    components.push({ type: 'HEADER', format: header.type, example: { header_handle: [handle] } });
  }
  const bodyComp = { type: 'BODY', text: body };
  if (vars.length) bodyComp.example = { body_text: [examples.slice(0, vars.length)] };
  components.push(bodyComp);
  const footer = String(b.footer || '').trim();
  if (footer) {
    if (footer.length > 60) throw new Error('Footer must be 60 characters or less');
    components.push({ type: 'FOOTER', text: footer });
  }
  const buttons = [];
  for (const btn of b.buttons || []) {
    const text = String(btn.text || '').trim();
    if (!text) continue;
    if (text.length > 25) throw new Error(`Button text "${text}" is longer than 25 characters`);
    if (btn.type === 'QUICK_REPLY') buttons.push({ type: 'QUICK_REPLY', text });
    else if (btn.type === 'URL') {
      let url = String(btn.url || '').trim();
      if (!/^https?:\/\/\S+$/i.test(url.replace('{{1}}', 'x'))) throw new Error(`Button "${text}": enter a full link starting with https://`);
      const o = { type: 'URL', text, url };
      if (url.includes('{{1}}')) {
        if (!url.endsWith('{{1}}')) throw new Error('A link variable {{1}} can only be at the end of the URL');
        if (!btn.example) throw new Error(`Button "${text}": give an example for the link ending`);
        o.example = [url.replace('{{1}}', String(btn.example).trim())];
      }
      buttons.push(o);
    } else if (btn.type === 'PHONE_NUMBER') {
      const phone = normalizePhone(btn.phone, getSetting('default_country_code'));
      if (!phone) throw new Error(`Button "${text}": invalid phone number`);
      buttons.push({ type: 'PHONE_NUMBER', text, phone_number: '+' + phone });
    } else if (btn.type === 'COPY_CODE') {
      const ex = String(btn.example || '').trim();
      if (!ex) throw new Error('Copy-code button: give an example code');
      buttons.push({ type: 'COPY_CODE', example: ex.slice(0, 15) });
    }
  }
  if (buttons.length > 10) throw new Error('Maximum 10 buttons');
  if (buttons.length) components.push({ type: 'BUTTONS', buttons });

  const category = ['MARKETING', 'UTILITY'].includes(b.category) ? b.category : 'MARKETING';
  const language = String(b.language || 'en').trim();
  let r;
  try { r = await wa.createTemplate({ name, language, category, components }); }
  catch (e) { throw new Error(wa.friendly(e.code, e.message)); }
  db.prepare('INSERT OR REPLACE INTO templates(id,name,language,category,status,parameter_format,components,synced_at) VALUES(?,?,?,?,?,?,?,?)')
    .run(r.id, name, language, r.category || category, r.status || 'PENDING', 'POSITIONAL', JSON.stringify(components), now());
  res.json({ ok: true, id: r.id, status: r.status || 'PENDING', name });
}));

app.delete('/api/templates/:id', ah(async (req, res) => {
  const t = db.prepare('SELECT * FROM templates WHERE id = ?').get(req.params.id);
  if (!t) throw Object.assign(new Error('Not found'), { status: 404 });
  try { await wa.deleteTemplate(t.name, t.id); }
  catch (e) { throw new Error(wa.friendly(e.code, e.message)); }
  db.prepare('DELETE FROM templates WHERE name = ?').run(t.name);
  res.json({ ok: true });
}));

// =====================================================================
// Campaigns
// =====================================================================
function audienceQuery(aud) {
  const where = ['opted_out = 0'], args = [];
  const inc = cleanTags(aud?.tags || []);
  const exc = cleanTags(aud?.exclude_tags || []);
  if (aud?.mode === 'tags') {
    if (!inc.length) throw new Error('Choose at least one tag');
    where.push('(' + inc.map(() => 'tags LIKE ?').join(' OR ') + ')');
    args.push(...inc.map(t => `%,${t},%`));
  }
  for (const t of exc) { where.push('tags NOT LIKE ?'); args.push(`%,${t},%`); }
  return { sql: 'WHERE ' + where.join(' AND '), args };
}

app.post('/api/campaigns/audience-count', ah((req, res) => {
  const q = audienceQuery(req.body.audience);
  res.json({ count: db.prepare(`SELECT COUNT(*) n FROM contacts ${q.sql}`).get(...q.args).n });
}));

function loadTemplate(id) {
  const tpl = db.prepare('SELECT * FROM templates WHERE id = ?').get(id);
  if (!tpl) throw new Error('Template not found – sync templates first');
  if (tpl.status !== 'APPROVED') throw new Error(`Template "${tpl.name}" is ${tpl.status}, only APPROVED templates can be sent`);
  return { id: tpl.id, name: tpl.name, language: tpl.language, category: tpl.category, parameter_format: tpl.parameter_format, components: JSON.parse(tpl.components) };
}

app.post('/api/test-send', ah(async (req, res) => {
  const tpl = loadTemplate(req.body.template_id);
  const errs = wa.validateConfig(tpl, req.body.config);
  if (errs.length) throw new Error(errs.join(' '));
  const phone = normalizePhone(req.body.phone, getSetting('default_country_code'));
  if (!phone) throw new Error('Invalid phone number');
  const contact = db.prepare('SELECT * FROM contacts WHERE phone = ?').get(phone) || { phone, name: '', fields: '{}' };
  const comps = wa.buildComponents(tpl, req.body.config, contact, getSetting('fallback_name'));
  try {
    const id = await wa.sendTemplate(phone, tpl.name, tpl.language, comps);
    res.json({ ok: true, id, phone });
  } catch (e) { throw new Error(wa.friendly(e.code, e.message)); }
}));

app.post('/api/campaigns', ah((req, res) => {
  const b = req.body;
  const name = String(b.name || '').trim();
  if (!name) throw new Error('Campaign name is required');
  const tpl = loadTemplate(b.template_id);
  const config = b.config || {};
  const errs = wa.validateConfig(tpl, config);
  if (errs.length) throw new Error(errs.join(' '));
  const q = audienceQuery(b.audience);
  const contacts = db.prepare(`SELECT id, phone FROM contacts ${q.sql} ORDER BY id`).all(...q.args);
  if (!contacts.length) throw new Error('No contacts match this audience');

  let status = 'running', scheduledAt = null;
  if (b.schedule_at) {
    const d = new Date(b.schedule_at);
    if (isNaN(d)) throw new Error('Invalid schedule time');
    if (d.getTime() > Date.now() + 30000) { status = 'scheduled'; scheduledAt = d.toISOString(); }
  }
  const t = now();
  const id = tx(() => {
    const r = db.prepare(`INSERT INTO campaigns(name, template_name, template_lang, template, config, audience, status, scheduled_at, created_at, started_at, total)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(name, tpl.name, tpl.language, JSON.stringify(tpl), JSON.stringify(config),
      JSON.stringify(b.audience || { mode: 'all' }), status, scheduledAt, t, status === 'running' ? t : null, contacts.length);
    const cid = Number(r.lastInsertRowid);
    const ins = db.prepare("INSERT INTO messages(campaign_id, contact_id, phone, status, updated_at) VALUES(?,?,?, 'queued', ?)");
    for (const c of contacts) ins.run(cid, c.id, c.phone, t);
    return cid;
  });
  res.json({ ok: true, id, total: contacts.length, status });
}));

function campaignCounts(id) {
  const counts = { queued: 0, sending: 0, sent: 0, delivered: 0, read: 0, failed: 0, skipped: 0, cancelled: 0 };
  for (const r of db.prepare('SELECT status, COUNT(*) n FROM messages WHERE campaign_id = ? GROUP BY status').all(id)) counts[r.status] = r.n;
  return counts;
}
const campaignOut = c => ({ ...c, template: undefined, template_id: JSON.parse(c.template).id, config: JSON.parse(c.config), audience: JSON.parse(c.audience), counts: campaignCounts(c.id) });

app.get('/api/campaigns', (req, res) => {
  res.json(db.prepare('SELECT * FROM campaigns ORDER BY id DESC LIMIT 200').all().map(campaignOut));
});
app.get('/api/campaigns/:id', ah((req, res) => {
  const c = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(req.params.id);
  if (!c) throw Object.assign(new Error('Not found'), { status: 404 });
  const out = campaignOut(c);
  out.templateInfo = wa.analyzeTemplate(JSON.parse(c.template));
  out.errors = db.prepare(`SELECT error, COUNT(*) n FROM messages WHERE campaign_id = ? AND status IN ('failed','skipped') GROUP BY error ORDER BY n DESC LIMIT 20`).all(c.id);
  const st = req.query.status;
  out.messages = db.prepare(`SELECT m.id, m.phone, m.status, m.error, m.sent_at, m.delivered_at, m.read_at, c.name
    FROM messages m LEFT JOIN contacts c ON c.id = m.contact_id WHERE m.campaign_id = ? ${st ? 'AND m.status = ?' : ''} ORDER BY m.updated_at DESC LIMIT 100`)
    .all(...(st ? [c.id, st] : [c.id]));
  res.json(out);
}));

app.post('/api/campaigns/:id/:action', ah((req, res) => {
  const id = Number(req.params.id);
  const c = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(id);
  if (!c) throw Object.assign(new Error('Not found'), { status: 404 });
  const t = now();
  switch (req.params.action) {
    case 'pause':
      db.prepare("UPDATE campaigns SET status='paused', note='Paused by you' WHERE id=? AND status IN ('running','scheduled')").run(id); break;
    case 'resume':
      db.prepare("UPDATE campaigns SET status='running', note=NULL, started_at=COALESCE(started_at, ?) WHERE id=? AND status IN ('paused','scheduled')").run(t, id); break;
    case 'cancel':
      tx(() => {
        db.prepare("UPDATE campaigns SET status='cancelled', finished_at=? WHERE id=? AND status NOT IN ('completed','cancelled')").run(t, id);
        db.prepare("UPDATE messages SET status='cancelled', updated_at=? WHERE campaign_id=? AND status='queued'").run(t, id);
      }); break;
    case 'retry-failed': {
      const n = tx(() => {
        const r = db.prepare(`UPDATE messages SET status='queued', attempts=0, next_attempt_at=NULL, error=NULL, updated_at=?
          WHERE campaign_id=? AND status='failed'`).run(t, id);
        if (Number(r.changes)) db.prepare("UPDATE campaigns SET status='running', note=NULL, finished_at=NULL WHERE id=?").run(id);
        return Number(r.changes);
      });
      return res.json({ ok: true, requeued: n });
    }
    default: throw new Error('Unknown action');
  }
  worker.invalidate(id);
  res.json({ ok: true });
}));

app.delete('/api/campaigns/:id', ah((req, res) => {
  const c = db.prepare('SELECT status FROM campaigns WHERE id = ?').get(req.params.id);
  if (c && c.status === 'running') throw new Error('Pause or cancel the campaign before deleting it');
  db.prepare('DELETE FROM campaigns WHERE id = ?').run(req.params.id);
  worker.invalidate(Number(req.params.id));
  res.json({ ok: true });
}));

app.get('/api/campaigns/:id/export', (req, res) => {
  const rows = db.prepare(`SELECT m.phone, c.name, m.status, m.error, m.sent_at, m.delivered_at, m.read_at
    FROM messages m LEFT JOIN contacts c ON c.id = m.contact_id WHERE m.campaign_id = ? ${req.query.status ? 'AND m.status = ?' : ''} ORDER BY m.id`)
    .all(...(req.query.status ? [req.params.id, req.query.status] : [req.params.id]));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="campaign-${Number(req.params.id)}${req.query.status ? '-' + req.query.status.replace(/\W/g, '') : ''}.csv"`);
  res.send(toCSV([['phone', 'name', 'status', 'error', 'sent_at', 'delivered_at', 'read_at'], ...rows.map(r => Object.values(r))]));
});

// =====================================================================
// Inbox (customer replies) – free-text replies only work within 24h of the customer's last message
// =====================================================================
app.get('/api/inbox', (req, res) => {
  const rows = db.prepare(`
    SELECT ch.phone, MAX(ch.id) last_id, SUM(ch.direction='in') incoming,
      (SELECT name FROM contacts WHERE phone = ch.phone) contact_name,
      (SELECT name FROM chats WHERE phone = ch.phone AND direction='in' AND name IS NOT NULL ORDER BY id DESC LIMIT 1) profile_name,
      (SELECT MAX(created_at) FROM chats WHERE phone = ch.phone AND direction='in') last_in
    FROM chats ch GROUP BY ch.phone ORDER BY last_id DESC LIMIT 300`).all();
  const last = db.prepare('SELECT body, direction, created_at FROM chats WHERE id = ?');
  res.json(rows.map(r => ({ ...r, last: last.get(r.last_id) })));
});
app.get('/api/inbox/:phone', (req, res) => {
  const msgs = db.prepare('SELECT * FROM chats WHERE phone = ? ORDER BY id DESC LIMIT 200').all(req.params.phone).reverse();
  const contact = db.prepare('SELECT * FROM contacts WHERE phone = ?').get(req.params.phone);
  res.json({ messages: msgs, contact: contact ? contactOut(contact) : null });
});
app.post('/api/inbox/:phone/reply', ah(async (req, res) => {
  const text = String(req.body.text || '').trim();
  if (!text) throw new Error('Message is empty');
  let id;
  try { id = await wa.sendText(req.params.phone, text); }
  catch (e) { throw new Error(wa.friendly(e.code, e.message)); }
  db.prepare("INSERT INTO chats(phone, direction, type, body, wa_id, status, created_at) VALUES(?, 'out', 'text', ?, ?, 'sent', ?)")
    .run(req.params.phone, text, id || null, now());
  res.json({ ok: true });
}));

// =====================================================================
// Meta webhook: delivery receipts + incoming messages + STOP opt-outs
// =====================================================================
app.get('/webhook', (req, res) => {
  if (req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === getSetting('verify_token'))
    return res.status(200).send(String(req.query['hub.challenge']));
  res.sendStatus(403);
});

const RANK = { queued: 0, sending: 1, sent: 2, delivered: 3, read: 4 };
function handleWebhook(body) {
  const kw = k => getSetting(k).split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
  for (const entry of body.entry || []) {
    for (const change of entry.changes || []) {
      const v = change.value || {};
      // delivery statuses
      for (const s of v.statuses || []) {
        const ts = s.timestamp ? new Date(Number(s.timestamp) * 1000).toISOString() : now();
        const m = db.prepare('SELECT id, status FROM messages WHERE wa_id = ?').get(s.id);
        if (m) {
          if (s.status === 'failed') {
            const er = s.errors?.[0] || {};
            db.prepare("UPDATE messages SET status='failed', error=?, updated_at=? WHERE id=?")
              .run(wa.friendly(er.code, er.error_data?.details || er.title || er.message), now(), m.id);
          } else if (RANK[s.status] > (RANK[m.status] ?? 99)) {
            if (s.status === 'delivered') db.prepare("UPDATE messages SET status='delivered', delivered_at=?, updated_at=? WHERE id=?").run(ts, now(), m.id);
            if (s.status === 'read') db.prepare("UPDATE messages SET status='read', read_at=?, delivered_at=COALESCE(delivered_at, ?), updated_at=? WHERE id=?").run(ts, ts, now(), m.id);
          }
        } else {
          db.prepare('UPDATE chats SET status = ? WHERE wa_id = ?').run(s.status, s.id);
        }
      }
      // incoming messages
      const profiles = Object.fromEntries((v.contacts || []).map(c => [c.wa_id, c.profile?.name]));
      for (const msg of v.messages || []) {
        const from = msg.from;
        let text = '';
        switch (msg.type) {
          case 'text': text = msg.text?.body; break;
          case 'button': text = msg.button?.text; break;
          case 'interactive': text = msg.interactive?.button_reply?.title || msg.interactive?.list_reply?.title; break;
          case 'reaction': text = `Reacted ${msg.reaction?.emoji || ''}`; break;
          default: text = msg[msg.type]?.caption || `[${msg.type}]`;
        }
        const ts = msg.timestamp ? new Date(Number(msg.timestamp) * 1000).toISOString() : now();
        db.prepare("INSERT OR IGNORE INTO chats(phone, name, direction, type, body, wa_id, created_at) VALUES(?,?, 'in', ?,?,?,?)")
          .run(from, profiles[from] || null, msg.type, text || '', msg.id, ts);
        const word = String(text || '').trim().toUpperCase();
        const t = now();
        if (kw('optout_keywords').includes(word)) {
          const r = db.prepare('UPDATE contacts SET opted_out=1, updated_at=? WHERE phone=?').run(t, from);
          if (!Number(r.changes)) db.prepare("INSERT INTO contacts(phone, name, tags, opted_out, created_at, updated_at) VALUES(?,?, ',', 1, ?, ?)").run(from, profiles[from] || '', t, t);
          db.prepare("UPDATE messages SET status='skipped', error='Contact opted out', updated_at=? WHERE phone=? AND status='queued'").run(t, from);
        } else if (kw('optin_keywords').includes(word)) {
          db.prepare('UPDATE contacts SET opted_out=0, updated_at=? WHERE phone=?').run(t, from);
        }
      }
    }
  }
}

app.post('/webhook', (req, res) => {
  const appSecret = getSetting('app_secret');
  if (appSecret) {
    const sig = req.get('x-hub-signature-256') || '';
    const expected = 'sha256=' + crypto.createHmac('sha256', appSecret).update(req.rawBody || '').digest('hex');
    if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return res.sendStatus(401);
  }
  res.sendStatus(200);
  try { handleWebhook(req.body || {}); } catch (e) { console.error('[webhook]', e); }
});

// =====================================================================
app.get('/healthz', (req, res) => res.json({ ok: true }));
app.use(express.static(path.join(__dirname, '..', 'public'), { index: 'index.html', maxAge: '1h' }));
app.get(/^\/(?!api|webhook).*/, (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'index.html')));

const PORT = Number(process.env.PORT) || 3000;
if (require.main === module) {
  worker.start();
  app.listen(PORT, () => console.log(`WhatsApp Bulk Portal running on http://localhost:${PORT}`));
}
module.exports = { app, handleWebhook };
