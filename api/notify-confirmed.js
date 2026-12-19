// api/notify-confirmed.js
//
// Called by a Supabase Database Webhook when a guest confirms "I'm coming"
// (guestlist_requests.confirmed_at goes from empty to filled). Sends the AGS
// team a push (see _admin-push.js). Admin only: guests see nothing.

const { pushToAdmins } = require('./_admin-push');

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const secret = (req.headers['x-webhook-secret'] || '').trim();
  const expected = (process.env.WEBHOOK_SECRET || '').trim();
  if (!expected || secret !== expected) return res.status(401).json({ error: 'Unauthorized' });

  const rec = (req.body && req.body.record) || {};
  const old = (req.body && req.body.old_record) || {};
  if (!rec.confirmed_at || old.confirmed_at) return res.status(200).json({ ok: true, skipped: true });

  const people = Math.max(1, Number(rec.total_guests) || 1);
  const name = ((rec.first_name || '') + ' ' + (rec.last_name || '')).trim() || 'A guest';
  const pushed = await pushToAdmins({
    title: 'Confirmed · ' + (rec.event_name || 'Guestlist'),
    body: name + ' is coming (' + people + (people === 1 ? ' person)' : ' people)'),
    url: '/admin/requests.html'
  });
  return res.status(200).json({ ok: true, adminPushed: pushed });
};
