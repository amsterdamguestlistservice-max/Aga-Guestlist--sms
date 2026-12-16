// api/_admin-party.js — per-party overview and organiser export (/api/ags?fn=admin-party, admins only).
//   GET                      -> counts per upcoming/recent party (by status)
//   GET ?list=1&event=X&date=YYYY-MM-DD -> approved names for the organiser
const { createClient } = require('@supabase/supabase-js');
const { isAdmin } = require('./_admin-auth');

const clean = function (s) { return String(s || '').trim(); };
const full = function (a, b) { return [clean(a), clean(b)].filter(Boolean).join(' '); };

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!(await isAdmin(req)).ok) { res.status(401).json({ error: 'Unauthorized' }); return; }
  try {
    const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
    const q = req.query || {};
    if (q.list) {
      const ev = clean(q.event), date = clean(q.date);
      if (!ev || !/^\d{4}-\d{2}-\d{2}$/.test(date)) { res.status(400).json({ error: 'event and date required' }); return; }
      const { data, error } = await sb.from('guestlist_requests')
        .select('first_name, last_name, additional_guests, total_guests, status, gender, age, event_name')
        .eq('event_date', date).ilike('event_name', ev + '%').limit(2000);
      if (error) throw error;
      const rows = (data || []).filter(function (r) { return clean(r.status).toLowerCase() === 'approved'; })
        .sort(function (a, b) { return full(a.first_name, a.last_name).toLowerCase() < full(b.first_name, b.last_name).toLowerCase() ? -1 : 1; });
      const lines = []; let people = 0;
      rows.forEach(function (r) {
        const n = full(r.first_name, r.last_name); if (n) { lines.push(n); people++; }
        (Array.isArray(r.additional_guests) ? r.additional_guests : []).forEach(function (g) {
          const gn = full(g && g.firstName, g && g.lastName); if (gn) { lines.push(gn + ' (+1 of ' + n + ')'); people++; }
        });
      });
      res.status(200).json({ event: ev, date: date, requests: rows.length, people: people, text: lines.join('\n') });
      return;
    }
    const from = new Date(Date.now() - 14 * 864e5).toLocaleDateString('en-CA', { timeZone: 'Europe/Amsterdam' });
    const { data, error } = await sb.from('guestlist_requests')
      .select('event_name, event_date, status, total_guests').gte('event_date', from).order('event_date', { ascending: true }).limit(8000);
    if (error) throw error;
    const map = {};
    (data || []).forEach(function (r) {
      const name = clean(r.event_name).replace(/ \(Age OK\)$/, '');
      const k = r.event_date + '|' + name;
      const o = map[k] || (map[k] = { name: name, date: r.event_date, pending: 0, approved: 0, declined: 0, noshow: 0, cancelled: 0, approvedPeople: 0, totalRequests: 0 });
      const st = clean(r.status).toLowerCase();
      o.totalRequests++;
      if (st === 'pending') o.pending++;
      else if (st === 'approved') { o.approved++; o.approvedPeople += Number(r.total_guests) || 1; }
      else if (st === 'declined') o.declined++;
      else if (st === 'no-show' || st === 'noshow') o.noshow++;
      else o.cancelled++;
    });
    res.status(200).json({ parties: Object.keys(map).map(function (k) { return map[k]; }).sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : a.name < b.name ? -1 : 1; }) });
  } catch (e) { res.status(500).json({ error: e.message || 'failed' }); }
};
