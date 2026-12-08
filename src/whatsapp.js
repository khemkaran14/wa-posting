'use strict';
const { getSetting } = require('./db');

class WAError extends Error {
  constructor(message, info = {}) { super(message); Object.assign(this, info); }
}

function creds() {
  return {
    version: getSetting('api_version') || 'v23.0',
    token: getSetting('access_token'),
    phoneId: getSetting('phone_number_id'),
    wabaId: getSetting('waba_id'),
  };
}

async function graph(method, pathOrUrl, body) {
  const c = creds();
  if (!c.token) throw new WAError('WhatsApp access token is not set (Settings page).', { code: 'NO_CREDS', fatal: true });
  const url = pathOrUrl.startsWith('http') ? pathOrUrl : `${process.env.WA_GRAPH_BASE || 'https://graph.facebook.com'}/${c.version}/${pathOrUrl}`;
  let res, data;
  try {
    res = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${c.token}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30000),
    });
    data = await res.json().catch(() => ({}));
  } catch (e) {
    throw new WAError('Network error contacting WhatsApp: ' + e.message, { code: 'NETWORK', retryable: true });
  }
  if (!res.ok || data.error) {
    const err = data.error || {};
    const details = err.error_data?.details;
    throw new WAError(
      [err.error_user_title, err.error_user_msg || err.message || `HTTP ${res.status}`, details].filter(Boolean).join(' – '),
      { code: err.code, subcode: err.error_subcode, httpStatus: res.status }
    );
  }
  return data;
}

async function sendTemplate(to, name, language, components) {
  const { phoneId } = creds();
  const payload = {
    messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'template',
    template: { name, language: { code: language } },
  };
  if (components && components.length) payload.template.components = components;
  const r = await graph('POST', `${phoneId}/messages`, payload);
  return r.messages?.[0]?.id;
}

function graphBase() {
  return `${process.env.WA_GRAPH_BASE || 'https://graph.facebook.com'}/${creds().version}`;
}

async function rawFetch(url, init) {
  let res, data;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(120000) });
    data = await res.json().catch(() => ({}));
  } catch (e) {
    throw new WAError('Network error contacting WhatsApp: ' + e.message, { code: 'NETWORK', retryable: true });
  }
  if (!res.ok || data.error) {
    const err = data.error || {};
    throw new WAError([err.error_user_title, err.error_user_msg || err.message || `HTTP ${res.status}`].filter(Boolean).join(' – '),
      { code: err.code, subcode: err.error_subcode, httpStatus: res.status });
  }
  return data;
}

/** Upload a file to WhatsApp's media store; returns a media id usable in messages (valid ~30 days). */
async function uploadMedia(buf, mime, filename) {
  const c = creds();
  if (!c.token || !c.phoneId) throw new WAError('Set your WhatsApp credentials in Settings first.', { code: 'NO_CREDS' });
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', mime);
  form.append('file', new Blob([buf], { type: mime }), filename);
  const r = await rawFetch(`${graphBase()}/${c.phoneId}/media`, { method: 'POST', headers: { Authorization: `Bearer ${c.token}` }, body: form });
  return r.id;
}

/** Upload a sample header file for template review (Resumable Upload API); returns the header handle. */
async function uploadSampleForTemplate(buf, mime, filename) {
  const c = creds();
  const appId = getSetting('app_id');
  const q = new URLSearchParams({ file_name: filename, file_length: String(buf.length), file_type: mime });
  const session = await rawFetch(`${graphBase()}/${appId}/uploads?${q}`, { method: 'POST', headers: { Authorization: `Bearer ${c.token}` } });
  const r = await rawFetch(`${graphBase()}/${session.id}`, {
    method: 'POST', headers: { Authorization: `OAuth ${c.token}`, file_offset: '0', 'Content-Type': mime }, body: buf,
  });
  return r.h;
}

async function createTemplate(tpl) {
  const { wabaId } = creds();
  if (!wabaId) throw new WAError('WhatsApp Business Account ID is not set (Settings page).');
  return graph('POST', `${wabaId}/message_templates`, { ...tpl, parameter_format: 'POSITIONAL' });
}

