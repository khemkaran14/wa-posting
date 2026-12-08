'use strict';

/** Normalise a phone number to WhatsApp format: digits only, with country code, no "+". */
function normalizePhone(raw, defaultCC) {
  let s = String(raw ?? '').trim();
  if (!s) return null;
  if (/e\+?\d+$/i.test(s)) return null; // Excel scientific notation (e.g. 9.19E+11) has lost digits
  s = s.replace(/\.0+$/, ''); // "919876543210.0" from spreadsheets
  const hasPlus = s.startsWith('+');
  let d = s.replace(/\D/g, '');
  if (!d) return null;
  if (!hasPlus) {
    if (d.startsWith('00')) d = d.slice(2);
    else if (defaultCC) {
      const cc = String(defaultCC).replace(/\D/g, '');
      const local = d.replace(/^0+/, '');
      // a local number (no country code) – e.g. 10 digits in India
      if (local.length <= 10) d = cc + local;
      else d = local;
    }
  }
  if (d.length < 8 || d.length > 15) return null;
  return d;
}

/** Small CSV parser: handles quotes, auto-detects , ; or tab delimiters. */
function parseCSV(text) {
  text = String(text || '').replace(/^﻿/, '');
  const firstLine = text.split(/\r?\n/, 1)[0] || '';
  const counts = { ',': 0, ';': 0, '\t': 0 };
  for (const ch of firstLine) if (ch in counts) counts[ch]++;
  const delim = Object.entries(counts).sort((a, b) => b[1] - a[1])[0][1] > 0
    ? Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0] : ',';
  const rows = [];
  let row = [], field = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; }
      else field += c;
    } else if (c === '"') q = true;
    else if (c === delim) { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some(v => v.trim() !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some(v => v.trim() !== '')) rows.push(row);
  return rows.map(r => r.map(v => v.trim()));
}

const PHONE_HDR = /^(phone|mobile|number|whatsapp|wa|contact|msisdn|cell|tel)/i;
const NAME_HDR = /^(name|full.?name|customer|first.?name|contact.?name)/i;

/** Turn CSV/pasted text into [{phone, name, fields}] using header detection. */
function rowsToContacts(input, defaultCC) {
  const rows = (Array.isArray(input) ? input.map(r => r.map(v => String(v ?? '').trim())) : parseCSV(input)).map(r => {
    // "9876543210 Ravi Kumar" or "Ravi Kumar 9876543210" pasted without a comma
    if (r.length !== 1) return r;
    let m = r[0].match(/^(\+?[\d\s\-().]{7,}?)\s+([^\d+].*)$/);
    if (m) return [m[1], m[2]];
    m = r[0].match(/^([^\d+].*?)\s+(\+?[\d\s\-().]{7,})$/);
    return m ? [m[2], m[1]] : r;
  });
  if (!rows.length) return { contacts: [], invalid: [], duplicates: 0 };
  let header = null, phoneIdx = -1, nameIdx = -1;
  if (rows[0].some(h => PHONE_HDR.test(h.replace(/[^a-z]/gi, '')))) {
    header = rows.shift().map(h => h.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, ''));
    phoneIdx = header.findIndex(h => /^(phone|mobile|whatsapp|wa_?number|number|msisdn|cell)/.test(h));
    if (phoneIdx < 0) phoneIdx = header.findIndex(h => PHONE_HDR.test(h.replace(/_/g, '')) && !NAME_HDR.test(h.replace(/_/g, '')) && !/name/.test(h));
    nameIdx = header.findIndex(h => NAME_HDR.test(h.replace(/_/g, '')));
  }
  if (phoneIdx < 0) phoneIdx = 0;
  const seen = new Set();
  const contacts = [], invalid = [];
  let duplicates = 0;
  for (const r of rows) {
    let pIdx = phoneIdx, nIdx = nameIdx;
    if (!header) {
      // no header row: phone = first cell that looks like a number, name = first other cell with letters
      pIdx = Math.max(0, r.findIndex(v => /\d{7,}/.test(v.replace(/[\s\-().+]/g, ''))));
      nIdx = r.findIndex((v, i) => i !== pIdx && /\p{L}/u.test(v));
    }
    const phone = normalizePhone(r[pIdx], defaultCC);
    if (!phone) { invalid.push(r[pIdx] || r.join(' ')); continue; }
    if (seen.has(phone)) { duplicates++; continue; }
    seen.add(phone);
    const fields = {};
    if (header) header.forEach((h, i) => { if (i !== pIdx && i !== nIdx && h && r[i]) fields[h] = r[i]; });
    contacts.push({ phone, name: nIdx >= 0 ? (r[nIdx] || '') : '', fields });
  }
  return { contacts, invalid, duplicates };
}

function cleanTags(input) {
  const arr = Array.isArray(input) ? input : String(input || '').split(',');
  return [...new Set(arr.map(t => String(t).trim().toLowerCase().replace(/[^a-z0-9_\- ]/g, '').replace(/\s+/g, '-')).filter(Boolean))];
}
const tagsToDb = tags => ',' + cleanTags(tags).join(',') + (cleanTags(tags).length ? ',' : '');
const tagsFromDb = s => String(s || '').split(',').filter(Boolean);

function toCSV(rows) {
  const esc = v => {
    const s = v == null ? '' : String(v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  return '﻿' + rows.map(r => r.map(esc).join(',')).join('\r\n');
}

module.exports = { normalizePhone, parseCSV, rowsToContacts, cleanTags, tagsToDb, tagsFromDb, toCSV };
