'use strict';

/*
 * Per-campaign results (admin Campaigns tab → a sent campaign).
 *
 * Sources:
 *   reengagement_email_sends (campaign_id)  one row per email sent
 *   reengagement_email_events               delivered / bounced / complained (Resend webhook),
 *                                           click (website beacon), unsubscribed, open (old emails)
 *   stripe_checkout_sessions                purchases. "From the email" = the checkout carried this
 *                                           campaign's email_tracking_id (the link in the email);
 *                                           "within 7 days" = any purchase by a recipient in the
 *                                           7 days after their email, link or not.
 */

const { db } = require('./_email-db.js');

const PAGE = 1000;
const MAX_SENDS = 50000;
const ATTRIBUTION_DAYS = 7;
const DAY_MS = 864e5;

/* Gmail / Yahoo bulk sender guidance and common ESP thresholds. */
const LIMITS = {
  bounce: { warn: 0.02, bad: 0.05 },
  complaint: { warn: 0.001, bad: 0.003 },
  unsubscribe: { warn: 0.01, bad: 0.02 },
};

const ts = (value) => {
  const t = new Date(value || 0).getTime();
  return Number.isFinite(t) && t > 0 ? t : 0;
};
const rate = (n, d) => (d ? Math.round((n / d) * 10000) / 10000 : null);
const dayOf = (t) => new Date(t).toISOString().slice(0, 10);

function parseJson(value) {
  if (!value) return {};
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { return {}; }
}

function isPaid(row) {
  return String(row?.status || '').toLowerCase() === 'paid'
    || String(row?.payment_status || '').toLowerCase() === 'paid'
    || Boolean(row?.paid_at || row?.credited_at);
}

function checkoutTrackingId(row) {
  const raw = parseJson(row?.raw_session);
  const meta = parseJson(row?.metadata);
  return String(row?.email_tracking_id || meta.email_tracking_id || raw?.metadata?.email_tracking_id || raw?.payment_intent_data?.metadata?.email_tracking_id || '').trim();
}

function health(counts, sent) {
  const out = [];
  if (!sent) return out;
  const check = (key, value, label, advice) => {
    const l = LIMITS[key];
    if (value == null) return;
    const pct = `${(value * 100).toFixed(value < 0.01 ? 2 : 1)}%`;
    if (value >= l.bad) out.push({ level: 'bad', key, title: `${label} ${pct} is too high`, detail: advice });
    else if (value >= l.warn) out.push({ level: 'warn', key, title: `${label} ${pct} is above ${(l.warn * 100).toFixed(key === 'complaint' ? 1 : 0)}%`, detail: advice });
  };
  check('bounce', rate(counts.bounced, sent), 'Bounce rate', 'Many addresses do not exist. Only email people who signed up or agreed, and remove old imported lists. Bounced addresses are already suppressed.');
  check('complaint', rate(counts.complained, sent), 'Spam complaint rate', 'Gmail starts filtering above 0.1% and blocks above 0.3%. Send only to engaged contacts for a while and make the email clearly expected.');
  check('unsubscribe', rate(counts.unsubscribed, sent), 'Unsubscribe rate', 'More people than usual opted out. Check that this audience expected this email.');
  if (sent < 100 && out.length) out.push({ level: 'info', key: 'sample', title: 'Small campaign', detail: `With ${sent} emails, a single bounce or complaint moves these rates a lot.` });
  return out;
}

/**
 * @param {{ sends: Array, checkouts: Array, now?: number }} input
 *   sends: [{ tracking_id, firebase_uid, email, sent_at, status, events: [{ event_type, created_at }] }]
 */