async function deleteTemplate(name, id) {
  const { wabaId } = creds();
  return graph('DELETE', `${wabaId}/message_templates?${new URLSearchParams({ name, hsm_id: id })}`);
}

async function sendText(to, text) {
  const { phoneId } = creds();
  const r = await graph('POST', `${phoneId}/messages`, {
    messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'text', text: { body: text, preview_url: true },
  });
  return r.messages?.[0]?.id;
}

async function listTemplates() {
  const { wabaId } = creds();
  if (!wabaId) throw new WAError('WhatsApp Business Account ID is not set (Settings page).');
  const out = [];
  let next = `${wabaId}/message_templates?limit=100&fields=id,name,language,status,category,components,parameter_format`;
  while (next) {
    const r = await graph('GET', next);
    out.push(...(r.data || []));
    next = r.paging?.next || null;
  }
  return out;
}

async function phoneInfo() {
  const { phoneId } = creds();
  if (!phoneId) throw new WAError('Phone Number ID is not set.');
  return graph('GET', `${phoneId}?fields=display_phone_number,verified_name,quality_rating,code_verification_status`);
}

// ---------- error classification ----------
const RETRYABLE = new Set([4, 80007, 130429, 131000, 131016, 131056, 133004, 'NETWORK']);
// errors that mean "stop the whole campaign, something is misconfigured"
const FATAL = new Set([0, 3, 10, 190, 200, 131031, 131042, 131045, 132000, 132001, 132005, 132007, 132012, 132015, 132016, 133010, 'NO_CREDS']);

const FRIENDLY = {
  131026: 'Not deliverable – number may not be on WhatsApp, or the user has not accepted latest terms',
  131047: 'More than 24h since customer last replied – only templates can be sent',
  131049: 'Meta did not deliver: per-user marketing message limit (try again in a few days)',
  131050: 'Customer has stopped receiving marketing messages from businesses',
  131030: 'Number is not in the allowed list (test phone numbers only work with up to 5 verified recipients)',
  131021: 'Recipient cannot be the sender number',
  131051: 'Unsupported message type',
  131053: 'Media upload/download failed – check the media link is public',
  130472: 'Number is part of a Meta experiment – marketing message not delivered',
  131056: 'Too many messages to this number in a short time',
  130429: 'Throughput rate limit hit – slowing down',
  132000: 'Template parameter count mismatch – check variables',
  132001: 'Template does not exist in this language / not approved',
  132012: 'Template parameter format mismatch (e.g. header media missing)',
  132015: 'Template is paused by Meta due to low quality',
  132016: 'Template is disabled by Meta',
  131042: 'Payment issue on WhatsApp Business account',
  131031: 'WhatsApp Business account is locked',
  190: 'Access token expired or invalid – update it in Settings',
  368: 'Account temporarily blocked for policy violations',
};
const friendly = (code, msg) => (FRIENDLY[code] ? `${FRIENDLY[code]} (code ${code})` : `${msg || 'Error'}${code ? ` (code ${code})` : ''}`);

// ---------- template analysis ----------
function varsIn(text) {
  const seen = [];
  for (const m of String(text || '').matchAll(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g)) if (!seen.includes(m[1])) seen.push(m[1]);
  if (seen.every(v => /^\d+$/.test(v))) seen.sort((a, b) => a - b);
  return seen;
}

