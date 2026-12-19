// api/notify-points-awarded.js
//
// Called automatically by a Supabase Database Webhook whenever a row in
// guestlist_requests is updated. Two things can happen here:
//
// On a new "Approved":
//   1. adds POINTS_PER_APPROVAL points to that guest's profile
//   2. sends that guest a personal push notification, if they have one
//      linked to their account
//   3. if this is that guest's FIRST-EVER approved request and they
//      signed up via a referral link, awards REFERRAL_BONUS_POINTS to
//      whoever referred them, plus a push notification to the referrer
//
// On a new "No-Show" (only meaningful after an approval):
//   1. deducts NO_SHOW_PER_PERSON points from that guest's profile
//      (the total can go below 0)
//   2. sends that guest a personal push notification explaining why
//
// On a change of missing_guests on an approved request (partial no-show):
//   1. deducts PARTIAL_NO_SHOW_PER_PERSON points per newly missing guest
//      from the requester (a lower number gives points back)
//   2. sends the requester a push notification
//
// Required environment variables (same Vercel project as the other
// functions):
//   WEBHOOK_SECRET             — the same one already used for the
//                                 new-account email webhook (section 6)
//   SUPABASE_URL
//   SUPABASE_SERVICE_ROLE_KEY
//   VAPID_PUBLIC_KEY
//   VAPID_PRIVATE_KEY
//
// Depends on "web-push" and "@supabase/supabase-js" — already added to
// package.json for the push notification feature.

const webpush = require('web-push');
const { sendPush: sendAnyPush, saveInbox } = require('./_push');
const { createClient } = require('@supabase/supabase-js');

const POINTS_PER_APPROVAL = 10;
const REFERRAL_BONUS_POINTS = 20;
const WELCOME_BONUS_POINTS = 10; // for the invited friend, on their first approval
const PARTIAL_NO_SHOW_PER_PERSON = 2;
const NO_SHOW_PER_PERSON = 2; // a full no-show costs 2 points for every person on the request


// Guest emails use the shared template in _guest-email.js.
const { sendGuestEmail } = require('./_guest-email');
const { notifyRequestChange } = require('./_request-change-push');

function formatDate(isoDate) {
  const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const d = new Date(String(isoDate) + 'T00:00:00Z');
  return d.getUTCDate() + ' ' + months[d.getUTCMonth()] + ' ' + d.getUTCFullYear();
}

function shortDay(isoDate) {
  const d = new Date(String(isoDate).slice(0, 10) + 'T12:00:00Z');
  if (isNaN(d)) return '';
  return d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
}

async function addPoints(supabase, userId, amount) {
  const { data: existing } = await supabase
    .from('profiles')
    .select('points')
    .eq('user_id', userId)
    .maybeSingle();

  // Points may go below 0 (e.g. repeated no-shows).
  const newTotal = (existing ? existing.points : 0) + amount;

  await supabase
    .from('profiles')
    .upsert({ user_id: userId, points: newTotal, updated_at: new Date().toISOString() });

  return newTotal;
}

