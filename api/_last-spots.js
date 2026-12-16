// api/_last-spots.js
//
// "Last spots" push. When an event's guestlist is almost full (5 or fewer
// spots left on a list of 25), every member with notifications on who has
// NOT claimed a spot for that event gets one push: request now or grab a
// ticket. Sent at most once per event (event_guestlists.last_spots_push_at).
//
// Called from notify-new-request.js after each new request. Never throws.

const webpush = require('web-push');
const { sendPush: sendAnyPush } = require('./_push');
const { findEvent, loadEvents } = require('./_events');

function wantsPush(sub, cat) { const p = sub && sub.prefs; return !(p && p[cat] === false); }

// Early access: before ev.publicFrom only members (Silver+, 50 points) may see a
// party, so public pushes skip it until then.
function isPublicNow(e) { return !e.secret && !(e.publicFrom && Date.now() < Date.parse(e.publicFrom)); }
async function memberUserIds(supabase) {
  const ids = new Set();
  const { data: rich } = await supabase.from('profiles').select('user_id').gte('points', 50);
  (rich || []).forEach(function (r) { ids.add(r.user_id); });
  const { data: extra } = await supabase.from('member_overrides').select('user_id');
  (extra || []).forEach(function (r) { ids.add(r.user_id); });
  return ids;
}

function spotsThreshold(capacity) {
  return Math.max(3, Math.ceil(capacity * 0.2));
}

function shortDate(iso) {
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const d = new Date(String(iso).slice(0, 10) + 'T12:00:00Z');
  return days[d.getUTCDay()] + ' ' + d.getUTCDate() + ' ' + months[d.getUTCMonth()];
}

async function maybeSendLastSpots(supabase, record) {
  try {
    if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) return { skipped: 'no_vapid' };
    const ev = await findEvent(record.event_name, record.event_date);
    if (!ev) return { skipped: 'event_not_found' };

    const { data: gl } = await supabase
      .from('event_guestlists')
      .select('event_id, enabled, capacity, claimed_count, deadline, last_spots_push_at')
      .eq('event_id', ev.id)
      .maybeSingle();
    if (!gl || !gl.enabled || gl.last_spots_push_at) return { skipped: 'not_eligible' };
    if (new Date(gl.deadline) <= new Date()) return { skipped: 'closed' };

    const left = (gl.capacity || 0) - (gl.claimed_count || 0);
    if (left <= 0 || left > spotsThreshold(gl.capacity || 0)) return { skipped: 'not_nearly_full', left: left };

    // Claim the "sent" flag first so two requests at once never double-send.
    const { data: marked } = await supabase
      .from('event_guestlists')
      .update({ last_spots_push_at: new Date().toISOString() })
      .eq('event_id', ev.id)
      .is('last_spots_push_at', null)
      .select('event_id');
    if (!marked || !marked.length) return { skipped: 'already_sent' };

    const { data: claims } = await supabase
      .from('guestlist_claims')
      .select('user_id')
      .eq('event_id', ev.id);
    const claimed = new Set((claims || []).map(function (c) { return c.user_id; }));

    const { data: subs } = await supabase
      .from('push_subscriptions')
      .select('endpoint, p256dh, auth, user_id, prefs');
    const targets = (subs || []).filter(function (s) { return (!s.user_id || !claimed.has(s.user_id)) && wantsPush(s, 'reminders'); });

    webpush.setVapidDetails('mailto:amsterdamguestlistservice@outlook.com', process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);
    const payload = JSON.stringify({
      title: 'Last spots: ' + ev.name,
      body: 'Only ' + left + ' guestlist spot' + (left === 1 ? '' : 's') + ' left for ' + ev.name + ' on ' + shortDate(ev.date) +
        '. Request yours now' + (ev.ticketUrl ? ', or grab a ticket before they’re gone.' : '.'),
      url: './index.html?event=' + encodeURIComponent(ev.id)
    });

    let pushed = 0;
    await Promise.all(targets.map(async function (sub) {
      try {
        await sendAnyPush(webpush, { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, payload);
        pushed++;
      } catch (err) {
        if (err && (err.statusCode === 404 || err.statusCode === 410)) {
          await supabase.from('push_subscriptions').delete().eq('endpoint', sub.endpoint);
        }
      }
    }));
    return { sent: true, left: left, pushed: pushed };
  } catch (e) {
    return { error: e.message || 'failed' };
  }
}