/** Work out what inputs a template needs before it can be sent. */
function analyzeTemplate(tpl) {
  const comps = typeof tpl.components === 'string' ? JSON.parse(tpl.components) : (tpl.components || []);
  const info = { header: null, body: { text: '', vars: [] }, footer: '', buttons: [], unsupported: [] };
  for (const c of comps) {
    if (c.type === 'HEADER') {
      info.header = { format: c.format, text: c.text || '', vars: c.format === 'TEXT' ? varsIn(c.text) : [] };
      if (c.format === 'LOCATION') info.unsupported.push('location header');
    } else if (c.type === 'BODY') info.body = { text: c.text || '', vars: varsIn(c.text) };
    else if (c.type === 'FOOTER') info.footer = c.text || '';
    else if (c.type === 'BUTTONS') {
      (c.buttons || []).forEach((b, i) => {
        const needs = (b.type === 'URL' && /\{\{/.test(b.url || '')) || b.type === 'COPY_CODE';
        info.buttons.push({ index: i, type: b.type, text: b.text, url: b.url, needsParam: needs });
        if (['FLOW', 'CATALOG', 'MPM', 'OTP'].includes(b.type)) info.unsupported.push(b.type.toLowerCase() + ' button');
      });
    } else if (c.type === 'CAROUSEL' || c.type === 'LIMITED_TIME_OFFER') info.unsupported.push(c.type.toLowerCase());
  }
  return info;
}

function sanitizeParam(s) {
  // WhatsApp rejects new lines, tabs and 4+ consecutive spaces inside parameters
  return String(s ?? '').replace(/[\r\n\t]+/g, ' ').replace(/ {4,}/g, '   ').trim();
}

/** Replace {name}, {phone}, {any_csv_column} tokens with the contact's data. */
function fillTokens(value, contact, fallback) {
  const fields = typeof contact.fields === 'string' ? JSON.parse(contact.fields || '{}') : (contact.fields || {});
  const out = String(value ?? '').replace(/\{([a-z0-9_]+)\}/gi, (_, k) => {
    const key = k.toLowerCase();
    if (key === 'name') return contact.name || '';
    if (key === 'first_name') return (contact.name || '').split(/\s+/)[0] || '';
    if (key === 'phone') return contact.phone || '';
    return fields[key] ?? '';
  });
  const clean = sanitizeParam(out);
  return clean || fallback || 'Customer';
}

/** Build the "components" array for the send API for one contact. */
function buildComponents(tpl, config, contact, fallback) {
  const info = analyzeTemplate(tpl);
  const named = tpl.parameter_format === 'NAMED';
  const param = (v, text) => (named || !/^\d+$/.test(v)) ? { type: 'text', parameter_name: v, text } : { type: 'text', text };
  const comps = [];
  const cfg = config || {};
  if (info.header) {
    const fmt = info.header.format;
    if (fmt === 'TEXT' && info.header.vars.length) {
      comps.push({ type: 'header', parameters: info.header.vars.map(v => param(v, fillTokens(cfg.header?.[v], contact, fallback))) });
    } else if (['IMAGE', 'VIDEO', 'DOCUMENT'].includes(fmt)) {
      const t = fmt.toLowerCase();
      const media = cfg.media_id ? { id: cfg.media_id } : { link: cfg.media_link };
      if (t === 'document' && cfg.media_filename) media.filename = cfg.media_filename;
      comps.push({ type: 'header', parameters: [{ type: t, [t]: media }] });
    }
  }
  if (info.body.vars.length) {
    comps.push({ type: 'body', parameters: info.body.vars.map(v => param(v, fillTokens(cfg.body?.[v], contact, fallback))) });
  }
  for (const b of info.buttons) {
    if (!b.needsParam) continue;
    const val = fillTokens(cfg.buttons?.[b.index], contact, fallback);
    if (b.type === 'URL') comps.push({ type: 'button', sub_type: 'url', index: String(b.index), parameters: [{ type: 'text', text: val }] });
    if (b.type === 'COPY_CODE') comps.push({ type: 'button', sub_type: 'copy_code', index: String(b.index), parameters: [{ type: 'coupon_code', coupon_code: val }] });
  }
  return comps;
}

/** Validate a campaign config against a template; returns list of problems. */
function validateConfig(tpl, config) {
  const info = analyzeTemplate(tpl);
  const errs = [];
  if (info.unsupported.length) errs.push('This template uses features the portal does not support yet: ' + info.unsupported.join(', '));
  if (info.header && ['IMAGE', 'VIDEO', 'DOCUMENT'].includes(info.header.format) && !config?.media_id && !/^https?:\/\//i.test(config?.media_link || ''))
    errs.push(`This template needs a header ${info.header.format.toLowerCase()} – upload one (or paste a public https link).`);
  return errs;
}

module.exports = {
  WAError, sendTemplate, sendText, listTemplates, phoneInfo, uploadMedia, uploadSampleForTemplate, createTemplate, deleteTemplate,
  RETRYABLE, FATAL, friendly, analyzeTemplate, buildComponents, fillTokens, validateConfig,
};
