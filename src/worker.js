'use strict';
const { db, now, getSetting } = require('./db');
const wa = require('./whatsapp');

const state = {
  lastTick: null,
  pausedUntil: 0,          // global back-off after rate-limit errors
  dailyCapReached: false,
  sentLast24h: 0,
  lastError: null,
};
const consecutiveFails = new Map(); // campaignId -> count
const campaignCache = new Map();    // campaignId -> {tpl, config}

function campaignData(id) {
  let c = campaignCache.get(id);
  if (!c) {
    const row = db.prepare('SELECT template, config FROM campaigns WHERE id = ?').get(id);
    if (!row) return null;
    c = { tpl: JSON.parse(row.template), config: JSON.parse(row.config) };
    campaignCache.set(id, c);
  }
  return c;
}

function pauseCampaign(id, note) {
  // messages already in flight finish on their own; queued ones simply wait until "Resume"
  db.prepare("UPDATE campaigns SET status = 'paused', note = ? WHERE id = ? AND status = 'running'").run(note, id);
}

async function sendOne(m, fallback) {
  const t = now();
  if (m.opted_out) {
    db.prepare("UPDATE messages SET status='skipped', error='Contact opted out', updated_at=? WHERE id=?").run(t, m.id);
    return;
  }
  const c = campaignData(m.campaign_id);
  if (!c) return;
  try {
    const contact = { name: m.name, phone: m.phone, fields: m.fields };
    const comps = wa.buildComponents(c.tpl, c.config, contact, fallback);
    const waId = await wa.sendTemplate(m.phone, c.tpl.name, c.tpl.language, comps);
    db.prepare("UPDATE messages SET status='sent', wa_id=?, sent_at=?, attempts=attempts+1, error=NULL, updated_at=? WHERE id=? AND status='sending'")
      .run(waId || null, t, t, m.id);
    consecutiveFails.set(m.campaign_id, 0);
  } catch (e) {
    const code = e.code;
    const msg = wa.friendly(code, e.message);
    if (wa.FATAL.has(code)) {
      state.lastError = { at: t, message: msg };
      db.prepare("UPDATE messages SET status='queued', updated_at=? WHERE id=?").run(t, m.id);
      pauseCampaign(m.campaign_id, 'Paused automatically: ' + msg);
      return;
    }
    if (wa.RETRYABLE.has(code) || e.httpStatus >= 500 || e.httpStatus === 429) {
      if ([4, 80007, 130429].includes(code) || e.httpStatus === 429) { state.pausedUntil = Date.now() + 15000; state.lastError = { at: t, message: msg }; }
      if (m.attempts + 1 < 5) {
        const delay = Math.min(300, 10 * 2 ** m.attempts) * 1000;
        db.prepare("UPDATE messages SET status='queued', attempts=attempts+1, next_attempt_at=?, error=?, updated_at=? WHERE id=?")
          .run(new Date(Date.now() + delay).toISOString(), msg, t, m.id);
        return;
      }
    }
    db.prepare("UPDATE messages SET status='failed', attempts=attempts+1, error=?, updated_at=? WHERE id=?").run(msg, t, m.id);
    const n = (consecutiveFails.get(m.campaign_id) || 0) + 1;
    consecutiveFails.set(m.campaign_id, n);
    if (n >= 25) {
      consecutiveFails.set(m.campaign_id, 0);
      pauseCampaign(m.campaign_id, `Paused automatically after 25 failures in a row. Last error: ${msg}`);
    }
  }
}

let busy = false;
async function tick() {
  if (busy) return;
  busy = true;
  try {
    state.lastTick = now();
    const t = now();
    // 1. start scheduled campaigns whose time has come
    db.prepare("UPDATE campaigns SET status='running', started_at=COALESCE(started_at, ?) WHERE status='scheduled' AND scheduled_at <= ?").run(t, t);

    // 2. mark finished campaigns
    db.prepare(`UPDATE campaigns SET status='completed', finished_at=?
      WHERE status='running' AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.campaign_id = campaigns.id AND m.status IN ('queued','sending'))`).run(t);

    // 3. daily cap (the WhatsApp messaging tier: 250 / 1K / 10K / 100K / unlimited unique users per 24h)
    const since = new Date(Date.now() - 86400000).toISOString();
    state.sentLast24h = db.prepare('SELECT COUNT(*) n FROM messages WHERE sent_at >= ?').get(since).n;
    const cap = parseInt(getSetting('daily_limit'), 10) || 0;
    let room = Infinity;
    if (cap > 0) { room = cap - state.sentLast24h; state.dailyCapReached = room <= 0; } else state.dailyCapReached = false;
    if (room <= 0 || Date.now() < state.pausedUntil) return;
    if (!getSetting('access_token') || !getSetting('phone_number_id')) return;

    // 4. send the next batch
    const rate = Math.max(1, Math.min(80, parseInt(getSetting('send_rate'), 10) || 20));
    const limit = Math.min(rate, room);
    const batch = db.prepare(`
      SELECT m.id, m.campaign_id, m.phone, m.attempts, c.name, c.fields, c.opted_out
      FROM messages m JOIN campaigns ca ON ca.id = m.campaign_id
      LEFT JOIN contacts c ON c.id = m.contact_id
      WHERE ca.status = 'running' AND m.status = 'queued' AND (m.next_attempt_at IS NULL OR m.next_attempt_at <= ?)
      ORDER BY ca.id, m.id LIMIT ?`).all(t, limit);
    if (!batch.length) return;
    const mark = db.prepare("UPDATE messages SET status='sending', updated_at=? WHERE id=?");
    for (const m of batch) mark.run(t, m.id);
    const fallback = getSetting('fallback_name');
    const started = Date.now();
    await Promise.all(batch.map(m => sendOne(m, fallback)));
    const spent = Date.now() - started;
    if (spent < 1000) await new Promise(r => setTimeout(r, 1000 - spent));
  } catch (e) {
    console.error('[worker]', e);
    state.lastError = { at: now(), message: e.message };
  } finally {
    busy = false;
  }
}

function start() {
  // Messages that were mid-send when the server stopped: we cannot know whether WhatsApp accepted them,
  // so mark them failed (you can use "Retry failed" if you want) instead of risking duplicates.
  db.prepare("UPDATE messages SET status='failed', error='Server restarted while sending – may or may not have been delivered', updated_at=? WHERE status='sending'").run(now());
  setInterval(tick, 250);
}

module.exports = { start, state, invalidate: id => campaignCache.delete(id) };
