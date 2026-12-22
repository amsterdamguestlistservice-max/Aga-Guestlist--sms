// api/_tables.js
//   /api/ags?fn=table-request  (guest, POST)  a member asks for a table -> saved + push to the AGS team
//   /api/ags?fn=table-admin    (admin)        GET: all table requests (+ contact)
//                                              POST {id, status, proposal}: send a proposal into the guest's chat / set status
//   /api/ags?fn=guest-card     (admin)        GET ?user_id=: everything about one guest
//                                              POST {user_id, note}: private note about the guest

const { createClient } = require('@supabase/supabase-js');
const { isAdmin } = require('./_admin-auth');
const { pushToAdmins } = require('./_admin-push');
const { keurtenSays, nameOf } = require('./_concierge');

function db() { return createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY); }
const BUDGETS = ['not-sure', 'up-to-750', '750-1500', '1500-plus'];
const BUDGET_LABEL = { 'not-sure': 'budget not sure yet', 'up-to-750': 'up to €750', '750-1500': '€750 to €1,500', '1500-plus': '€1,500+' };
const STATUSES = ['new', 'proposal', 'confirmed', 'declined', 'cancelled'];

async function guestFromToken(req, sb) {
  const auth = String(req.headers.authorization || '');
  const token = auth.toLowerCase().indexOf('bearer ') === 0 ? auth.slice(7).trim() : '';
  if (!token) return null;
  const { data, error } = await sb.auth.getUser(token);
  return error || !data || !data.user ? null : data.user;
}

async function request(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') { res.status(405).json({ error: 'POST only' }); return; }
  const sb = db();
  const user = await guestFromToken(req, sb);
  if (!user) { res.status(401).json({ error: 'Please log in first' }); return; }
  const b = req.body || {};
  const people = parseInt(b.people, 10);
  const name = String(b.event_name || '').trim().slice(0, 120);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(b.event_date || '')) ? String(b.event_date) : null;
  const budget = BUDGETS.indexOf(b.budget) >= 0 ? b.budget : 'not-sure';
  const note = String(b.note || '').trim().slice(0, 300);
  if (!name || !(people >= 1 && people <= 40)) { res.status(400).json({ error: 'Choose a party and how many people' }); return; }
  // Max 5 open requests per guest, and one open request per party (it gets updated).
  const { data: open } = await sb.from('table_requests').select('id, event_name, event_date').eq('user_id', user.id).in('status', ['new', 'proposal']);
  const same = (open || []).find(function (r) { return r.event_name === name && String(r.event_date || '') === String(date || ''); });
  if (!same && (open || []).length >= 5) { res.status(429).json({ error: 'You already have several open table requests. Keurten will come back to you soon.' }); return; }
  const row = { user_id: user.id, event_id: String(b.event_id || '').slice(0, 120) || null, event_name: name, event_date: date, people: people, budget: budget, note: note || null, status: 'new', updated_at: new Date().toISOString() };
  let saved, error;
  if (same) ({ data: saved, error } = await sb.from('table_requests').update(row).eq('id', same.id).select('id').single());
  else ({ data: saved, error } = await sb.from('table_requests').insert(row).select('id').single());
  if (error) { res.status(500).json({ error: 'Could not send right now. Please try again.' }); return; }
  const who = await nameOf(sb, user.id);
  const when = date ? new Date(date + 'T12:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'Europe/Amsterdam' }) : '';
  try {
    await pushToAdmins({ title: '\ud83e\udd42 Table request \u00b7 ' + who, body: name + (when ? ' ' + when : '') + ' \u00b7 ' + people + ' people \u00b7 ' + BUDGET_LABEL[budget], url: '/app/index.html?admin=tables' });
  } catch (e) { /* the request is saved either way */ }
  res.status(200).json({ ok: true, id: saved.id, updated: !!same });
}

