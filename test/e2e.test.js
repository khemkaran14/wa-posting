'use strict';
// End-to-end test against a fake WhatsApp Cloud API.
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const sent = [];
const calls = {};
const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', d => body += d);
  req.on('end', () => {
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'POST' && req.url.endsWith('/111/media')) {
      calls.media = { ct: req.headers['content-type'], body };
      return res.end(JSON.stringify({ id: 'media123' }));
    }
    if (req.method === 'POST' && req.url.includes('/APPID/uploads?')) { calls.session = req.url; return res.end(JSON.stringify({ id: 'upload:abc' })); }
    if (req.method === 'POST' && req.url.endsWith('/upload:abc')) {
      calls.upload = { offset: req.headers.file_offset, auth: req.headers.authorization, len: body.length };
      return res.end(JSON.stringify({ h: 'HANDLE1' }));
    }
    if (req.method === 'POST' && req.url.endsWith('/222/message_templates')) {
      calls.create = JSON.parse(body);
      calls.n = (calls.n || 8) + 1;
      return res.end(JSON.stringify({ id: 't' + calls.n, status: 'PENDING', category: 'MARKETING' }));
    }
    if (req.method === 'DELETE' && req.url.includes('/222/message_templates?')) { calls.del = req.url; return res.end(JSON.stringify({ success: true })); }
    if (req.url.includes('/message_templates')) {
      return res.end(JSON.stringify({ data: [
        { id: 't1', name: 'diwali_offer', language: 'en', status: 'APPROVED', category: 'MARKETING',
          components: [{ type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text: 'Hi {{1}}, get {{2}} off!' },
            { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Shop', url: 'https://shop.example/{{1}}' }, { type: 'COPY_CODE', text: 'Copy code' }] }] },
        { id: 't2', name: 'named_tpl', language: 'en_US', status: 'APPROVED', category: 'MARKETING', parameter_format: 'NAMED',
          components: [{ type: 'BODY', text: 'Hello {{customer}} from {{city}}' }] },
      ] }));
    }
    if (req.url.endsWith('/messages')) {
      const p = JSON.parse(body);
      sent.push(p);
      if (p.to === '910000000001') { res.statusCode = 400; return res.end(JSON.stringify({ error: { code: 131026, message: 'undeliverable' } })); }
      return res.end(JSON.stringify({ messages: [{ id: 'wamid.' + sent.length }] }));
    }
    res.end(JSON.stringify({ display_phone_number: '+91 99999', verified_name: 'Test Shop', quality_rating: 'GREEN' }));
  });
});

