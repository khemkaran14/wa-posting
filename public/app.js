'use strict';
/* ================= helpers ================= */
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = n => Number(n || 0).toLocaleString();
const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0) + '%';
const when = iso => iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '—';
const view = () => $('#view');
let refreshTimer = null;

async function api(path, opts = {}) {
  const o = { method: opts.method || (opts.body !== undefined ? 'POST' : 'GET'), headers: {} };
  if (opts.body !== undefined) { o.headers['Content-Type'] = 'application/json'; o.body = JSON.stringify(opts.body); }
  const r = await fetch('/api' + path, o);
  if (r.status === 401 && !path.startsWith('/auth')) { showAuth(); throw new Error('Please log in'); }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `Request failed (${r.status})`);
  return data;
}
function toast(msg, err = false) {
  const t = $('#toast');
  t.textContent = msg; t.className = 'toast' + (err ? ' err' : '');
  clearTimeout(t._t); t._t = setTimeout(() => t.classList.add('hidden'), err ? 6000 : 3000);
}
function modal(html, onMount) {
  $('#modal-box').innerHTML = html;
  $('#modal').classList.remove('hidden');
  $$('[data-close]', $('#modal-box')).forEach(b => b.onclick = closeModal);
  onMount && onMount($('#modal-box'));
}
function closeModal() { $('#modal').classList.add('hidden'); $('#modal-box').innerHTML = ''; }
$('#modal').addEventListener('mousedown', e => { if (e.target.id === 'modal') closeModal(); });
function confirmBox(title, text, okLabel = 'Confirm', danger = false) {
  return new Promise(res => {
    modal(`<h2>${esc(title)}</h2><p>${text}</p><div class="modal-actions"><button data-close>Cancel</button><button class="${danger ? 'danger' : 'primary'}" id="ok">${esc(okLabel)}</button></div>`,
      box => { $('#ok', box).onclick = () => { closeModal(); res(true); }; $$('[data-close]', box).forEach(b => b.onclick = () => { closeModal(); res(false); }); });
  });
}
async function busy(btn, fn) {
  const old = btn.innerHTML; btn.disabled = true; btn.innerHTML = 'Working…';
  try { return await fn(); } catch (e) { toast(e.message, true); } finally { btn.disabled = false; btn.innerHTML = old; }
}
const statusPill = s => `<span class="pill ${esc(s)}">${esc(s)}</span>`;
function progressBar(c) {
  const t = Math.max(1, Object.values(c).reduce((a, b) => a + b, 0));
  const w = n => (n / t * 100).toFixed(2) + '%';
  return `<div class="bar" title="read ${c.read} · delivered ${c.delivered} · sent ${c.sent} · failed ${c.failed}">
    <i class="b-read" style="width:${w(c.read)}"></i><i class="b-del" style="width:${w(c.delivered)}"></i>
    <i class="b-sent" style="width:${w(c.sent + c.sending)}"></i><i class="b-fail" style="width:${w(c.failed + c.skipped)}"></i></div>`;
}
const sentOf = c => c.sent + c.delivered + c.read;

/* ================= auth ================= */
async function boot() {
  const s = await api('/auth/state');
  if (!s.loggedIn) return showAuth(s.setupNeeded);
  $('#auth').classList.add('hidden'); $('#shell').classList.remove('hidden');
  route();
}
async function showAuth(setup) {
  if (setup === undefined) setup = (await api('/auth/state')).setupNeeded;
  $('#shell').classList.add('hidden');
  const a = $('#auth'); a.classList.remove('hidden');
  a.innerHTML = `<form class="card" id="authf">
    <h1 style="margin-bottom:6px">WhatsApp Bulk Portal</h1>
    <p class="muted">${setup ? 'First time here — create the admin password.' : 'Log in to continue.'}</p>
    <label>Password</label><input type="password" name="password" required minlength="${setup ? 8 : 1}" autofocus autocomplete="${setup ? 'new-password' : 'current-password'}">
    ${setup ? '<label>Repeat password</label><input type="password" name="password2" required minlength="8" autocomplete="new-password">' : ''}
    <div id="autherr"></div>
    <button class="primary" style="width:100%;justify-content:center;margin-top:16px">${setup ? 'Create & continue' : 'Log in'}</button></form>`;
  $('#authf').onsubmit = async e => {
    e.preventDefault();
    const f = new FormData(e.target);
    if (setup && f.get('password') !== f.get('password2')) return ($('#autherr').innerHTML = '<div class="alert err" style="margin-top:12px">Passwords do not match</div>');
    try { await api(setup ? '/auth/setup' : '/auth/login', { body: { password: f.get('password') } }); boot(); }
    catch (err) { $('#autherr').innerHTML = `<div class="alert err" style="margin-top:12px">${esc(err.message)}</div>`; }
  };
}
$('#logout').onclick = async () => { await api('/auth/logout', { body: {} }); showAuth(false); };

