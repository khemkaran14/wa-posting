'use strict';
const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'portal.db'));
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);

CREATE TABLE IF NOT EXISTS contacts (
  id INTEGER PRIMARY KEY,
  phone TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT ',',
  fields TEXT NOT NULL DEFAULT '{}',
  opted_out INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS templates (
  id TEXT PRIMARY KEY,
  name TEXT, language TEXT, category TEXT, status TEXT,
  parameter_format TEXT, components TEXT, synced_at TEXT
);

CREATE TABLE IF NOT EXISTS campaigns (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  template_name TEXT NOT NULL,
  template_lang TEXT NOT NULL,
  template TEXT NOT NULL,          -- snapshot of the template at creation time
  config TEXT NOT NULL,            -- variable values / media link
  audience TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  note TEXT,
  scheduled_at TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  total INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  contact_id INTEGER,
  phone TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  wa_id TEXT,
  error TEXT,
  sent_at TEXT, delivered_at TEXT, read_at TEXT,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_msg_campaign ON messages(campaign_id, status);
CREATE INDEX IF NOT EXISTS idx_msg_waid ON messages(wa_id);
CREATE INDEX IF NOT EXISTS idx_msg_sent ON messages(sent_at);
CREATE INDEX IF NOT EXISTS idx_msg_queue ON messages(status, next_attempt_at);

CREATE TABLE IF NOT EXISTS chats (
  id INTEGER PRIMARY KEY,
  phone TEXT NOT NULL,
  name TEXT,
  direction TEXT NOT NULL,   -- in | out
  type TEXT,
  body TEXT,
  wa_id TEXT,
  status TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chats_phone ON chats(phone, id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_chats_waid ON chats(wa_id) WHERE wa_id IS NOT NULL;
`);

const now = () => new Date().toISOString();

function tx(fn) {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}

// ---------- settings ----------
const ENV_MAP = {
  phone_number_id: 'WA_PHONE_NUMBER_ID',
  access_token: 'WA_ACCESS_TOKEN',
  waba_id: 'WA_WABA_ID',
  app_secret: 'WA_APP_SECRET',
  verify_token: 'WA_VERIFY_TOKEN',
  api_version: 'WA_API_VERSION',
};
const DEFAULTS = {
  api_version: 'v23.0',
  default_country_code: '91',
  send_rate: '20',          // messages per second
  daily_limit: '0',         // 0 = no cap enforced by the portal
  fallback_name: 'Customer',
  optout_keywords: 'STOP,UNSUBSCRIBE,STOP PROMOTIONS,OPT OUT,OPTOUT',
  optin_keywords: 'START,SUBSCRIBE',
};

function getSetting(key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  if (row && row.value !== null && row.value !== '') return row.value;
  if (ENV_MAP[key] && process.env[ENV_MAP[key]]) return process.env[ENV_MAP[key]];
  return DEFAULTS[key] ?? '';
}
function setSetting(key, value) {
  db.prepare('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, value == null ? '' : String(value));
}
function allSettings() {
  const keys = ['phone_number_id', 'access_token', 'waba_id', 'app_id', 'app_secret', 'verify_token', 'api_version',
    ...Object.keys(DEFAULTS)];
  const out = {};
  for (const k of new Set(keys)) out[k] = getSetting(k);
  return out;
}

// generated once and stored
if (!getSetting('verify_token')) setSetting('verify_token', crypto.randomBytes(12).toString('hex'));
if (!getSetting('session_secret')) setSetting('session_secret', crypto.randomBytes(32).toString('hex'));

module.exports = { db, tx, now, getSetting, setSetting, allSettings, DATA_DIR };