let base, cookie = '';
async function call(p, body, method) {
  const r = await fetch(base + p, { method: method || (body ? 'POST' : 'GET'), headers: { 'Content-Type': 'application/json', cookie }, body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  const t = await r.text();
  try { return { status: r.status, data: JSON.parse(t) }; } catch { return { status: r.status, data: t }; }
}
const wait = ms => new Promise(r => setTimeout(r, ms));

test('full flow', async () => {
  await new Promise(r => mock.listen(0, r));
  process.env.WA_GRAPH_BASE = 'http://127.0.0.1:' + mock.address().port;
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wap-'));
  const { app } = require('../src/server');
  const worker = require('../src/worker');
  const srv = app.listen(0); base = 'http://127.0.0.1:' + srv.address().port;
  worker.start();

  assert.equal((await call('/api/stats')).status, 401);
  assert.equal((await call('/api/auth/state')).data.setupNeeded, true);
  assert.equal((await call('/api/auth/setup', { password: 'secret123' })).status, 200);
  assert.equal((await call('/api/auth/state')).data.loggedIn, true);

  await call('/api/settings', { phone_number_id: '111', waba_id: '222', access_token: 'EAAtoken1234', default_country_code: '91' });
  const s = (await call('/api/settings')).data;
  assert.match(s.access_token, /•/);
  assert.equal((await call('/api/settings/test', {})).data.info.verified_name, 'Test Shop');
  assert.equal((await call('/api/templates/sync', {})).data.count, 2);

  const csv = 'Name,Mobile Number,City\n"Ravi, K",98765 43210,Pune\nPriya,+91 98765-43211,Delhi\nBad,123,X\nDup,9876543210,Y\nFail,+91 0000000001,Z\n';
  const imp = (await call('/api/contacts/import', { text: csv, tags: 'Diwali List' })).data;
  assert.deepEqual([imp.added, imp.invalid, imp.duplicatesInFile], [3, 1, 1]);
  const pasted = (await call('/api/contacts/import', { text: '9123456789\n9123456780 Amit', tags: 'walkin' })).data;
  assert.equal(pasted.added, 2);
  const tags = (await call('/api/tags')).data.map(t => t.tag);
  assert.deepEqual(tags, ['diwali-list', 'walkin']);

  // validation: image header needs a link
  const bad = await call('/api/campaigns', { name: 'x', template_id: 't1', config: {}, audience: { mode: 'all' } });
  assert.equal(bad.status, 400);

  const cnt = (await call('/api/campaigns/audience-count', { audience: { mode: 'tags', tags: ['diwali-list'] } })).data.count;
  assert.equal(cnt, 3);
  const c = (await call('/api/campaigns', { name: 'Diwali', template_id: 't1',
    config: { media_link: 'https://x/img.jpg', body: { 1: '{first_name}', 2: '20%' }, buttons: { 0: '{city}', 1: 'DIWALI20' } },
    audience: { mode: 'tags', tags: ['diwali-list'] } })).data;
  assert.equal(c.total, 3);
  for (let i = 0; i < 30; i++) { await wait(200); if ((await call('/api/campaigns/' + c.id)).data.status === 'completed') break; }
  const d = (await call('/api/campaigns/' + c.id)).data;
  assert.equal(d.status, 'completed');
  assert.equal(d.counts.sent, 2); assert.equal(d.counts.failed, 1);
  assert.match(d.errors[0].error, /131026/);

  const ravi = sent.find(p => p.to === '919876543210');
  const comps = ravi.template.components;
  assert.equal(comps[0].parameters[0].image.link, 'https://x/img.jpg');
  assert.deepEqual(comps[1].parameters.map(p => p.text), ['Ravi,', '20%']);
  assert.equal(comps[2].parameters[0].text, 'Pune');
  assert.equal(comps[3].parameters[0].coupon_code, 'DIWALI20');

  // webhook: delivered + read, then STOP reply
  const wamid = d.messages.find(m => m.phone === '919876543210');
  const st = (status, id) => ({ entry: [{ changes: [{ value: { statuses: [{ id, status, timestamp: String(Math.floor(Date.now() / 1000)) }] } }] }] });
  await call('/webhook', st('read', ravi && 'wamid.' + (sent.indexOf(ravi) + 1)));
  await call('/webhook', st('delivered', 'wamid.' + (sent.indexOf(ravi) + 1))); // out-of-order: must not downgrade
  const after = (await call('/api/campaigns/' + c.id)).data.messages.find(m => m.phone === '919876543210');
  assert.equal(after.status, 'read');
  await call('/webhook', { entry: [{ changes: [{ value: { contacts: [{ wa_id: '919876543211', profile: { name: 'Priya' } }],
    messages: [{ from: '919876543211', id: 'in1', type: 'text', text: { body: 'stop' }, timestamp: '1700000000' }] } }] }] });
  const priya = (await call('/api/contacts?q=919876543211')).data.rows[0];
  assert.equal(priya.opted_out, 1);
  assert.equal((await call('/api/inbox')).data[0].phone, '919876543211');

  // opted-out excluded from new audiences; named-parameter template
  assert.equal((await call('/api/campaigns/audience-count', { audience: { mode: 'all' } })).data.count, 4);
  const c2 = (await call('/api/campaigns', { name: 'Named', template_id: 't2', config: { body: { customer: '{name}', city: '{city}' } }, audience: { mode: 'tags', tags: ['walkin'] } })).data;
  for (let i = 0; i < 30; i++) { await wait(200); if ((await call('/api/campaigns/' + c2.id)).data.status === 'completed') break; }
  const amit = sent.find(p => p.to === '919123456780');
  assert.deepEqual(amit.template.components[0].parameters, [{ type: 'text', parameter_name: 'customer', text: 'Amit' }, { type: 'text', parameter_name: 'city', text: 'Customer' }]);

  // retry failed + export
  assert.equal((await call(`/api/campaigns/${c.id}/retry-failed`, {})).data.requeued, 1);
  const exp = await call(`/api/campaigns/${c.id}/export`);
  assert.match(exp.data, /phone,name,status/);

  // scheduled campaign stays scheduled
  const c3 = (await call('/api/campaigns', { name: 'Later', template_id: 't2', config: {}, audience: { mode: 'all' }, schedule_at: new Date(Date.now() + 3600e3).toISOString() })).data;
  assert.equal(c3.status, 'scheduled');

  // webhook verification
  const s2 = (await call('/api/settings')).data;
  const v = await fetch(`${base}/webhook?hub.mode=subscribe&hub.verify_token=${s2.verify_token}&hub.challenge=42`);
  assert.equal(await v.text(), '42');

  // ---- Excel import
  const xlsx = fs.readFileSync(path.join(__dirname, 'fixtures', 'contacts.xlsx')).toString('base64');
  const xi = (await call('/api/contacts/import', { file_base64: xlsx, filename: 'contacts.xlsx', tags: 'excel' })).data;
  assert.equal(xi.added + xi.updated, 3, JSON.stringify(xi));
  assert.equal(xi.invalid, 1);
  const ravi2 = (await call('/api/contacts?q=919876543210')).data.rows[0];
  assert.equal(ravi2.fields.coupon, 'R10');
  assert.ok(ravi2.tags.includes('excel'));
  assert.match((await call('/api/contacts/import', { file_base64: 'AAAA', filename: 'old.xls' })).data.error, /xls/);

  // ---- header media upload and sending with a media id
  const png = Buffer.from('89504e470d0a1a0a', 'hex').toString('base64');
  const m = (await call('/api/media', { filename: 'offer.png', mime: 'image/png', data_base64: png })).data;
  assert.equal(m.id, 'media123');
  assert.match(calls.media.ct, /multipart\/form-data/);
  assert.match(calls.media.body, /messaging_product/);
  assert.equal((await call('/api/media', { filename: 'x.exe', mime: 'application/x-msdownload', data_base64: png })).status, 400);
  const before = sent.length;
  const tm = await call('/api/test-send', { phone: '9876543210', template_id: 't1', config: { media_id: 'media123', body: { 1: '{name}', 2: '5%' } } });
  assert.equal(tm.status, 200, JSON.stringify(tm.data));
  assert.deepEqual(sent[before].template.components[0].parameters[0], { type: 'image', image: { id: 'media123' } });

  // ---- template creation
  const bad1 = await call('/api/templates', { name: 'x', body: '{{1}} hello' });
  assert.match(bad1.data.error, /start or end/);
  const bad2 = await call('/api/templates', { name: 'x', body: 'Hi {{1}} and {{3}} ok' , examples: ['a', 'b'] });
  assert.match(bad2.data.error, /without gaps/);
  const okT = await call('/api/templates', { name: 'Diwali Offer', category: 'MARKETING', language: 'en', header: { type: 'TEXT', text: 'Sale!' },
    body: 'Hi {{1}}, get {{2}} off today.', examples: ['Ravi', '20%'], footer: 'Reply STOP to unsubscribe',
    buttons: [{ type: 'QUICK_REPLY', text: 'Stop promotions' }, { type: 'URL', text: 'Shop', url: 'https://s.example/{{1}}', example: 'pune' },
      { type: 'PHONE_NUMBER', text: 'Call us', phone: '9876543210' }, { type: 'COPY_CODE', example: 'DIWALI20' }] });
  assert.equal(okT.status, 200, JSON.stringify(okT.data));
  assert.equal(calls.create.name, 'diwali_offer');
  assert.deepEqual(calls.create.components[1].example, { body_text: [['Ravi', '20%']] });
  const btns = calls.create.components[3].buttons;
  assert.deepEqual(btns[1].example, ['https://s.example/pune']);
  assert.equal(btns[2].phone_number, '+919876543210');
  assert.equal((await call('/api/templates')).data.find(t => t.id === 't9').status, 'PENDING');

  // media-header template needs the App ID, then uses the resumable upload handle
  const noApp = await call('/api/templates', { name: 'img_t', body: 'Hello there', header: { type: 'IMAGE', sample: { filename: 'a.png', mime: 'image/png', data_base64: png } } });
  assert.match(noApp.data.error, /App ID/);
  await call('/api/settings', { app_id: 'APPID' });
  const imgT = await call('/api/templates', { name: 'img_t', body: 'Hello there', header: { type: 'IMAGE', sample: { filename: 'a.png', mime: 'image/png', data_base64: png } } });
  assert.equal(imgT.status, 200, JSON.stringify(imgT.data));
  assert.equal(calls.upload.offset, '0');
  assert.match(calls.upload.auth, /^OAuth /);
  assert.deepEqual(calls.create.components[0], { type: 'HEADER', format: 'IMAGE', example: { header_handle: ['HANDLE1'] } });

  // ---- deletes (no JSON body)
  const dt = await call('/api/templates/t9', undefined, 'DELETE');
  assert.equal(dt.status, 200, JSON.stringify(dt.data));
  assert.match(calls.del, /name=diwali_offer/);
  await call(`/api/campaigns/${c3.id}/cancel`, {});
  assert.equal((await call(`/api/campaigns/${c3.id}`, undefined, 'DELETE')).status, 200);

  srv.close(); mock.close();
  setTimeout(() => process.exit(0), 100);
});