// "Tonight" push. Runs from the daily cron (16:00 Amsterdam). For every
// event TODAY whose guestlist still has free spots, members with
// notifications on who haven't claimed a spot tonight get ONE push (several
// events tonight are combined into one message). Once per event
// (event_guestlists.day_push_at).
async function sendTonightPush(supabase, opts) {
  opts = opts || {};
  try {
    if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) return { skipped: 'no_vapid' };
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Amsterdam' });
    const events = (await loadEvents()).filter(function (e) { return e.date === today && isPublicNow(e); });
    if (!events.length) return { skipped: 'no_events_today' };

    const { data: lists } = await supabase
      .from('event_guestlists')
      .select('event_id, enabled, capacity, claimed_count, deadline, day_push_at')
      .in('event_id', events.map(function (e) { return e.id; }));
    const now = new Date();
    const open = (lists || []).filter(function (g) {
      return g.enabled && !g.day_push_at && new Date(g.deadline) > now && (g.capacity || 0) > (g.claimed_count || 0);
    });
    if (!open.length) return { skipped: 'nothing_open' };
    const tonight = open.map(function (g) {
      const ev = events.find(function (e) { return e.id === g.event_id; });
      return { ev: ev, left: g.capacity - g.claimed_count, deadline: g.deadline };
    }).filter(function (x) { return x.ev; });

    const closes = new Date(tonight[0].deadline).toLocaleTimeString('en-GB', { timeZone: 'Europe/Amsterdam', hour: '2-digit', minute: '2-digit' });
    const venue = function (ev) { return String(ev.venue || '').split(' · ')[0]; };
    let title, body, url;
    if (tonight.length === 1) {
      const t = tonight[0];
      title = 'Tonight: ' + t.ev.name + (venue(t.ev) ? ' at ' + venue(t.ev) : '');
      body = 'The guestlist is still open until ' + closes + ' — ' + t.left + ' spot' + (t.left === 1 ? '' : 's') + ' left. Request in one tap.';
      url = './index.html?event=' + encodeURIComponent(t.ev.id);
    } else {
      title = 'Tonight: ' + tonight.map(function (t) { return t.ev.name; }).join(' · ');
      body = 'Guestlists are still open until ' + closes + '. Request your spot in one tap.';
      url = './index.html';
    }

    const ids = tonight.map(function (t) { return t.ev.id; });
    const { data: claims } = await supabase.from('guestlist_claims').select('user_id').in('event_id', ids);
    const claimed = new Set((claims || []).map(function (c) { return c.user_id; }));
    const { data: subs } = await supabase.from('push_subscriptions').select('endpoint, p256dh, auth, user_id, prefs');
    const targets = (subs || []).filter(function (s) { return (!s.user_id || !claimed.has(s.user_id)) && wantsPush(s, 'reminders'); });

    if (opts.dryRun) return { dryRun: true, title: title, body: body, events: ids, recipients: targets.length };

    // Mark first so a second cron run the same day never repeats it.
    const { data: marked } = await supabase
      .from('event_guestlists')
      .update({ day_push_at: new Date().toISOString() })
      .in('event_id', ids)
      .is('day_push_at', null)
      .select('event_id');
    if (!marked || !marked.length) return { skipped: 'already_sent' };

    webpush.setVapidDetails('mailto:amsterdamguestlistservice@outlook.com', process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);
    const payload = JSON.stringify({ title: title, body: body, url: url });
    let pushed = 0;
    await Promise.all(targets.map(async function (sub) {
      try {
        await sendAnyPush(webpush, { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, payload);
        pushed++;
      } catch (err) {
        if (err && (err.statusCode === 404 || err.statusCode === 410)) {
          await supabase.from('push_subscriptions').delete().eq('endpoint', sub.endpoint);
        }
      }
    }));
    return { sent: true, events: ids, pushed: pushed };
  } catch (e) {
    return { error: e.message || 'failed' };
  }
}