function computeStats({ sends = [], checkouts = [], now = Date.now() }) {
  const sent = sends.filter((s) => s.sent_at || String(s.status || '') === 'sent');
  const counts = { sent: sent.length, delivered: 0, bounced: 0, complained: 0, unsubscribed: 0, clicked: 0, opened: 0 };
  const days = new Map();
  const bump = (t, key, n = 1) => {
    if (!t) return;
    const d = dayOf(t);
    if (!days.has(d)) days.set(d, { date: d, clicks: 0, purchases: 0, revenue_cents: 0, unsubscribes: 0 });
    days.get(d)[key] += n;
  };

  const byTracking = new Map();
  const sendsByUid = new Map();
  for (const s of sent) {
    byTracking.set(String(s.tracking_id || ''), s);
    const uid = String(s.firebase_uid || '').trim();
    if (uid) {
      if (!sendsByUid.has(uid)) sendsByUid.set(uid, []);
      sendsByUid.get(uid).push(ts(s.sent_at));
    }
    const types = new Map();
    for (const e of Array.isArray(s.events) ? s.events : []) {
      const type = String(e.event_type || '');
      if (!types.has(type)) types.set(type, ts(e.created_at));
    }
    if (types.has('delivered')) counts.delivered += 1;
    if (types.has('bounced') || s.status === 'bounced') counts.bounced += 1;
    if (types.has('complained') || s.status === 'complained') counts.complained += 1;
    if (types.has('unsubscribed')) { counts.unsubscribed += 1; bump(types.get('unsubscribed'), 'unsubscribes'); }
    if (types.has('click')) { counts.clicked += 1; bump(types.get('click'), 'clicks'); }
    if (types.has('open')) counts.opened += 1;
  }

  const direct = { count: 0, revenue_cents: 0 };
  const within = { count: 0, revenue_cents: 0 };
  const buyers = new Set();
  let currency = '';
  for (const c of checkouts) {
    if (!isPaid(c)) continue;
    const paidAt = ts(c.paid_at || c.credited_at || c.created_at);
    const amount = Number(c.amount_cents || 0) || 0;
    const fromLink = byTracking.has(checkoutTrackingId(c));
    const uid = String(c.firebase_uid || '').trim();
    const inWindow = Boolean(uid && paidAt && (sendsByUid.get(uid) || []).some((sentAt) => sentAt && paidAt >= sentAt && paidAt - sentAt <= ATTRIBUTION_DAYS * DAY_MS));
    if (fromLink) {
      direct.count += 1;
      direct.revenue_cents += amount;
    }
    if (fromLink || inWindow) {
      within.count += 1;
      within.revenue_cents += amount;
      if (uid) buyers.add(uid);
      bump(paidAt, 'purchases');
      bump(paidAt, 'revenue_cents', amount);
      currency = currency || String(c.currency || '').toLowerCase();
    }
  }

  const firstSent = sent.reduce((min, s) => Math.min(min, ts(s.sent_at) || Infinity), Infinity);
  const pendingDelivery = Math.max(0, counts.sent - counts.delivered - counts.bounced);
  return {
    counts,
    rates: {
      delivery: rate(counts.delivered, counts.sent),
      bounce: rate(counts.bounced, counts.sent),
      complaint: rate(counts.complained, counts.sent),
      unsubscribe: rate(counts.unsubscribed, counts.sent),
      click: rate(counts.clicked, counts.delivered || counts.sent),
      purchase: rate(buyers.size, counts.sent),
    },
    purchases: { from_link: direct, within_days: { ...within, days: ATTRIBUTION_DAYS, buyers: buyers.size }, currency: currency || 'usd' },
    pending_delivery: pendingDelivery,
    has_delivery_events: counts.delivered + counts.bounced > 0,
    health: health(counts, counts.sent),
    by_day: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)),
    first_sent_at: Number.isFinite(firstSent) ? new Date(firstSent).toISOString() : null,
    attribution_open: Number.isFinite(firstSent) ? now - firstSent < ATTRIBUTION_DAYS * DAY_MS : false,
  };
}

async function loadSends(campaignId) {
  const rows = [];
  for (let offset = 0; offset < MAX_SENDS; offset += PAGE) {
    const { data } = await db('GET', 'reengagement_email_sends', {
      query: {
        select: 'tracking_id,firebase_uid,email,sent_at,status,events:reengagement_email_events(event_type,created_at)',
        campaign_id: `eq.${campaignId}`,
        order: 'id.asc',
        limit: PAGE,
        offset,
      },
    });
    const page = Array.isArray(data) ? data : [];
    rows.push(...page);
    if (page.length < PAGE) break;
  }
  return rows;
}

async function loadCheckouts(since) {
  try {
    const { data } = await db('GET', 'stripe_checkout_sessions', {
      query: { select: '*', created_at: `gte.${since}`, order: 'created_at.asc', limit: 5000 },
    });
    return { rows: Array.isArray(data) ? data : [], available: true };
  } catch {
    return { rows: [], available: false };
  }
}

const ACTIONS = {
  async campaigns_stats(body) {
    const { getCampaign } = require('./_email-campaigns.js');
    const campaign = await getCampaign(body.id);
    const sends = await loadSends(campaign.id);
    const firstSent = sends.reduce((min, s) => Math.min(min, new Date(s.sent_at || campaign.started_at || 0).getTime() || Infinity), Infinity);
    const since = new Date(Number.isFinite(firstSent) ? firstSent - 60 * 1000 : Date.now() - DAY_MS).toISOString();
    const checkouts = await loadCheckouts(since);
    return { stats: { ...computeStats({ sends, checkouts: checkouts.rows }), purchases_available: checkouts.available } };
  },
};

module.exports = { ACTIONS, computeStats, LIMITS, ATTRIBUTION_DAYS };