/* ================= router ================= */
const routes = { dashboard, contacts, templates, campaigns, campaign: campaignDetail, new: newCampaign, inbox, settings };
function route() {
  clearInterval(refreshTimer); refreshTimer = null;
  const [name, arg] = (location.hash.replace(/^#\/?/, '').split('?')[0] || 'dashboard').split('/');
  if (location.hash !== route.last) { detailFilter = ''; route.last = location.hash; }
  $$('#nav a').forEach(a => a.classList.toggle('active', a.dataset.r === name || (name === 'campaign' && a.dataset.r === 'campaigns')));
  const fn = routes[name] || dashboard;
  view().innerHTML = '<div class="empty">Loading…</div>';
  Promise.resolve(fn(arg ? decodeURIComponent(arg) : undefined)).catch(e => { view().innerHTML = `<div class="alert err">${esc(e.message)}</div>`; });
}
window.addEventListener('hashchange', route);
const go = h => { if (location.hash === h) route(); else location.hash = h; };

/* ================= dashboard ================= */
async function dashboard() {
  const [s, camps] = await Promise.all([api('/stats'), api('/campaigns')]);
  const tplCount = s.configured ? (await api('/templates')).filter(t => t.status === 'APPROVED').length : 0;
  const w = s.worker;
  const setupSteps = [
    ['Connect your WhatsApp Cloud API credentials', s.configured, '#/settings'],
    ['Sync your approved message templates', tplCount > 0, '#/templates'],
    ['Import your customer numbers', s.contacts > 0, '#/contacts'],
    ['Send a test, then launch your first campaign', camps.length > 0, '#/new'],
  ];
  const allDone = setupSteps.every(x => x[1]);
  view().innerHTML = `
    <div class="head"><h1>Dashboard</h1><a class="btn primary" href="#/new">+ New campaign</a></div>
    ${!allDone ? `<div class="card"><h2>Get started</h2><ol class="steps">${setupSteps.map(([t, d, h]) =>
      `<li class="${d ? 'done' : ''}"><a href="${h}">${esc(t)}</a></li>`).join('')}</ol></div>` : ''}
    ${w.dailyCapReached ? `<div class="alert warn">Daily sending limit reached (${fmt(w.dailyLimit)} in 24h). Sending will continue automatically as the 24h window rolls over.</div>` : ''}
    ${w.lastError && Date.now() - new Date(w.lastError.at) < 3600000 ? `<div class="alert err">Last sending error (${when(w.lastError.at)}): ${esc(w.lastError.message)}</div>` : ''}
    <div class="kpis">
      <div class="kpi"><b>${fmt(s.contacts)}</b><span>Contacts (${fmt(s.optedOut)} opted out)</span></div>
      <div class="kpi"><b>${fmt(s.last24h.sent)}</b><span>Sent last 24h${w.dailyLimit ? ` / ${fmt(w.dailyLimit)} limit` : ''}</span></div>
      <div class="kpi"><b>${pct(s.last24h.delivered, s.last24h.sent)}</b><span>Delivered (24h)</span></div>
      <div class="kpi"><b>${pct(s.last24h.read, s.last24h.sent)}</b><span>Read (24h)</span></div>
      <div class="kpi"><b>${fmt(s.last24h.failed)}</b><span>Failed (24h)</span></div>
      <div class="kpi"><b>${fmt(s.queued)}</b><span>Waiting in queue · ${s.activeCampaigns} active</span></div>
      <div class="kpi"><b>${fmt(s.repliesLast24h)}</b><span><a href="#/inbox">Replies last 24h</a></span></div>
    </div>
    <div class="card"><div class="head" style="margin-bottom:8px"><h2 style="margin:0">Recent campaigns</h2><a href="#/campaigns">View all</a></div>
      ${campaignTable(camps.slice(0, 8))}</div>
    <div class="card"><h2>All-time</h2><div class="row">
      <span>Sent <b>${fmt(s.allTime.sent)}</b></span> · <span>Delivered <b>${fmt(s.allTime.delivered)}</b></span> ·
      <span>Read <b>${fmt(s.allTime.read)}</b></span> · <span>Failed <b>${fmt(s.allTime.failed)}</b></span></div></div>`;
  refreshTimer = setInterval(() => { if (location.hash.startsWith('#/dashboard') || !location.hash) dashboard().catch(() => {}); }, 10000);
}

function campaignTable(list) {
  if (!list.length) return '<div class="empty">No campaigns yet. <a href="#/new">Create one</a>.</div>';
  return `<div class="table-wrap"><table><thead><tr><th>Campaign</th><th>Status</th><th>Progress</th><th>Sent</th><th>Delivered</th><th>Read</th><th>Failed</th><th>Created</th></tr></thead><tbody>
  ${list.map(c => { const k = c.counts, sent = sentOf(k); return `<tr style="cursor:pointer" onclick="location.hash='#/campaign/${c.id}'">
    <td><b>${esc(c.name)}</b><br><small>${esc(c.template_name)} · ${fmt(c.total)} contacts</small></td>
    <td>${statusPill(c.status)}${c.status === 'scheduled' ? `<br><small>${when(c.scheduled_at)}</small>` : ''}</td>
    <td>${progressBar(k)}<small>${pct(c.total - k.queued - k.sending, c.total)} processed</small></td>
    <td class="num">${fmt(sent)}</td><td class="num">${pct(k.delivered + k.read, sent)}</td><td class="num">${pct(k.read, sent)}</td>
    <td class="num">${fmt(k.failed + k.skipped)}</td><td><small>${when(c.created_at)}</small></td></tr>`; }).join('')}
  </tbody></table></div>`;
}

/* ================= contacts ================= */
const cstate = { q: '', tag: '', status: '', page: 1, selected: new Set() };
async function contacts() {
  const tags = await api('/tags');
  view().innerHTML = `
    <div class="head"><h1>Contacts</h1><div class="row">
      <button id="add">+ Add one</button><button id="exp">Export CSV</button><button class="primary" id="imp">Import numbers</button></div></div>
    <div class="card">
      <div class="row" style="margin-bottom:12px">
        <input id="q" placeholder="Search phone, name…" value="${esc(cstate.q)}" style="max-width:260px">
        <select id="tag" style="max-width:200px"><option value="">All tags</option>${tags.map(t => `<option value="${esc(t.tag)}" ${cstate.tag === t.tag ? 'selected' : ''}>${esc(t.tag)} (${fmt(t.count)})</option>`).join('')}</select>
        <select id="st" style="max-width:160px"><option value="">Any status</option><option value="active" ${cstate.status === 'active' ? 'selected' : ''}>Subscribed</option><option value="opted_out" ${cstate.status === 'opted_out' ? 'selected' : ''}>Opted out</option></select>
        <span class="grow"></span>
        <select id="bulk" style="max-width:220px"><option value="">Bulk action…</option>
          <option value="add_tag">Add tag</option><option value="remove_tag">Remove tag</option>
          <option value="optout">Mark opted out</option><option value="optin">Mark subscribed</option><option value="delete">Delete</option></select>
      </div>
      <div id="ctable"></div>
    </div>`;
  let t; $('#q').oninput = e => { clearTimeout(t); t = setTimeout(() => { cstate.q = e.target.value; cstate.page = 1; loadContacts(); }, 300); };
  $('#tag').onchange = e => { cstate.tag = e.target.value; cstate.page = 1; loadContacts(); };
  $('#st').onchange = e => { cstate.status = e.target.value; cstate.page = 1; loadContacts(); };
  $('#imp').onclick = importModal;
  $('#add').onclick = addContactModal;
  $('#exp').onclick = () => { location.href = '/api/contacts/export?' + new URLSearchParams({ q: cstate.q, tag: cstate.tag, status: cstate.status }); };
  $('#bulk').onchange = e => { const a = e.target.value; e.target.value = ''; if (a) bulkAction(a); };
  loadContacts();
}
async function loadContacts() {
  const d = await api('/contacts?' + new URLSearchParams({ q: cstate.q, tag: cstate.tag, status: cstate.status, page: cstate.page }));
  cstate.total = d.total; cstate.selected.clear();
  const el = $('#ctable'); if (!el) return;
  if (!d.rows.length) { el.innerHTML = `<div class="empty">${d.total === 0 && !cstate.q && !cstate.tag ? 'No contacts yet. Click <b>Import numbers</b> to upload a CSV or paste numbers.' : 'No contacts match.'}</div>`; return; }
  el.innerHTML = `<div class="table-wrap"><table><thead><tr><th style="width:30px"><input type="checkbox" id="all"></th><th>Phone</th><th>Name</th><th>Tags</th><th>Status</th><th>Other fields</th><th></th></tr></thead><tbody>
    ${d.rows.map(r => `<tr><td><input type="checkbox" class="sel" value="${r.id}"></td>
      <td>+${esc(r.phone)}</td><td>${esc(r.name) || '<span class="muted">—</span>'}</td>
      <td>${r.tags.map(x => `<span class="tag">${esc(x)}</span>`).join('')}</td>
      <td>${r.opted_out ? '<span class="pill red">opted out</span>' : '<span class="pill green">subscribed</span>'}</td>
      <td><small>${esc(Object.entries(r.fields).map(([k, v]) => `${k}: ${v}`).join(' · ').slice(0, 80))}</small></td>
      <td><button class="small" data-edit='${esc(JSON.stringify({ id: r.id, name: r.name, tags: r.tags, opted_out: r.opted_out, phone: r.phone }))}'>Edit</button></td></tr>`).join('')}
    </tbody></table></div>
    <div class="pager"><span class="muted" id="selinfo">${fmt(d.total)} contacts</span>
      <button class="small" ${d.page <= 1 ? 'disabled' : ''} id="prev">‹ Prev</button><span>Page ${d.page} / ${d.pages}</span>
      <button class="small" ${d.page >= d.pages ? 'disabled' : ''} id="next">Next ›</button></div>`;
  $('#prev').onclick = () => { cstate.page--; loadContacts(); };
  $('#next').onclick = () => { cstate.page++; loadContacts(); };
  const upd = () => { $('#selinfo').textContent = cstate.selected.size ? `${cstate.selected.size} selected` : `${fmt(d.total)} contacts`; };
  $('#all').onchange = e => { $$('.sel').forEach(c => { c.checked = e.target.checked; c.checked ? cstate.selected.add(+c.value) : cstate.selected.delete(+c.value); }); upd(); };
  $$('.sel').forEach(c => c.onchange = () => { c.checked ? cstate.selected.add(+c.value) : cstate.selected.delete(+c.value); upd(); });
  $$('[data-edit]').forEach(b => b.onclick = () => editContactModal(JSON.parse(b.dataset.edit)));
}
async function bulkAction(action) {
  const useSel = cstate.selected.size > 0;
  const scope = useSel ? `${cstate.selected.size} selected contacts` : `ALL ${fmt(cstate.total)} contacts matching the current filter`;
  const body = useSel ? { action, ids: [...cstate.selected] } : { action, filter: { q: cstate.q, tag: cstate.tag, status: cstate.status } };
  if (action === 'add_tag' || action === 'remove_tag') {
    modal(`<h2>${action === 'add_tag' ? 'Add tag to' : 'Remove tag from'} ${scope}</h2><label>Tag</label><input id="bt" placeholder="e.g. diwali-offer">
      <div class="modal-actions"><button data-close>Cancel</button><button class="primary" id="go">Apply</button></div>`, box => {
      $('#go', box).onclick = e => busy(e.target, async () => { const r = await api('/contacts/bulk', { body: { ...body, tag: $('#bt', box).value } }); closeModal(); toast(`Updated ${fmt(r.affected)} contacts`); contacts(); });
    });
    return;
  }
  const labels = { optout: 'Mark as opted out', optin: 'Mark as subscribed', delete: 'Delete' };
  if (!await confirmBox(labels[action], `This will apply to <b>${scope}</b>.`, labels[action], action === 'delete')) return;
  try { const r = await api('/contacts/bulk', { body }); toast(`Done: ${fmt(r.affected)} contacts`); contacts(); } catch (e) { toast(e.message, true); }
}
function importModal() {
  modal(`<h2>Import numbers</h2>
    <p class="muted" style="margin-top:0">Upload a <b>.csv</b> or <b>.txt</b> file, or paste numbers (one per line, optionally <code>number, name</code>).
    Columns named <code>phone</code>/<code>mobile</code>/<code>number</code> and <code>name</code> are detected automatically; any other column (e.g. <code>city</code>, <code>coupon</code>) is saved and can be used in messages as <code>{city}</code>.
    Excel users: <i>File → Save As → CSV</i>.</p>
    <div class="dropzone" id="dz">Drop a CSV file here or <label style="display:inline;color:var(--blue);cursor:pointer">choose a file<input type="file" id="file" accept=".csv,.txt,text/csv,text/plain" hidden></label><div id="fname"></div></div>
    <label>…or paste numbers</label><textarea id="paste" placeholder="9876543210, Ravi&#10;+91 98765 43211, Priya&#10;919876543212"></textarea>
    <div class="grid2"><div><label>Tag these contacts <span class="muted">(recommended, e.g. "diwali-list")</span></label><input id="itags" placeholder="tag1, tag2"></div>
    <div><label>Default country code <span class="muted">(for numbers without one)</span></label><input id="icc" placeholder="91"></div></div>
    <div id="ires"></div>
    <div class="modal-actions"><button data-close>Close</button><button class="primary" id="go">Import</button></div>`, async box => {
    const s = await api('/settings'); $('#icc', box).value = s.default_country_code;
    let fileText = '';
    const readFile = f => { const r = new FileReader(); r.onload = () => { fileText = r.result; $('#fname', box).innerHTML = `<b>${esc(f.name)}</b> — ${fmt(fileText.split(/\n/).length)} lines`; }; r.readAsText(f); };
    $('#file', box).onchange = e => e.target.files[0] && readFile(e.target.files[0]);
    const dz = $('#dz', box);
    dz.ondragover = e => { e.preventDefault(); dz.classList.add('over'); };
    dz.ondragleave = () => dz.classList.remove('over');
    dz.ondrop = e => { e.preventDefault(); dz.classList.remove('over'); e.dataTransfer.files[0] && readFile(e.dataTransfer.files[0]); };
    $('#go', box).onclick = e => busy(e.target, async () => {
      const text = fileText || $('#paste', box).value;
      if (!text.trim()) throw new Error('Choose a file or paste numbers first');
      const r = await api('/contacts/import', { body: { text, tags: $('#itags', box).value, country_code: $('#icc', box).value } });
      $('#ires', box).innerHTML = `<div class="alert ok" style="margin-top:14px"><b>${fmt(r.added)}</b> new contacts added, <b>${fmt(r.updated)}</b> existing updated.
        ${r.duplicatesInFile ? `<br>${fmt(r.duplicatesInFile)} duplicates in the file were skipped.` : ''}</div>
        ${r.invalid ? `<div class="alert warn"><b>${fmt(r.invalid)}</b> rows had invalid numbers and were skipped, e.g. ${r.invalidSamples.slice(0, 5).map(esc).join(', ')}</div>` : ''}`;
      fileText = ''; $('#paste', box).value = ''; $('#fname', box).innerHTML = '';
      if (location.hash.startsWith('#/contacts')) loadContacts();
    });
  });
}
function addContactModal() {
  modal(`<h2>Add contact</h2><label>Phone (with country code, or local)</label><input id="p"><label>Name</label><input id="n"><label>Tags</label><input id="t" placeholder="vip, retail">
    <div class="modal-actions"><button data-close>Cancel</button><button class="primary" id="go">Save</button></div>`, box => {
    $('#go', box).onclick = e => busy(e.target, async () => { await api('/contacts', { body: { phone: $('#p', box).value, name: $('#n', box).value, tags: $('#t', box).value } }); closeModal(); toast('Saved'); contacts(); });
  });
}
function editContactModal(c) {
  modal(`<h2>+${esc(c.phone)}</h2><label>Name</label><input id="n" value="${esc(c.name)}"><label>Tags (comma separated)</label><input id="t" value="${esc(c.tags.join(', '))}">
    <label><input type="checkbox" id="o" ${c.opted_out ? 'checked' : ''}> Opted out (will never receive campaigns)</label>
    <div class="modal-actions"><button class="danger" id="del" style="margin-right:auto">Delete</button><a class="btn" href="#/inbox/${esc(c.phone)}" onclick="closeModal()">Chat</a><button data-close>Cancel</button><button class="primary" id="go">Save</button></div>`, box => {
    $('#go', box).onclick = e => busy(e.target, async () => { await api('/contacts/' + c.id, { method: 'PATCH', body: { name: $('#n', box).value, tags: $('#t', box).value, opted_out: $('#o', box).checked } }); closeModal(); toast('Saved'); loadContacts(); });
    $('#del', box).onclick = e => busy(e.target, async () => { await api('/contacts/bulk', { body: { action: 'delete', ids: [c.id] } }); closeModal(); toast('Deleted'); loadContacts(); });
  });
}

/* ================= templates ================= */
async function templates() {
  const list = await api('/templates');
  view().innerHTML = `
    <div class="head"><h1>Message templates</h1><div class="row">
      <a class="btn" href="https://business.facebook.com/wa/manage/message-templates/" target="_blank" rel="noopener">Create template in Meta ↗</a>
      <button class="primary" id="sync">↻ Sync from WhatsApp</button></div></div>
    <div class="alert info">WhatsApp only allows <b>pre-approved templates</b> for promotional messages. Create them in Meta WhatsApp Manager
      (category <b>Marketing</b>), wait for approval (usually minutes), then click <b>Sync</b>. Use variables like <code>{{1}}</code> for personalisation.</div>
    ${list.length ? `<div class="tpl-list">${list.map(t => `<div class="card tpl">
      <div class="row"><b class="grow">${esc(t.name)}</b>${statusPill(t.status)}</div>
      <small>${esc(t.category)} · ${esc(t.language)}${t.info.header ? ' · header: ' + esc(t.info.header.format.toLowerCase()) : ''}${t.info.buttons.length ? ` · ${t.info.buttons.length} button(s)` : ''}</small>
      <div class="body">${esc(t.info.body.text)}</div>
      ${t.info.unsupported.length ? `<small style="color:var(--red)">Not supported here: ${esc(t.info.unsupported.join(', '))}</small>` : ''}
      ${t.status === 'APPROVED' && !t.info.unsupported.length ? `<a class="btn primary" href="#/new?tpl=${encodeURIComponent(t.id)}" style="align-self:flex-start">Use in campaign</a>` : ''}
    </div>`).join('')}</div>` : '<div class="card empty">No templates yet. Make sure Settings are filled in, then click <b>Sync from WhatsApp</b>.</div>'}`;
  $('#sync').onclick = e => busy(e.target, async () => { const r = await api('/templates/sync', { body: {} }); toast(`Synced ${r.count} templates`); templates(); });
}

/* ================= new campaign ================= */
async function newCampaign() {
  const params = new URLSearchParams(location.hash.split('?')[1] || '');
  const [tpls, tags, fields, stats] = await Promise.all([api('/templates'), api('/tags'), api('/contacts/fields'), api('/stats')]);
  const approved = tpls.filter(t => t.status === 'APPROVED' && !t.info.unsupported.length);
  let prefill = null;
  if (params.get('copy')) { try { prefill = await api('/campaigns/' + params.get('copy')); } catch {} }
  const st = {
    tplId: params.get('tpl') || prefill?.template_id || approved[0]?.id || '',
    config: prefill?.config || { header: {}, body: {}, buttons: {} },
    audience: prefill?.audience || { mode: 'all', tags: [], exclude_tags: [] },
  };
  if (!approved.length) {
    view().innerHTML = `<div class="head"><h1>New campaign</h1></div><div class="card empty">You need at least one <b>approved</b> template first.<br><br><a class="btn primary" href="#/templates">Go to Templates</a></div>`;
    return;
  }
  const tokenChips = target => `<div class="chips">${fields.map(f => `<button type="button" class="chip" data-tok="${esc(f)}" data-target="${target}">{${esc(f)}}</button>`).join('')}</div>`;
  view().innerHTML = `
    <div class="head"><h1>New campaign</h1></div>
    ${!stats.configured ? '<div class="alert warn">WhatsApp credentials are not set — <a href="#/settings">open Settings</a>.</div>' : ''}
    <div class="grid-new">
      <div>
        <div class="card"><h2>1. Message</h2>
          <label>Campaign name</label><input id="cname" placeholder="e.g. Diwali sale – Nov" value="${esc(prefill ? prefill.name + ' (copy)' : '')}">
          <label>Template</label><select id="tpl">${approved.map(t => `<option value="${esc(t.id)}" ${t.id === st.tplId ? 'selected' : ''}>${esc(t.name)} (${esc(t.language)}, ${esc(t.category.toLowerCase())})</option>`).join('')}</select>
          <div id="vars"></div>
        </div>
        <div class="card"><h2>2. Audience</h2>
          <label><input type="radio" name="aud" value="all" ${st.audience.mode !== 'tags' ? 'checked' : ''}> All subscribed contacts</label>
          <label><input type="radio" name="aud" value="tags" ${st.audience.mode === 'tags' ? 'checked' : ''}> Only contacts with these tags</label>
          <div id="taginc" style="margin-left:22px">${tags.length ? tags.map(t => `<label style="display:inline-block;font-weight:400;margin:4px 12px 4px 0"><input type="checkbox" class="inc" value="${esc(t.tag)}" ${st.audience.tags?.includes(t.tag) ? 'checked' : ''}> ${esc(t.tag)} <span class="muted">(${fmt(t.active)})</span></label>`).join('') : '<small class="muted">No tags yet — tag contacts when importing.</small>'}</div>
          ${tags.length ? `<label>Exclude contacts with tags <span class="muted">(optional)</span></label><div>${tags.map(t => `<label style="display:inline-block;font-weight:400;margin:4px 12px 4px 0"><input type="checkbox" class="exc" value="${esc(t.tag)}" ${st.audience.exclude_tags?.includes(t.tag) ? 'checked' : ''}> ${esc(t.tag)}</label>`).join('')}</div>` : ''}
          <div class="alert info" style="margin:14px 0 0" id="audcount">Counting…</div>
        </div>
        <div class="card"><h2>3. Send</h2>
          <label><input type="radio" name="when" value="now" checked> Send now</label>
          <label><input type="radio" name="when" value="later"> Schedule for later</label>
          <input type="datetime-local" id="sched" style="max-width:260px;margin-left:22px" disabled>
          <div class="row" style="margin-top:18px"><span class="grow"></span><button class="primary" id="launch">Launch campaign</button></div>
        </div>
      </div>
      <div style="position:sticky;top:20px">
        <div class="card"><h2>Preview</h2><div class="phone" id="preview"></div>
          <small class="muted">Preview uses a sample contact. Fields like {name} are filled in per customer.</small></div>
        <div class="card"><h2>Send a test first</h2>
          <div class="field-inline"><input id="testnum" placeholder="Your WhatsApp number"><button id="testbtn">Send test</button></div>
          <small class="muted">Always test before sending to thousands of people.</small></div>
      </div>
    </div>`;

  const tplById = id => approved.find(t => t.id === id);
  function renderVars() {
    const t = tplById($('#tpl').value); const info = t.info; const cfg = st.config;
    let h = '';
    if (info.header && ['IMAGE', 'VIDEO', 'DOCUMENT'].includes(info.header.format)) {
      h += `<label>Header ${info.header.format.toLowerCase()} link <span class="muted">(public https URL)</span></label><input data-k="media_link" value="${esc(cfg.media_link || '')}" placeholder="https://example.com/offer.jpg">`;
      if (info.header.format === 'DOCUMENT') h += `<label>File name shown to customer</label><input data-k="media_filename" value="${esc(cfg.media_filename || '')}" placeholder="Catalogue.pdf">`;
    }
    (info.header?.vars || []).forEach(v => { h += `<label>Header variable {{${esc(v)}}}</label><input data-sec="header" data-v="${esc(v)}" id="h_${esc(v)}" value="${esc(cfg.header?.[v] ?? '')}">${tokenChips('h_' + v)}`; });
    info.body.vars.forEach(v => { h += `<label>Body variable {{${esc(v)}}}</label><input data-sec="body" data-v="${esc(v)}" id="b_${esc(v)}" value="${esc(cfg.body?.[v] ?? (v === '1' || v === 'name' ? '{name}' : ''))}" placeholder="Fixed text or {name}">${tokenChips('b_' + v)}`; });
    info.buttons.filter(b => b.needsParam).forEach(b => {
      h += `<label>Button "${esc(b.text)}" ${b.type === 'COPY_CODE' ? 'coupon code' : 'URL ending'} ${b.type === 'URL' ? `<span class="muted">${esc(b.url)}</span>` : ''}</label><input data-sec="buttons" data-v="${b.index}" id="btn_${b.index}" value="${esc(cfg.buttons?.[b.index] ?? '')}">${tokenChips('btn_' + b.index)}`;
    });
    if (!h) h = '<p class="muted">This template has no variables — the same message goes to everyone.</p>';
    else h = '<p class="muted" style="margin-bottom:0">Type fixed text, or click a field to personalise. Empty values become "' + esc(stats.fallbackName || 'Customer') + '".</p>' + h;
    $('#vars').innerHTML = h;
    $$('#vars input').forEach(i => i.oninput = () => { readVars(); renderPreview(); });
    $$('#vars .chip').forEach(c => c.onclick = () => { const i = $('#' + c.dataset.target); i.value += `{${c.dataset.tok}}`; i.dispatchEvent(new Event('input')); i.focus(); });
    readVars(); renderPreview();
  }
  function readVars() {
    const cfg = { header: {}, body: {}, buttons: {} };
    $$('#vars input').forEach(i => { if (i.dataset.k) cfg[i.dataset.k] = i.value.trim(); else cfg[i.dataset.sec][i.dataset.v] = i.value; });
    st.config = cfg;
  }
  const sample = { name: 'Ravi Kumar', first_name: 'Ravi', phone: '919876543210' };
  const fill = v => (String(v ?? '').replace(/\{([a-z0-9_]+)\}/gi, (_, k) => sample[k.toLowerCase()] ?? `[${k}]`).trim()) || 'Customer';
  function renderPreview() {
    const t = tplById($('#tpl').value), info = t.info, cfg = st.config;
    const sub = (text, sec) => esc(text).replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (_, v) => `<b>${esc(fill(cfg[sec]?.[v]))}</b>`);
    let h = '<div class="bubble">';
    if (info.header) {
      if (info.header.format === 'TEXT') h += `<div class="hdr">${sub(info.header.text, 'header')}</div>`;
      else if (info.header.format === 'IMAGE' && cfg.media_link) h += `<div class="media" style="background-image:url('${esc(cfg.media_link).replace(/'/g, '%27')}')"></div>`;
      else h += `<div class="media">${esc(info.header.format.toLowerCase())}</div>`;
    }
    h += sub(info.body.text, 'body').replace(/\*([^*\n]+)\*/g, '<b>$1</b>').replace(/_([^_\n]+)_/g, '<i>$1</i>');
    if (info.footer) h += `<div class="ftr">${esc(info.footer)}</div>`;
    h += '</div>' + info.buttons.map(b => `<div class="bubble-btn">${esc(b.text)}</div>`).join('');
    $('#preview').innerHTML = h;
  }
  function readAudience() {
    st.audience = { mode: $('input[name=aud]:checked').value, tags: $$('.inc:checked').map(c => c.value), exclude_tags: $$('.exc:checked').map(c => c.value) };
  }
  let ct;
  async function countAudience() {
    readAudience();
    clearTimeout(ct); ct = setTimeout(async () => {
      try { const r = await api('/campaigns/audience-count', { body: { audience: st.audience } }); st.count = r.count;
        $('#audcount').innerHTML = `<b>${fmt(r.count)}</b> subscribed contacts will receive this message (opted-out contacts are always excluded).`; }
      catch (e) { st.count = 0; $('#audcount').textContent = e.message; }
    }, 200);
  }
  $('#tpl').onchange = () => { st.config = { header: {}, body: {}, buttons: {} }; renderVars(); };
  $$('input[name=aud], .inc, .exc').forEach(i => i.onchange = countAudience);
  $$('input[name=when]').forEach(i => i.onchange = () => { $('#sched').disabled = $('input[name=when]:checked').value !== 'later'; });
  $('#testbtn').onclick = e => busy(e.target, async () => {
    readVars();
    const r = await api('/test-send', { body: { phone: $('#testnum').value, template_id: $('#tpl').value, config: st.config } });
    toast(`Test sent to +${r.phone} — check your WhatsApp`);
  });
  $('#launch').onclick = async e => {
    readVars(); readAudience();
    const name = $('#cname').value.trim();
    if (!name) return toast('Give the campaign a name', true);
    const later = $('input[name=when]:checked').value === 'later';
    let schedule_at = null;
    if (later) { if (!$('#sched').value) return toast('Pick a date and time', true); schedule_at = new Date($('#sched').value).toISOString(); }
    const t = tplById($('#tpl').value);
    if (!await confirmBox('Launch campaign?', `Send template <b>${esc(t.name)}</b> to <b>${fmt(st.count)}</b> contacts ${later ? 'on <b>' + esc(when(schedule_at)) + '</b>' : '<b>now</b>'}?<br><br><small class="muted">Each delivered marketing message is billed by Meta to your WhatsApp Business account.</small>`, 'Launch')) return;
    busy(e.target, async () => {
      const r = await api('/campaigns', { body: { name, template_id: t.id, config: st.config, audience: st.audience, schedule_at } });
      toast(r.status === 'scheduled' ? 'Campaign scheduled' : 'Campaign started');
      go('#/campaign/' + r.id);
    });
  };
  renderVars(); countAudience();
}

/* ================= campaigns ================= */
async function campaigns() {
  const list = await api('/campaigns');
  view().innerHTML = `<div class="head"><h1>Campaigns</h1><a class="btn primary" href="#/new">+ New campaign</a></div><div class="card">${campaignTable(list)}</div>`;
  if (list.some(c => ['running', 'scheduled'].includes(c.status))) refreshTimer = setInterval(() => location.hash.startsWith('#/campaigns') && campaigns().catch(() => {}), 5000);
}

let detailFilter = '';
async function campaignDetail(id) {
  const c = await api(`/campaigns/${id}` + (detailFilter ? '?status=' + detailFilter : ''));
  const k = c.counts, sent = sentOf(k), processed = c.total - k.queued - k.sending;
  const actions = [];
  if (['running', 'scheduled'].includes(c.status)) actions.push('<button data-a="pause">⏸ Pause</button>');
  if (c.status === 'paused' || c.status === 'scheduled') actions.push(`<button class="primary" data-a="resume">▶ ${c.status === 'scheduled' ? 'Send now' : 'Resume'}</button>`);
  if (k.failed) actions.push(`<button data-a="retry-failed">↻ Retry ${fmt(k.failed)} failed</button>`);
  if (!['completed', 'cancelled'].includes(c.status)) actions.push('<button class="danger" data-a="cancel">Cancel</button>');
  view().innerHTML = `
    <div class="head"><div><a href="#/campaigns">← Campaigns</a><h1>${esc(c.name)} ${statusPill(c.status)}</h1>
      <small class="muted">Template <b>${esc(c.template_name)}</b> (${esc(c.template_lang)}) · created ${when(c.created_at)}${c.scheduled_at ? ' · scheduled ' + when(c.scheduled_at) : ''}${c.finished_at ? ' · finished ' + when(c.finished_at) : ''}</small></div>
      <div class="row">${actions.join('')}<a class="btn" href="#/new?copy=${c.id}">Duplicate</a>
      ${['completed', 'cancelled', 'paused'].includes(c.status) ? '<button class="danger" id="del">Delete</button>' : ''}</div></div>
    ${c.note ? `<div class="alert ${/automatically/.test(c.note) ? 'err' : 'warn'}">${esc(c.note)}</div>` : ''}
    <div class="card"><div class="row" style="margin-bottom:8px"><b>${pct(processed, c.total)}</b> processed (${fmt(processed)} of ${fmt(c.total)})</div>${progressBar(k)}</div>
    <div class="kpis">
      <div class="kpi"><b>${fmt(c.total)}</b><span>Recipients</span></div>
      <div class="kpi"><b>${fmt(k.queued + k.sending)}</b><span>Waiting</span></div>
      <div class="kpi"><b>${fmt(sent)}</b><span>Sent</span></div>
      <div class="kpi"><b>${fmt(k.delivered + k.read)}</b><span>Delivered · ${pct(k.delivered + k.read, sent)}</span></div>
      <div class="kpi"><b>${fmt(k.read)}</b><span>Read · ${pct(k.read, sent)}</span></div>
      <div class="kpi"><b>${fmt(k.failed)}</b><span>Failed</span></div>
      <div class="kpi"><b>${fmt(k.skipped + k.cancelled)}</b><span>Skipped / cancelled</span></div>
    </div>
    ${c.errors.length ? `<div class="card"><h2>Why messages failed</h2><table><tbody>${c.errors.map(e => `<tr><td>${esc(e.error || 'Unknown')}</td><td class="num" style="width:90px">${fmt(e.n)}</td></tr>`).join('')}</tbody></table></div>` : ''}
    <div class="card"><div class="head" style="margin-bottom:8px"><h2 style="margin:0">Messages</h2><div class="row">
      <select id="flt" style="width:auto">${['', 'queued', 'sent', 'delivered', 'read', 'failed', 'skipped', 'cancelled'].map(s => `<option value="${s}" ${s === detailFilter ? 'selected' : ''}>${s || 'All statuses'}</option>`).join('')}</select>
      <a class="btn" href="/api/campaigns/${c.id}/export${detailFilter ? '?status=' + detailFilter : ''}">Download CSV</a></div></div>
      ${c.messages.length ? `<div class="table-wrap"><table><thead><tr><th>Phone</th><th>Name</th><th>Status</th><th>Sent</th><th>Delivered</th><th>Read</th><th>Error</th></tr></thead><tbody>
      ${c.messages.map(m => `<tr><td>+${esc(m.phone)}</td><td>${esc(m.name || '')}</td><td>${statusPill(m.status)}</td><td><small>${when(m.sent_at)}</small></td><td><small>${when(m.delivered_at)}</small></td><td><small>${when(m.read_at)}</small></td><td><small>${esc(m.error || '')}</small></td></tr>`).join('')}
      </tbody></table></div><small class="muted">Showing latest 100 — download CSV for the full list.</small>` : '<div class="empty">No messages with this status.</div>'}</div>`;
  $$('[data-a]').forEach(b => b.onclick = async () => {
    const a = b.dataset.a;
    if (a === 'cancel' && !await confirmBox('Cancel campaign?', 'Messages not yet sent will not be sent. This cannot be undone.', 'Cancel campaign', true)) return;
    busy(b, async () => { const r = await api(`/campaigns/${id}/${a}`, { body: {} }); if (r.requeued !== undefined) toast(`${r.requeued} messages queued again`); campaignDetail(id); });
  });
  $('#flt').onchange = e => { detailFilter = e.target.value; campaignDetail(id); };
  const del = $('#del'); if (del) del.onclick = async () => {
    if (!await confirmBox('Delete campaign?', 'This removes the campaign and its delivery report.', 'Delete', true)) return;
    await api('/campaigns/' + id, { method: 'DELETE' }); toast('Deleted'); go('#/campaigns');
  };
  clearInterval(refreshTimer);
  if (['running', 'scheduled'].includes(c.status) || k.sent > 0) {
    refreshTimer = setInterval(() => { if (location.hash === '#/campaign/' + id && !$('#modal').offsetParent) campaignDetail(id).catch(() => {}); }, ['running'].includes(c.status) ? 3000 : 15000);
  }
}

/* ================= inbox ================= */
async function inbox(phone) {
  const convs = await api('/inbox');
  view().innerHTML = `<div class="head"><h1>Inbox</h1><small class="muted">Customer replies arrive here via the webhook. You can reply with free text within 24 hours of the customer's last message.</small></div>
    <div class="inbox"><div class="conv-list">${convs.length ? convs.map(c => `<div class="conv ${c.phone === phone ? 'active' : ''}" data-p="${esc(c.phone)}">
      <div class="row"><b class="grow">${esc(c.contact_name || c.profile_name || '+' + c.phone)}</b><small class="muted">${esc(when(c.last?.created_at))}</small></div>
      <div class="preview">${c.last?.direction === 'out' ? 'You: ' : ''}${esc(c.last?.body || '')}</div></div>`).join('') : '<div class="empty">No replies yet.</div>'}</div>
      <div class="thread" id="thread">${phone ? '' : '<div class="empty" style="margin:auto">Select a conversation</div>'}</div></div>`;
  $$('.conv').forEach(el => el.onclick = () => go('#/inbox/' + el.dataset.p));
  if (phone) loadThread(phone);
  refreshTimer = setInterval(() => { if (location.hash.startsWith('#/inbox') && !document.activeElement?.matches('textarea')) phone ? loadThread(phone, true) : inbox().catch(() => {}); }, 8000);
}
async function loadThread(phone, quiet) {
  const d = await api('/inbox/' + encodeURIComponent(phone));
  const lastIn = [...d.messages].reverse().find(m => m.direction === 'in');
  const open = lastIn && Date.now() - new Date(lastIn.created_at) < 24 * 3600 * 1000;
  const el = $('#thread'); if (!el) return;
  const draft = $('#reply')?.value || '';
  el.innerHTML = `<div style="padding:10px 14px;border-bottom:1px solid var(--line)" class="row"><b class="grow">${esc(d.contact?.name || lastIn?.name || '')} +${esc(phone)}</b>
      ${d.contact?.opted_out ? '<span class="pill red">opted out</span>' : ''}</div>
    <div class="msgs" id="msgs">${d.messages.map(m => `<div class="msg ${m.direction}">${esc(m.body)}<time>${when(m.created_at)}${m.direction === 'out' && m.status ? ' · ' + esc(m.status) : ''}</time></div>`).join('')}</div>
    ${open ? `<div class="composer"><textarea id="reply" placeholder="Type a reply…">${esc(draft)}</textarea><button class="primary" id="send">Send</button></div>`
      : '<div class="composer muted">The 24-hour reply window is closed. Send a template via a campaign to restart the conversation.</div>'}`;
  const msgs = $('#msgs'); msgs.scrollTop = msgs.scrollHeight;
  const send = $('#send');
  if (send) {
    const doSend = () => busy(send, async () => { const text = $('#reply').value.trim(); if (!text) return; await api(`/inbox/${encodeURIComponent(phone)}/reply`, { body: { text } }); $('#reply').value = ''; loadThread(phone); });
    send.onclick = doSend;
    $('#reply').onkeydown = e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); doSend(); } };
  }
}