// Weekly push, every Tuesday at 20:00 Amsterdam (evening cron run): the
// parties from tomorrow until Sunday, to everyone with notifications on.
// Sent once per Tuesday (app_flags key "weekly_push" = date it went out).
async function sendWeeklyPush(supabase, opts) {
  opts = opts || {};
  try {
    if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) return { skipped: 'no_vapid' };
    const fmt = function (ms) { return new Date(ms).toLocaleDateString('en-CA', { timeZone: 'Europe/Amsterdam' }); };
    const today = fmt(Date.now());
    const weekday = new Date().toLocaleDateString('en-GB', { timeZone: 'Europe/Amsterdam', weekday: 'long' });
    if (weekday !== 'Tuesday' && !opts.force) return { skipped: 'not_tuesday' };
    // Only from the evening cron run (20:00 Amsterdam in winter).
    const hour = Number(new Date().toLocaleString('en-GB', { timeZone: 'Europe/Amsterdam', hour: '2-digit', hour12: false }));
    if (hour < 19 && !opts.force) return { skipped: 'too_early' };
    const from = fmt(Date.now() + 864e5), to = fmt(Date.now() + 5 * 864e5); // Wed .. Sun
    const events = (await loadEvents()).filter(function (e) { return e.date >= from && e.date <= to && isPublicNow(e); })
      .sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });
    if (!events.length) return { skipped: 'no_events_this_week' };

    const dayName = function (iso) { return new Date(iso + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', timeZone: 'UTC' }); };
    const byDay = [];
    events.forEach(function (e) {
      const d = dayName(e.date); const last = byDay[byDay.length - 1];
      if (last && last.d === d) last.n.push(e.name); else byDay.push({ d: d, n: [e.name] });
    });
    const title = 'This week in Amsterdam 🔑';
    const body = byDay.map(function (x) { return x.d + ': ' + x.n.join(', '); }).join(' · ') + '. Get on the guestlist in one tap.';

    const { data: allSubs } = await supabase.from('push_subscriptions').select('endpoint, p256dh, auth, user_id, prefs');
    const subs = (allSubs || []).filter(function (x) { return wantsPush(x, 'parties'); });
    if (opts.dryRun) return { dryRun: true, title: title, body: body, recipients: (subs || []).length };

    const { data: flag } = await supabase.from('app_flags').select('value').eq('key', 'weekly_push').maybeSingle();
    if (flag && flag.value === today) return { skipped: 'already_sent' };
    await supabase.from('app_flags').upsert({ key: 'weekly_push', value: today, updated_at: new Date().toISOString() });

    webpush.setVapidDetails('mailto:amsterdamguestlistservice@outlook.com', process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);
    const payload = JSON.stringify({ title: title, body: body, url: './index.html' });
    let pushed = 0;
    await Promise.all((subs || []).map(async function (sub) {
      try {
        await sendAnyPush(webpush, { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, payload);
        pushed++;
      } catch (err) {
        if (err && (err.statusCode === 404 || err.statusCode === 410)) {
          await supabase.from('push_subscriptions').delete().eq('endpoint', sub.endpoint);
        }
      }
    }));
    return { sent: true, events: events.length, pushed: pushed };
  } catch (e) {
    return { error: e.message || 'failed' };
  }
}

// "New party" push. Compares the events in the app with the list we've
// already announced (app_flags "known_events"). New upcoming events get one
// push to everyone with notifications on. Runs from the daily cron (16:00 and
// 20:00 Amsterdam) and from the admin dashboard button ("announce now").
// The very first run only remembers the current events, it sends nothing.
async function sendNewEventsPush(supabase, opts) {
  opts = opts || {};
  try {
    if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) return { skipped: 'no_vapid' };
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Amsterdam' });
    const allEvents = await loadEvents();
    if (!allEvents || !allEvents.length) return { skipped: 'no_events_loaded' };
    // Members hear about early-access parties first (once per party).
    const early = opts.dryRun ? null : await announceEarlyToMembers(supabase, allEvents.filter(function (e) { return !isPublicNow(e) && e.date >= today; }));
    // Parties still in their members-only window are announced to everyone once they go public.
    const events = allEvents.filter(isPublicNow);
    const ids = events.map(function (e) { return e.id; });

    const { data: flag } = await supabase.from('app_flags').select('value').eq('key', 'known_events').maybeSingle();
    let known = null;
    try { known = flag && flag.value ? JSON.parse(flag.value) : null; } catch (e) { known = null; }
    const save = function (list) {
      return supabase.from('app_flags').upsert({ key: 'known_events', value: JSON.stringify(list), updated_at: new Date().toISOString() });
    };
    if (!Array.isArray(known)) { if (!opts.dryRun) await save(ids); return { initialised: ids.length }; }

    const knownSet = new Set(known);
    const fresh = events.filter(function (e) { return !knownSet.has(e.id) && e.date >= today; })
      .sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });
    if (!fresh.length) { if (!opts.dryRun) await save(Array.from(new Set(known.concat(ids)))); return { skipped: 'nothing_new' }; }

    const venue = function (ev) { return String(ev.venue || '').split(' · ')[0]; };
    let title, body, url;
    if (fresh.length === 1) {
      const ev = fresh[0];
      title = 'New: ' + ev.name + ' 🔑';
      body = shortDate(ev.date) + (venue(ev) ? ' at ' + venue(ev) : '') + (ev.guestlistStatus === 'none' ? (ev.discount ? '. Discounted tickets are live in the app.' : '. Tickets are live in the app.') : '. Get on the guestlist in one tap.');
      url = './index.html?event=' + encodeURIComponent(ev.id);
    } else {
      title = fresh.length + ' new parties on AGS 🔑';
      body = fresh.slice(0, 4).map(function (ev) { return ev.name + ' (' + shortDate(ev.date) + ')'; }).join(' · ') +
        (fresh.length > 4 ? ' and more' : '') + '. Get on the guestlist in one tap.';
      url = './index.html';
    }

    const { data: allSubs } = await supabase.from('push_subscriptions').select('endpoint, p256dh, auth, user_id, prefs');
    const subs = (allSubs || []).filter(function (x) { return wantsPush(x, 'parties'); });
    if (opts.dryRun) return { dryRun: true, title: title, body: body, events: fresh.map(function (e) { return e.id; }), recipients: (subs || []).length };

    // Remember first so a parallel run never announces twice.
    await save(Array.from(new Set(known.concat(ids))));

    webpush.setVapidDetails('mailto:amsterdamguestlistservice@outlook.com', process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);
    const payload = JSON.stringify({ title: title, body: body, url: url });
    // Guests who follow a club get a personal version for that club's new party.
    const followPayload = {};
    try {
      const venues = Array.from(new Set(fresh.map(venue).filter(Boolean)));
      if (venues.length) {
        const { data: follows } = await supabase.from('venue_follows').select('user_id, venue').in('venue', venues);
        (follows || []).forEach(function (f) {
          if (followPayload[f.user_id]) return;
          const ev = fresh.find(function (e) { return venue(e) === f.venue; });
          followPayload[f.user_id] = JSON.stringify({
            title: 'New at ' + f.venue + ' ❤️',
            body: ev.name + ' · ' + shortDate(ev.date) + '. You follow ' + f.venue + ', so you hear it first. Get on the list in one tap.',
            url: './index.html?event=' + encodeURIComponent(ev.id)
          });
        });
      }
      // New Year's Eve: people who tapped "Notify me first" get their own version.
      const nye = fresh.find(function (e) { return /-12-31$/.test(e.date) || /-01-01$/.test(e.date); });
      if (nye) {
        const topic = 'nye-' + (/-01-01$/.test(nye.date) ? Number(nye.date.slice(0, 4)) - 1 : nye.date.slice(0, 4));
        const { data: fans } = await supabase.from('alert_signups').select('user_id').eq('topic', topic);
        (fans || []).forEach(function (f) {
          followPayload[f.user_id] = JSON.stringify({
            title: 'New Year\'s Eve: ' + nye.name + ' just dropped 🎆',
            body: venue(nye) + ' · ' + shortDate(nye.date) + '. You asked to hear first, so you\'re early. ' + (nye.discount ? 'Grab your discounted tickets.' : 'Grab your tickets in the app.'),
            url: './index.html?event=' + encodeURIComponent(nye.id)
          });
        });
      }
    } catch (e) { /* follower version is optional */ }
    let pushed = 0;
    await Promise.all((subs || []).map(async function (sub) {
      try {
        await sendAnyPush(webpush, { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, (sub.user_id && followPayload[sub.user_id]) || payload);
        pushed++;
      } catch (err) {
        if (err && (err.statusCode === 404 || err.statusCode === 410)) {
          await supabase.from('push_subscriptions').delete().eq('endpoint', sub.endpoint);
        }
      }
    }));
    return { sent: true, events: fresh.map(function (e) { return e.id; }), pushed: pushed, early: early };
  } catch (e) {
    return { error: e.message || 'failed' };
  }
}