async function sendPush(supabase, userId, title, body) {
  await saveInbox(userId, { title: title, body: body, url: './index.html' });
  if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) return 0;

  const { data: subs } = await supabase
    .from('push_subscriptions')
    .select('endpoint, p256dh, auth')
    .eq('user_id', userId);

  if (!subs || !subs.length) return 0;

  webpush.setVapidDetails(
    'mailto:amsterdamguestlistservice@outlook.com',
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY
  );

  const payload = JSON.stringify({ title: title, body: body, url: './index.html' });
  let pushed = 0;

  await Promise.all(subs.map(async function (sub) {
    try {
      await sendAnyPush(webpush, 
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        payload
      );
      pushed++;
    } catch (err) {
      if (err && (err.statusCode === 404 || err.statusCode === 410)) {
        await supabase.from('push_subscriptions').delete().eq('endpoint', sub.endpoint);
      }
    }
  }));

  return pushed;
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  const secret = (req.headers['x-webhook-secret'] || '').trim();
  const expected = (process.env.WEBHOOK_SECRET || '').trim();
  if (!secret || !expected || secret !== expected) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const payload = req.body || {};
  const record = payload.record || {};
  const oldRecord = payload.old_record || {};

  // A guest just confirmed "I'm coming": tell the AGS team (admin devices only).
  if (record.confirmed_at && !oldRecord.confirmed_at) {
    const people = Math.max(1, Number(record.total_guests) || 1);
    const who = ((record.first_name || '') + ' ' + (record.last_name || '')).trim() || 'A guest';
    const adminPushed = await require('./_admin-push').pushToAdmins({
      title: 'Confirmed · ' + (record.event_name || 'Guestlist'),
      body: who + ' is coming (' + people + (people === 1 ? ' person)' : ' people)'),
      url: '/admin/requests.html'
    });
    res.status(200).json({ ok: true, confirmed: true, adminPushed: adminPushed });
    return;
  }

  const newStatus = String(record.status || '').trim().toLowerCase();
  const oldStatus = String(oldRecord.status || '').trim().toLowerCase();

  const justApproved = newStatus === 'approved' && oldStatus !== 'approved';
  const justMarkedNoShow = newStatus === 'no-show' && oldStatus !== 'no-show';

  // Partial no-show: part of an approved group did not come.
  // missing_guests is set by the admin; only the change since the last
  // update counts, so marking 1 then 2 deducts 2 + 2 (never double).
  // Lowering it (a correction) gives the points back.
  const newMissing = Number(record.missing_guests) || 0;
  const oldMissing = Number(oldRecord.missing_guests) || 0;
  const missingDelta = newMissing - oldMissing;
  const partialChange = newStatus === 'approved' && oldStatus === 'approved' && missingDelta !== 0;

  // Guest cancelled or edited the request? Tell the AGS team (admin push).
  const changeNotice = await notifyRequestChange(record, oldRecord);

  // Guest changed an approved list (added/renamed someone): it went back to review.
  const backToReview = oldStatus === 'approved' && newStatus === 'pending' && record.reapproval === true;
  // AGS approved that updated list again: no new points, a different message.
  const reApproved = justApproved && record.reapproval === true;

  if (backToReview && record.user_id) {
    try {
      const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
      const pushed = await sendPush(sb, record.user_id, 'Changes received ✏️',
        'We got your changes for ' + (record.event_name || 'your event') + '. Your updated list is being reviewed, you\'ll hear from us soon.');
      res.status(200).json({ backToReview: true, pushed: pushed, changeNotice: changeNotice });
    } catch (err) { res.status(500).json({ error: err.message || 'Unknown error' }); }
    return;
  }

  if (reApproved && record.user_id) {
    try {
      const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
      await sb.from('guestlist_requests').update({ reapproval: false }).eq('id', record.id);
      const names = [[record.first_name, record.last_name].filter(Boolean).join(' ')]
        .concat((Array.isArray(record.additional_guests) ? record.additional_guests : []).map(function (g) {
          return [g && (g.firstName || g.first_name), g && (g.lastName || g.last_name)].filter(Boolean).join(' ');
        })).filter(Boolean);
      const pushed = await sendPush(sb, record.user_id, 'Your updated list is approved ✅',
        (record.event_name || 'Your event') + ' · ' + shortDay(record.event_date) + '. Everyone\'s on the list: ' + names.join(', ') +
        '. Don\'t forget your ID. See you there!');
      const emailed = await sendGuestEmail('approved', record);
      res.status(200).json({ reApproved: true, pushed: pushed, emailed: emailed });
    } catch (err) { res.status(500).json({ error: err.message || 'Unknown error' }); }
    return;
  }

  if (!justApproved && !justMarkedNoShow && !partialChange) {
    res.status(200).json({ skipped: true, changeNotice: changeNotice });
    return;
  }

  if (!record.user_id) {
    res.status(200).json({ skipped: true, reason: 'No user_id on request' });
    return;
  }

  try {
    const supabase = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_SERVICE_ROLE_KEY
    );

    // ---- No-show: deduct points, notify, done ----
    if (justMarkedNoShow) {
      const people = Math.max(1, Number(record.total_guests) || 1);
      const penalty = people * NO_SHOW_PER_PERSON;
      const newPoints = await addPoints(supabase, record.user_id, -penalty);
      const eventName = record.event_name || 'your event';

      // Warn after the 1st no-show; tell them about the block after the 2nd.
      let policyLine = '';
      let blockedUntilText = '';
      try {
        const { data: st } = await supabase.rpc('ags_no_show_status', { p_request_id: record.id });
        const row = Array.isArray(st) ? st[0] : st;
        if (row && row.no_shows >= 2 && row.blocked_until) {
          blockedUntilText = formatDate(row.blocked_until);
          policyLine = ' You can\'t request the guestlist for ' + eventName + ' until ' +
            blockedUntilText + '. You can still buy tickets.';
        } else if (row && row.no_shows === 1) {
          policyLine = ' Warning: one more no-show for ' + eventName +
            ' and you can\'t request its guestlist for 1 month.';
        }
      } catch (e) { /* the warning is optional, never block the penalty */ }

      const dayText = shortDay(record.event_date);
      const pushed = await sendPush(
        supabase,
        record.user_id,
        'Amsterdam Guestlist Service',
        'You were marked as a no-show for ' + eventName + (dayText ? ' on ' + dayText : '') + '. ' +
          (people > 1 ? people + ' people from your group didn\'t show up: ' : '') +
          '-' + penalty + ' points (total: ' + newPoints + ').' + policyLine
      );
      const emailed = await sendGuestEmail('noshow', Object.assign({}, record, { _ns: { people: people, points: penalty, blockedUntil: blockedUntilText } }));
      res.status(200).json({ penalty: penalty, newPoints: newPoints, pushed: pushed, emailed: emailed });
      return;
    }

    // ---- Partial no-show: -PARTIAL_NO_SHOW_PER_PERSON per missing guest ----
    if (partialChange) {
      const change = -missingDelta * PARTIAL_NO_SHOW_PER_PERSON;
      const newPoints = await addPoints(supabase, record.user_id, change);
      const dayText = shortDay(record.event_date);
      const eventName = (record.event_name || 'your event') + (dayText ? ' on ' + dayText : '');
      const body = missingDelta > 0
        ? (missingDelta === 1 ? '1 person' : missingDelta + ' people') + ' from your group did not show up at ' +
          eventName + '. ' + change + ' points (total: ' + newPoints + ').'
        : 'Correction for ' + eventName + ': +' + change + ' points returned (total: ' + newPoints + ').';
      const pushed = await sendPush(supabase, record.user_id, 'Amsterdam Guestlist Service', body);
      res.status(200).json({ partialNoShow: newMissing, change: change, newPoints: newPoints, pushed: pushed });
      return;
    }

    // ---- Approved: award points + referral bonus (unchanged) ----
    const newPoints = await addPoints(supabase, record.user_id, POINTS_PER_APPROVAL);

    const pushed = await sendPush(
      supabase,
      record.user_id,
      'Amsterdam Guestlist Service',
      'Good news! Your request for ' + (record.event_name || 'your event') +
        " is approved \u2705 You're on the list. +" + POINTS_PER_APPROVAL + ' points (total: ' + newPoints + ').'
    );

    const guestEmailed = await sendGuestEmail('approved', record);

    // ---- Referral bonus: only on this guest's first-ever approval ----
    let referralBonusGiven = false;
    const { count: approvedCount } = await supabase
      .from('guestlist_requests')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', record.user_id)
      .eq('status', 'Approved');

    if (approvedCount === 1) {
      const { data: profile } = await supabase
        .from('profiles')
        .select('referred_by')
        .eq('user_id', record.user_id)
        .maybeSingle();

      if (profile && profile.referred_by) {
        await addPoints(supabase, profile.referred_by, REFERRAL_BONUS_POINTS);
        referralBonusGiven = true;
        const welcomeTotal = await addPoints(supabase, record.user_id, WELCOME_BONUS_POINTS);
        await sendPush(
          supabase,
          record.user_id,
          'Amsterdam Guestlist Service',
          'Welcome bonus: +' + WELCOME_BONUS_POINTS + ' extra points for joining through a friend (total: ' + welcomeTotal + ').'
        );
        await sendPush(
          supabase,
          profile.referred_by,
          'Amsterdam Guestlist Service',
          'A friend you invited just got on the list! +' + REFERRAL_BONUS_POINTS + ' bonus points.'
        );
      }
    }

    res.status(200).json({
      awarded: POINTS_PER_APPROVAL,
      newPoints: newPoints,
      pushed: pushed,
      guestEmailed: guestEmailed,
      referralBonusGiven: referralBonusGiven
    });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Unknown error' });
  }
};
