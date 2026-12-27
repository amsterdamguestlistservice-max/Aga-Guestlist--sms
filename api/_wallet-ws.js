// api/_wallet-ws.js
//
// Keeps Apple Wallet passes up to date.
//
//   /wallet/v1/...            -> Apple's "pass web service" (iPhones register their
//                                pass here and fetch a newer version when told to)
//   POST ?fn=wallet-update    -> admin only: refresh (and optionally put a short
//                                message on) every pass of one party, then ping the phones
//
// Nothing here runs by itself: passes only change when an admin presses the button.

const http2 = require('http2');
const crypto = require('crypto');
const wallet = require('./_wallet');
const { isAdmin } = require('./_admin-auth');

function segs(req) {
  let p = req.query && req.query.p;
  if (Array.isArray(p)) p = p.join('/');
  return String(p || '').split('/').filter(Boolean);
}
function authed(req, serial) {
  const h = String(req.headers.authorization || '');
  const t = h.indexOf('ApplePass ') === 0 ? h.slice(10).trim() : '';
  const e = wallet.authToken(serial);
  return !!(t && e && t.length === e.length && crypto.timingSafeEqual(Buffer.from(t), Buffer.from(e)));
}
function ptypeOk(t) { return !!t && t === process.env.PASS_TYPE_ID; }

async function service(req, res) {
  if (!wallet.configured()) { res.status(503).end(); return; }
  const s = segs(req);
  if (s[0] !== 'v1') { res.status(404).end(); return; }
  const db = wallet.db();

  // POST /v1/log
  if (s[1] === 'log') { try { console.log('wallet log', JSON.stringify(req.body || {}).slice(0, 800)); } catch (e) { /* ignore */ } res.status(200).end(); return; }

  // GET /v1/passes/:passTypeId/:serial  -> the latest pass
  if (s[1] === 'passes' && s.length === 4 && req.method === 'GET') {
    const serial = s[3];
    if (!ptypeOk(s[2])) { res.status(404).end(); return; }
    if (!authed(req, serial)) { res.status(401).end(); return; }
    try {
      const buf = await wallet.buildForRequest(serial);
      if (!buf) { res.status(404).end(); return; }
      res.setHeader('Content-Type', 'application/vnd.apple.pkpass');
      res.setHeader('Last-Modified', new Date().toUTCString());
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).send(buf);
    } catch (e) { res.status(500).end(); }
    return;
  }

  if (s[1] === 'devices' && s[3] === 'registrations') {
    const device = s[2], ptype = s[4], serial = s[5];
    if (!device || !ptypeOk(ptype)) { res.status(404).end(); return; }

    // GET /v1/devices/:dev/registrations/:ptype?passesUpdatedSince=  -> which passes changed
    if (s.length === 5 && req.method === 'GET') {
      const { data } = await db.from('wallet_registrations').select('serial, updated_at').eq('device_id', device).eq('pass_type_id', ptype);
      const since = Number(req.query && req.query.passesUpdatedSince);
      const rows = (data || []).filter(function (r) { return !since || new Date(r.updated_at).getTime() > since; });
      if (!rows.length) { res.status(204).end(); return; }
      const last = Math.max.apply(null, rows.map(function (r) { return new Date(r.updated_at).getTime(); }));
      res.status(200).json({ serialNumbers: rows.map(function (r) { return r.serial; }), lastUpdated: String(last) });
      return;
    }

    if (s.length === 6) {
      if (!authed(req, serial)) { res.status(401).end(); return; }
      // POST -> register this phone for updates of this pass
      if (req.method === 'POST') {
        const token = String(req.body && req.body.pushToken || '').trim();
        if (!token) { res.status(400).end(); return; }
        const { data: old } = await db.from('wallet_registrations').select('id').eq('device_id', device).eq('pass_type_id', ptype).eq('serial', serial).maybeSingle();
        if (old) { await db.from('wallet_registrations').update({ push_token: token }).eq('id', old.id); res.status(200).end(); return; }
        await db.from('wallet_registrations').insert({ device_id: device, pass_type_id: ptype, serial: serial, push_token: token });
        res.status(201).end();
        return;
      }
      // DELETE -> the guest removed the pass
      if (req.method === 'DELETE') {
        await db.from('wallet_registrations').delete().eq('device_id', device).eq('pass_type_id', ptype).eq('serial', serial);
        res.status(200).end();
        return;
      }
    }
  }
  res.status(404).end();
}