async function announceEarlyToMembers(supabase, earlyEvents) {
  try {
    if (!earlyEvents.length) return { skipped: 'none' };
    const { data: flag } = await supabase.from('app_flags').select('value').eq('key', 'known_early_events').maybeSingle();
    let known = [];
    try { known = flag && flag.value ? JSON.parse(flag.value) : []; } catch (e) { known = []; }
    const fresh = earlyEvents.filter(function (e) { return known.indexOf(e.id) < 0; });
    if (!fresh.length) return { skipped: 'nothing_new' };
    await supabase.from('app_flags').upsert({ key: 'known_early_events', value: JSON.stringify(known.concat(fresh.map(function (e) { return e.id; }))), updated_at: new Date().toISOString() });
    const members = await memberUserIds(supabase);
    const { data: allSubs } = await supabase.from('push_subscriptions').select('endpoint, p256dh, auth, user_id, prefs');
    const subs = (allSubs || []).filter(function (x) { return wantsPush(x, 'parties'); });
    const mine = (subs || []).filter(function (s) { return s.user_id && members.has(s.user_id); });
    const ev = fresh[0];
    const venue = String(ev.venue || '').split(' · ')[0];
    const payload = JSON.stringify(fresh.length === 1 ? {
      title: 'Early access: ' + ev.name + ' ⚡',
      body: shortDate(ev.date) + (venue ? ' at ' + venue : '') + '. Members see it 48 hours before everyone else. ' + (ev.guestlistStatus === 'none' ? (ev.discount ? 'Grab your discounted tickets first.' : 'Grab your tickets first.') : 'Get on the list first.'),
      url: './index.html?event=' + encodeURIComponent(ev.id)
    } : {
      title: fresh.length + ' new parties, early access ⚡',
      body: fresh.slice(0, 4).map(function (e) { return e.name + ' (' + shortDate(e.date) + ')'; }).join(' · ') + '. Members see them 48 hours early.',
      url: './index.html'
    });
    webpush.setVapidDetails('mailto:amsterdamguestlistservice@outlook.com', process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);
    let pushed = 0;
    await Promise.all(mine.map(async function (sub) {
      try { await sendAnyPush(webpush, { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, payload); pushed++; } catch (e) { /* ignore */ }
    }));
    return { events: fresh.map(function (e) { return e.id; }), pushed: pushed };
  } catch (e) {
    return { error: e.message || 'failed' };
  }
}


// Thursday evening: "Plan your weekend" push with the open guestlists Fri-Sun.
// Goes through push_outbox (audience 'all'), once per Thursday.
async function sendPlannerPush(supabase, opts) {
  opts = opts || {};
  try {
    const fmt = function (ms) { return new Date(ms).toLocaleDateString('en-CA', { timeZone: 'Europe/Amsterdam' }); };
    const today = fmt(Date.now());
    const weekday = new Date().toLocaleDateString('en-GB', { timeZone: 'Europe/Amsterdam', weekday: 'long' });
    if (weekday !== 'Thursday' && !opts.force) return { skipped: 'not_thursday' };
    const hour = Number(new Date().toLocaleString('en-GB', { timeZone: 'Europe/Amsterdam', hour: '2-digit', hour12: false }));
    if (hour < 19 && !opts.force) return { skipped: 'too_early' };
    const from = fmt(Date.now() + 864e5), to = fmt(Date.now() + 3 * 864e5); // Fri .. Sun
    const events = (await loadEvents()).filter(function (e) {
      return e.date >= from && e.date <= to && isPublicNow(e) && e.guestlistStatus !== 'none' && e.guestlistStatus !== 'closed' && !e.flyerPending;
    }).sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });
    if (!events.length) return { skipped: 'no_open_guestlists' };
    const short = function (n) { return n === 'Behind Closed Doors' ? 'BCD' : n; };
    const dayName = function (iso) { return new Date(iso + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', timeZone: 'UTC' }); };
    const byDay = [];
    events.forEach(function (e) {
      const d = dayName(e.date); const last = byDay[byDay.length - 1];
      if (last && last.d === d) { if (last.n.indexOf(short(e.name)) < 0) last.n.push(short(e.name)); } else byDay.push({ d: d, n: [short(e.name)] });
    });
    // A playful title that rotates every week (the parties line below keeps it useful).
    const titles = ['Your weekend called 📞', 'Outfit: ready ✅ Plans: ?', 'The group chat wants to know 👀', 'Plan your weekend 🗓️'];
    const week = Math.floor((Date.now() / 864e5 + 3) / 7);
    const title = titles[week % titles.length];
    const body = byDay.map(function (x) { return x.d + ': ' + x.n.join(', '); }).join(' · ') + '. Pick your nights, one tap for all.';
    if (opts.dryRun) return { dryRun: true, title: title, body: body };
    const { data: flag } = await supabase.from('app_flags').select('value').eq('key', 'planner_push').maybeSingle();
    if (flag && flag.value === today) return { skipped: 'already_sent' };
    await supabase.from('app_flags').upsert({ key: 'planner_push', value: today, updated_at: new Date().toISOString() });
    const { error } = await supabase.from('push_outbox').insert({ title: title, body: body, url: './index.html?plan=1', audience: 'all' });
    return error ? { error: error.message } : { queued: true, body: body };
  } catch (e) {
    return { error: e.message || 'failed' };
  }
}


// AGS Wrapped 2026 launch push: once, on the launch day (first run from 16:00).
const WRAPPED_LAUNCH = '2026-12-27';
async function sendWrappedPush(supabase) {
  try {
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Amsterdam' });
    if (today !== WRAPPED_LAUNCH) return { skipped: 'not_launch_day' };
    const { data: flag } = await supabase.from('app_flags').select('value').eq('key', 'wrapped_push').maybeSingle();
    if (flag && flag.value === today) return { skipped: 'already_sent' };
    await supabase.from('app_flags').upsert({ key: 'wrapped_push', value: today, updated_at: new Date().toISOString() });
    const { error } = await supabase.from('push_outbox').insert({
      title: 'Your AGS Wrapped 2026 is here 🎁',
      body: 'Your first season with AGS: your nights, your club, your sound and your member number. Tap to see it and share it to your story.',
      url: './index.html?wrapped=1', audience: 'all'
    });
    return error ? { error: error.message } : { queued: true };
  } catch (e) { return { error: e.message || 'failed' }; }
}


// The evening before a party someone saved (the heart): one push per person, once per day.
// Only people who do not already hold a spot, and who have not switched off "Reminders & last spots".
async function sendSavedPush(supabase, opts) {
  opts = opts || {};
  try {
    if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) return { skipped: 'no_vapid' };
    const tomorrow = new Date(Date.now() + 864e5).toLocaleDateString('en-CA', { timeZone: 'Europe/Amsterdam' });
    const events = (await loadEvents()).filter(function (e) { return e.date === tomorrow && isPublicNow(e); });
    if (!events.length) return { skipped: 'no_events_tomorrow' };

    const ids = events.map(function (e) { return e.id; });
    const { data: lists } = await supabase.from('event_guestlists').select('event_id, enabled, deadline').in('event_id', ids);
    const now = new Date();
    const open = {};
    (lists || []).forEach(function (g) { open[g.event_id] = g.enabled && new Date(g.deadline) > now; });
    const usable = events.filter(function (e) { return open[e.id] || e.ticketUrl; });
    if (!usable.length) return { skipped: 'nothing_to_offer' };

    const { data: saved } = await supabase.from('saved_events').select('user_id, event_id').in('event_id', usable.map(function (e) { return e.id; }));
    if (!saved || !saved.length) return { skipped: 'nobody_saved' };
    const { data: claims } = await supabase.from('guestlist_claims').select('user_id, event_id').in('event_id', usable.map(function (e) { return e.id; }));
    const held = new Set((claims || []).map(function (c) { return c.user_id + '|' + c.event_id; }));

    // user -> events they saved, still without a spot
    const byUser = {};
    saved.forEach(function (r) { if (!held.has(r.user_id + '|' + r.event_id)) (byUser[r.user_id] = byUser[r.user_id] || []).push(r.event_id); });
    const userIds = Object.keys(byUser);
    if (!userIds.length) return { skipped: 'everyone_has_a_spot' };
    const { data: subs } = await supabase.from('push_subscriptions').select('endpoint, p256dh, auth, user_id, prefs').in('user_id', userIds);
    const targets = (subs || []).filter(function (x) { return wantsPush(x, 'reminders'); });
    const venue = function (ev) { return String(ev.venue || '').split(' · ')[0]; };
    const build = function (evIds) {
      const evs = evIds.map(function (id) { return events.find(function (e) { return e.id === id; }); }).filter(Boolean);
      const e = evs[0];
      if (evs.length > 1) return { title: 'Tomorrow: ' + evs.map(function (x) { return x.name; }).join(' · '), body: 'You saved these parties. Open the app to request your spot.', url: './index.html' };
      return { title: 'Tomorrow: ' + e.name + (venue(e) ? ' at ' + venue(e) : ''), body: open[e.id] ? 'You saved this party. The guestlist is open, request your spot in the app.' : 'You saved this party. Tickets are available in the app.', url: './index.html?event=' + encodeURIComponent(e.id) };
    };
    if (opts.dryRun) return { dryRun: true, tomorrow: tomorrow, events: usable.map(function (e) { return e.id; }), people: userIds.length, devices: targets.length, example: build(byUser[userIds[0]]) };

    const flag = 'saved_push:' + tomorrow;
    const { data: done } = await supabase.from('app_flags').select('key').eq('key', flag).maybeSingle();
    if (done) return { skipped: 'already_sent' };
    await supabase.from('app_flags').insert({ key: flag, value: 'sent' });

    webpush.setVapidDetails('mailto:amsterdamguestlistservice@outlook.com', process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);
    let pushed = 0;
    await Promise.all(targets.map(async function (sub) {
      const m = build(byUser[sub.user_id]);
      try {
        await sendAnyPush(webpush, { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, JSON.stringify(m));
        pushed++;
      } catch (err) {
        if (err && (err.statusCode === 404 || err.statusCode === 410)) await supabase.from('push_subscriptions').delete().eq('endpoint', sub.endpoint);
      }
    }));
    return { sent: true, pushed: pushed, people: userIds.length };
  } catch (e) {
    return { error: e.message || 'failed' };
  }
}


// A saved party whose guestlist has just opened: one push to the people who saved it and hold no spot.
// The first ever run only records which lists are already open (so nobody gets an old list announced);
// after that every list that turns open is announced once (app_flags "listopen:<event id>").
async function sendListOpenPush(supabase, opts) {
  opts = opts || {};
  try {
    if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) return { skipped: 'no_vapid' };
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Amsterdam' });
    const events = (await loadEvents()).filter(function (e) { return e.date >= today && isPublicNow(e); });
    const isOpen = function (e) { return ['none', 'closed', 'soon'].indexOf(e.guestlistStatus) === -1 && !e.ticketsSoldOut; };
    const candidates = events.filter(isOpen);
    if (!candidates.length) return { skipped: 'no_open_lists' };
    const ids = candidates.map(function (e) { return e.id; });
    const { data: lists } = await supabase.from('event_guestlists').select('event_id, enabled, deadline').in('event_id', ids);
    const now = new Date(), live = {};
    (lists || []).forEach(function (g) { live[g.event_id] = g.enabled && new Date(g.deadline) > now; });
    const open = candidates.filter(function (e) { return live[e.id]; });
    if (!open.length) return { skipped: 'no_open_lists' };

    const keys = open.map(function (e) { return 'listopen:' + e.id; }).concat(['listopen:init']);
    const { data: seenRows } = await supabase.from('app_flags').select('key').in('key', keys);
    const seen = new Set((seenRows || []).map(function (r) { return r.key; }));
    const init = seen.has('listopen:init');
    const fresh = open.filter(function (e) { return !seen.has('listopen:' + e.id); });
    if (!fresh.length) return { skipped: 'nothing_new' };
    if (!init) {
      if (opts.dryRun) return { dryRun: true, first_run: true, would_mark: fresh.length };
      await supabase.from('app_flags').insert(fresh.map(function (e) { return { key: 'listopen:' + e.id, value: 'seen' }; }).concat([{ key: 'listopen:init', value: 'seen' }]));
      return { first_run: true, marked: fresh.length };
    }

    const { data: saved } = await supabase.from('saved_events').select('user_id, event_id').in('event_id', fresh.map(function (e) { return e.id; }));
    const { data: claims } = await supabase.from('guestlist_claims').select('user_id, event_id').in('event_id', fresh.map(function (e) { return e.id; }));
    const held = new Set((claims || []).map(function (c) { return c.user_id + '|' + c.event_id; }));
    const byUser = {};
    (saved || []).forEach(function (r) { if (!held.has(r.user_id + '|' + r.event_id)) (byUser[r.user_id] = byUser[r.user_id] || []).push(r.event_id); });
    const userIds = Object.keys(byUser);
    let targets = [];
    if (userIds.length) {
      const { data: subs } = await supabase.from('push_subscriptions').select('endpoint, p256dh, auth, user_id, prefs').in('user_id', userIds);
      targets = (subs || []).filter(function (x) { return wantsPush(x, 'parties'); });
    }
    const build = function (evIds) {
      const evs = evIds.map(function (id) { return fresh.find(function (e) { return e.id === id; }); }).filter(Boolean);
      if (evs.length > 1) return { title: 'Guestlists are open', body: evs.map(function (x) { return x.name; }).join(' · ') + '. You saved these. Request your spot in the app.', url: './index.html' };
      return { title: 'Guestlist open: ' + evs[0].name, body: 'You saved this party. The guestlist is open now, request your spot in the app.', url: './index.html?event=' + encodeURIComponent(evs[0].id) };
    };
    if (opts.dryRun) return { dryRun: true, newly_open: fresh.map(function (e) { return e.id; }), people: userIds.length, devices: targets.length, example: userIds.length ? build(byUser[userIds[0]]) : null };

    // Mark first so a parallel run never announces twice.
    await supabase.from('app_flags').insert(fresh.map(function (e) { return { key: 'listopen:' + e.id, value: 'sent' }; }));
    webpush.setVapidDetails('mailto:amsterdamguestlistservice@outlook.com', process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);
    let pushed = 0;
    await Promise.all(targets.map(async function (sub) {
      try {
        await sendAnyPush(webpush, { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, JSON.stringify(build(byUser[sub.user_id])));
        pushed++;
      } catch (err) {
        if (err && (err.statusCode === 404 || err.statusCode === 410)) await supabase.from('push_subscriptions').delete().eq('endpoint', sub.endpoint);
      }
    }));
    return { sent: true, events: fresh.length, pushed: pushed };
  } catch (e) {
    return { error: e.message || 'failed' };
  }
}

module.exports = { sendListOpenPush, sendSavedPush, maybeSendLastSpots, sendTonightPush, sendWeeklyPush, sendNewEventsPush, sendPlannerPush, sendWrappedPush, spotsThreshold };