/* ================= settings ================= */
async function settings() {
  const s = await api('/settings');
  view().innerHTML = `
    <div class="head"><h1>Settings</h1></div>
    <form class="card" id="sf"><h2>WhatsApp Cloud API connection</h2>
      <p class="muted" style="margin-top:0">Find these in <a href="https://developers.facebook.com/apps" target="_blank" rel="noopener">Meta for Developers</a> → your app → <b>WhatsApp → API Setup</b>. Use a <b>permanent System User token</b> (Business Settings → System users) — the temporary token expires in 24 hours.</p>
      <div class="grid2">
        <div><label>Phone Number ID</label><input name="phone_number_id" value="${esc(s.phone_number_id)}" placeholder="1234567890…"></div>
        <div><label>WhatsApp Business Account ID</label><input name="waba_id" value="${esc(s.waba_id)}" placeholder="1029384756…"></div>
      </div>
      <label>Access token ${s.access_token_set ? '<span class="pill green">saved</span>' : ''}</label><input name="access_token" value="${esc(s.access_token)}" placeholder="EAAG…" autocomplete="off">
      <div class="grid2">
        <div><label>App secret <span class="muted">(recommended — verifies webhooks really come from Meta)</span> ${s.app_secret_set ? '<span class="pill green">saved</span>' : ''}</label><input name="app_secret" value="${esc(s.app_secret)}" autocomplete="off"></div>
        <div><label>Graph API version</label><input name="api_version" value="${esc(s.api_version)}"></div>
      </div>
      <div class="row" style="margin-top:16px"><button class="primary">Save</button><button type="button" id="test">Test connection</button><span id="testres"></span></div>
    </form>
    <div class="card"><h2>Webhook (delivery receipts, replies, STOP opt-outs)</h2>
      <p class="muted" style="margin-top:0">In your Meta app → <b>WhatsApp → Configuration → Webhook</b>, click Edit and paste these. Then subscribe to the <b>messages</b> field. The URL must be <b>https</b> (it will be once deployed with SSL).</p>
      <label>Callback URL</label><div class="copy"><input readonly value="${esc(s.webhook_url)}"><button type="button" data-copy>Copy</button></div>
      <label>Verify token</label><div class="copy"><input readonly value="${esc(s.verify_token)}"><button type="button" data-copy>Copy</button></div>
    </div>
    <form class="card" id="sf2"><h2>Sending</h2>
      <div class="grid2">
        <div><label>Messages per second <span class="muted">(1–80, default 20)</span></label><input name="send_rate" type="number" min="1" max="80" value="${esc(s.send_rate)}"></div>
        <div><label>Max messages per 24h <span class="muted">(your Meta tier; 0 = no limit)</span></label><input name="daily_limit" type="number" min="0" value="${esc(s.daily_limit)}"></div>
        <div><label>Default country code <span class="muted">(added to local numbers)</span></label><input name="default_country_code" value="${esc(s.default_country_code)}"></div>
        <div><label>Fallback for empty name/fields</label><input name="fallback_name" value="${esc(s.fallback_name)}"></div>
      </div>
      <label>Opt-out keywords <span class="muted">(customer replies with any of these → never messaged again)</span></label><input name="optout_keywords" value="${esc(s.optout_keywords)}">
      <label>Opt-in keywords <span class="muted">(re-subscribe)</span></label><input name="optin_keywords" value="${esc(s.optin_keywords)}">
      <div class="row" style="margin-top:16px"><button class="primary">Save</button></div>
    </form>
    <form class="card" id="pw"><h2>Change admin password</h2><div class="grid2">
      <div><label>Current password</label><input type="password" name="current" autocomplete="current-password"></div>
      <div><label>New password</label><input type="password" name="password" minlength="8" autocomplete="new-password"></div></div>
      <div class="row" style="margin-top:16px"><button>Change password</button></div></form>`;
  const save = form => async e => {
    e.preventDefault();
    await busy(e.submitter || $('button.primary', form), async () => { await api('/settings', { body: Object.fromEntries(new FormData(form)) }); toast('Saved'); });
  };
  $('#sf').onsubmit = save($('#sf')); $('#sf2').onsubmit = save($('#sf2'));
  $('#test').onclick = e => busy(e.target, async () => {
    await api('/settings', { body: Object.fromEntries(new FormData($('#sf'))) });
    try {
      const r = await api('/settings/test', { body: {} });
      $('#testres').innerHTML = `<span class="pill green">Connected</span> ${esc(r.info.verified_name || '')} ${esc(r.info.display_phone_number || '')} · quality: ${esc(r.info.quality_rating || 'n/a')} · templates: ${esc(r.templates)}`;
    } catch (err) { $('#testres').innerHTML = `<span class="pill red">Failed</span> ${esc(err.message)}`; }
  });
  $$('[data-copy]').forEach(b => b.onclick = () => { navigator.clipboard?.writeText(b.previousElementSibling.value); toast('Copied'); });
  $('#pw').onsubmit = async e => { e.preventDefault(); await busy(e.submitter, async () => { await api('/settings/password', { body: Object.fromEntries(new FormData(e.target)) }); e.target.reset(); toast('Password changed'); }); };
}

boot().catch(e => { document.body.innerHTML = `<div class="alert err" style="margin:40px">${esc(e.message)}</div>`; });