async function admin(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!(await isAdmin(req)).ok) { res.status(401).json({ error: 'Unauthorized' }); return; }
  const sb = db();
  if (req.method === 'POST') {
    const b = req.body || {};
    const id = String(b.id || '');
    if (!id) { res.status(400).json({ error: 'id missing' }); return; }
    const proposal = String(b.proposal || '').trim().slice(0, 600);
    const status = proposal ? 'proposal' : String(b.status || '');
    if (STATUSES.indexOf(status) < 0) { res.status(400).json({ error: 'Unknown status' }); return; }
    const upd = { status: status, updated_at: new Date().toISOString() };
    if (proposal) upd.proposal = proposal;
    const { data: row, error } = await sb.from('table_requests').update(upd).eq('id', id).select('user_id').maybeSingle();
    if (error || !row) { res.status(500).json({ error: (error && error.message) || 'not found' }); return; }
    let pushed = 0;
    if (proposal) { try { pushed = await keurtenSays(sb, row.user_id, proposal); } catch (e) { res.status(500).json({ error: e.message }); return; } }
    res.status(200).json({ ok: true, pushed: pushed });
    return;
  }
  const { data: rows } = await sb.from('table_requests').select('id, user_id, event_id, event_name, event_date, people, budget, note, status, proposal, created_at, updated_at').order('created_at', { ascending: false }).limit(60);
  const ids = Array.from(new Set((rows || []).map(function (r) { return r.user_id; })));
  const names = {}, contact = {};
  await Promise.all(ids.map(async function (u) { names[u] = await nameOf(sb, u); }));
  if (ids.length) {
    const { data: reqs } = await sb.from('guestlist_requests').select('user_id, phone, instagram, created_at').in('user_id', ids).order('created_at', { ascending: true }).limit(2000);
    (reqs || []).forEach(function (q) {
      const c = contact[q.user_id] = contact[q.user_id] || {};
      if (q.phone) c.phone = q.phone;
      if (q.instagram && q.instagram !== 'None') c.ig = String(q.instagram).replace(/^@/, '');
    });
  }
  res.status(200).json({ requests: (rows || []).map(function (r) { return Object.assign({}, r, { name: names[r.user_id], budget_label: BUDGET_LABEL[r.budget] || '', phone: (contact[r.user_id] || {}).phone || '', ig: (contact[r.user_id] || {}).ig || '' }); }) });
}

async function card(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!(await isAdmin(req)).ok) { res.status(401).json({ error: 'Unauthorized' }); return; }
  const sb = db();
  if (req.method === 'POST') {
    const b = req.body || {};
    if (!b.user_id) { res.status(400).json({ error: 'user_id missing' }); return; }
    const note = String(b.note || '').slice(0, 2000);
    const { error } = await sb.from('guest_notes').upsert({ user_id: b.user_id, note: note, updated_at: new Date().toISOString() });
    if (error) { res.status(500).json({ error: error.message }); return; }
    res.status(200).json({ ok: true });
    return;
  }
  const uid = String((req.query || {}).user_id || '');
  if (!uid) { res.status(400).json({ error: 'user_id missing' }); return; }
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Amsterdam' });
  const [u, prof, num, mp, bd, reqs, tabs, note, subs] = await Promise.all([
    sb.auth.admin.getUserById(uid),
    sb.from('profiles').select('points').eq('user_id', uid).maybeSingle(),
    sb.from('member_numbers').select('member_no').eq('user_id', uid).maybeSingle(),
    sb.from('member_profiles').select('display_name, genres, night_type, goes_with, often, days, budget, gender, instagram, profile_done_at').eq('user_id', uid).maybeSingle(),
    sb.from('birthdays').select('month, day').eq('user_id', uid).maybeSingle(),
    sb.from('guestlist_requests').select('event_name, event_date, status, phone, instagram, created_at').eq('user_id', uid).order('event_date', { ascending: false }).limit(200),
    sb.from('table_requests').select('id, event_name, event_date, people, budget, status, created_at').eq('user_id', uid).order('created_at', { ascending: false }).limit(20),
    sb.from('guest_notes').select('note, updated_at').eq('user_id', uid).maybeSingle(),
    sb.from('push_subscriptions').select('user_id').eq('user_id', uid).limit(1)
  ]);
  const user = (u && u.data && u.data.user) || {}, m = user.user_metadata || {};
  const all = (reqs && reqs.data) || [];
  let approved = 0, noShows = 0, phone = '', ig = '';
  all.forEach(function (r) {
    const s = String(r.status || '').toLowerCase();
    if (s === 'approved') approved++;
    if (s === 'no-show') noShows++;
    if (!phone && r.phone) phone = r.phone;
    if (!ig && r.instagram && r.instagram !== 'None') ig = String(r.instagram).replace(/^@/, '');
  });
  const MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const b = bd && bd.data;
  res.status(200).json({
    user_id: uid,
    name: [m.first_name, m.last_name].filter(Boolean).join(' ').trim() || (mp.data && mp.data.display_name) || '',
    email: user.email || '', joined: user.created_at || null,
    member_no: (num.data && num.data.member_no) || null,
    points: (prof.data && prof.data.points) || 0,
    push: !!((subs.data || []).length),
    phone: phone, ig: ig, birthday: b ? b.day + ' ' + MON[b.month - 1] : '',
    taste: mp.data ? { gender: mp.data.gender || '', genres: mp.data.genres || [], night: mp.data.night_type || '', with: mp.data.goes_with || '', often: mp.data.often || '', days: mp.data.days || [], looking: mp.data.budget || '' } : null,
    stats: { requests: all.length, approved: approved, noShows: noShows },
    recent: all.slice(0, 6).map(function (r) { return { event: r.event_name, date: r.event_date, status: r.status, past: String(r.event_date) < today }; }),
    tables: ((tabs && tabs.data) || []).map(function (t) { return Object.assign({}, t, { budget_label: BUDGET_LABEL[t.budget] || '' }); }),
    note: (note && note.data && note.data.note) || ''
  });
}

module.exports = { request, admin, card };
