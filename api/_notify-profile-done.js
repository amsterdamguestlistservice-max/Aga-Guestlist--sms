// api/_notify-profile-done.js  (/api/ags?fn=notify-profile-done)
// Database Webhook on member_profiles: tells the AGS team when someone finishes the profile quiz.
const { createClient } = require('@supabase/supabase-js');
const { pushToAdmins } = require('./_admin-push');
const LABEL = { dance: 'dancing', both: 'dancing & chill', chill: 'drinks & chill', solo: 'solo', duo: 'with a friend', group: 'with a group',
  weekly: 'every week', '2x': '2-3x a month', monthly: 'monthly', special: 'special occasions', guestlist: 'guestlist', discount: 'discount tickets', table: 'tables & VIP' };

module.exports = async function handler(req, res) {
  const secret = String(req.headers['x-webhook-secret'] || '').trim();
  const expected = String(process.env.WEBHOOK_SECRET || '').trim();
  if (!secret || !expected || secret !== expected) { res.status(401).json({ error: 'Unauthorized' }); return; }
  const body = req.body || {};
  const r = body.record || {}, old = body.old_record || {};
  if (!r.user_id || !r.profile_done_at || old.profile_done_at) { res.status(200).json({ skipped: true }); return; }
  try {
    const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
    let who = (r.display_name && r.display_name !== 'Guest') ? r.display_name : '', email = '';
    try {
      const { data } = await sb.auth.admin.getUserById(r.user_id);
      const u = (data && data.user) || {}, m = u.user_metadata || {};
      const full = [m.first_name, m.last_name].filter(Boolean).join(' ');
      if (full) who = full;
      email = u.email || '';
    } catch (e) {}
    if (!who) who = email || 'A member';
    const { count } = await sb.from('member_profiles').select('user_id', { count: 'exact', head: true }).not('profile_done_at', 'is', null);
    const bits = [(r.genres || []).slice(0, 3).join(', '), LABEL[r.night_type], LABEL[r.goes_with], LABEL[r.often], LABEL[r.budget]].filter(Boolean);
    const sent = await pushToAdmins({
      title: '✅ ' + who + ' completed their profile',
      body: (email && email !== who ? email + ' · ' : '') + bits.join(' · ') + (count ? ' — ' + count + ' profiles done' : ''),
      url: '/app/index.html'
    });
    res.status(200).json({ ok: true, sent: sent });
  } catch (e) { res.status(500).json({ error: e.message || 'failed' }); }
};