// ---- APNs: an empty push tells the phone "ask for a newer pass" ----
function pushAll(tokens, topic) {
  return new Promise(function (resolve) {
    const out = { ok: 0, failed: 0, gone: [] };
    if (!tokens.length) { resolve(out); return; }
    let pem; try { pem = wallet.identityPem(); } catch (e) { out.failed = tokens.length; resolve(out); return; }
    let client;
    try { client = http2.connect('https://api.push.apple.com', { key: pem.key, cert: pem.cert }); } catch (e) { out.failed = tokens.length; resolve(out); return; }
    let left = tokens.length;
    const done = function () { if (--left === 0) { try { client.close(); } catch (e) { /* ignore */ } resolve(out); } };
    client.on('error', function () { /* per-request handlers report the failure */ });
    tokens.forEach(function (tok) {
      let status = 0, finished = false;
      const fin = function () { if (finished) return; finished = true; if (status === 200) out.ok++; else { out.failed++; if (status === 410 || status === 400) out.gone.push(tok); } done(); };
      try {
        const rq = client.request({ ':method': 'POST', ':path': '/3/device/' + tok, 'apns-topic': topic, 'apns-push-type': 'background', 'apns-priority': '5', 'content-type': 'application/json' });
        rq.setTimeout(8000, function () { try { rq.close(); } catch (e) { /* ignore */ } fin(); });
        rq.on('response', function (h) { status = Number(h[':status']); });
        rq.on('data', function () { /* drain */ });
        rq.on('end', fin); rq.on('error', fin); rq.on('close', fin);
        rq.end('{}');
      } catch (e) { fin(); }
    });
  });
}

// ---- admin: refresh all passes of one party, optionally with a message ----
async function update(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Method not allowed' }); return; }
  const who = await isAdmin(req);
  if (!who.ok) { res.status(401).json({ error: 'Unauthorized' }); return; }
  if (!wallet.configured()) { res.status(200).json({ ok: false, error: 'Wallet is not set up' }); return; }
  const b = req.body || {};
  const name = String(b.event_name || '').trim(), date = String(b.event_date || '').slice(0, 10);
  if (!name || !/^\d{4}-\d\d-\d\d$/.test(date)) { res.status(400).json({ error: 'Missing party' }); return; }
  const message = String(b.message || '').trim().slice(0, 140);
  const db = wallet.db();
  if (b.clear) await db.from('wallet_notices').delete().eq('event_name', name).eq('event_date', date);
  else if (message) await db.from('wallet_notices').upsert({ event_name: name, event_date: date, message: message, updated_at: new Date().toISOString() });
  const { data: reqs } = await db.from('guestlist_requests').select('id, status').eq('event_name', name).eq('event_date', date);
  const ids = (reqs || []).filter(function (r) { return String(r.status || '').trim().toLowerCase() === 'approved'; }).map(function (r) { return String(r.id); });
  if (!ids.length) { res.status(200).json({ ok: true, devices: 0, pushed: 0, failed: 0 }); return; }
  const now = new Date().toISOString();
  await db.from('wallet_registrations').update({ updated_at: now }).in('serial', ids).eq('pass_type_id', process.env.PASS_TYPE_ID);
  const { data: regs } = await db.from('wallet_registrations').select('push_token').in('serial', ids).eq('pass_type_id', process.env.PASS_TYPE_ID);
  const tokens = Array.from(new Set((regs || []).map(function (r) { return r.push_token; })));
  const r = await pushAll(tokens, process.env.PASS_TYPE_ID);
  if (r.gone.length) await db.from('wallet_registrations').delete().in('push_token', r.gone);
  res.status(200).json({ ok: true, devices: tokens.length, pushed: r.ok, failed: r.failed });
}

module.exports = { service, update };
