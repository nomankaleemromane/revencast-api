'use strict';

/*
 * Unsubscribe, suppression and Resend webhook helpers for the email endpoints.
 *
 * - Unsubscribe links carry the address (base64url) and an HMAC signature, so they
 *   cannot be forged and need no database lookup to verify. Secret: EMAIL_UNSUBSCRIBE_SECRET.
 * - email_contacts (sql/email_contacts.sql) holds addresses that must not get marketing
 *   email: unsubscribed, bounced or complained.
 * - Resend webhooks are signed with Svix headers. Secret: RESEND_WEBHOOK_SECRET.
 */

const crypto = require('crypto');
const { SITE_ORIGIN } = require('./_email-templates.js');

const WEBHOOK_TOLERANCE_SECONDS = 300;
const EMAIL_RE = /^[^\s@"(),;<>[\]\\]+@[^\s@"(),;<>[\]\\]+\.[^\s@"(),;<>[\]\\]+$/;

function getEnv(name) {
  return String(process.env[name] || '').trim();
}

function normaliseEmail(value) {
  const email = String(value || '').trim().toLowerCase();
  return EMAIL_RE.test(email) && email.length <= 254 ? email : '';
}

/* ---------- unsubscribe tokens ---------- */

function sign(email, secret) {
  return crypto.createHmac('sha256', secret).update(`unsubscribe:v1:${email}`).digest('base64url');
}

/** { m, s } for an address, or null when EMAIL_UNSUBSCRIBE_SECRET is not set. */
function unsubscribeToken(email) {
  const secret = getEnv('EMAIL_UNSUBSCRIBE_SECRET');
  const clean = normaliseEmail(email);
  if (!secret || !clean) return null;
  return { m: Buffer.from(clean, 'utf8').toString('base64url'), s: sign(clean, secret) };
}

/** The address a token belongs to, or '' when the token is not valid. */
function verifyUnsubscribeToken(m, s) {
  const secret = getEnv('EMAIL_UNSUBSCRIBE_SECRET');
  if (!secret || !m || !s) return '';
  let email = '';
  try {
    email = normaliseEmail(Buffer.from(String(m), 'base64url').toString('utf8'));
  } catch {
    return '';
  }
  if (!email) return '';
  const expected = Buffer.from(sign(email, secret));
  const given = Buffer.from(String(s));
  return expected.length === given.length && crypto.timingSafeEqual(expected, given) ? email : '';
}

/**
 * Links and headers for one marketing email.
 * pageUrl: the footer link (a page on the website with a confirm button, so link scanners cannot unsubscribe anyone).
 * headers: List-Unsubscribe with one-click POST to the API (RFC 8058), as Gmail and Yahoo require.
 */
function buildUnsubscribe({ apiOrigin, email, trackingId }) {
  const token = unsubscribeToken(email);
  if (!token) return null;
  const page = new URL('/unsubscribe', SITE_ORIGIN);
  page.searchParams.set('m', token.m);
  page.searchParams.set('s', token.s);
  if (trackingId) page.searchParams.set('t', trackingId);

  const oneClick = new URL('/api/welcome-email', apiOrigin);
  oneClick.searchParams.set('a', 'unsubscribe');
  oneClick.searchParams.set('m', token.m);
  oneClick.searchParams.set('s', token.s);
  if (trackingId) oneClick.searchParams.set('t', trackingId);

  return {
    pageUrl: page.toString(),
    headers: {
      'List-Unsubscribe': `<${oneClick.toString()}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    },
  };
}

/* ---------- Supabase ---------- */

function supabase() {
  const url = getEnv('SUPABASE_URL').replace(/\/+$/, '');
  const key = getEnv('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !key) return null;
  const headers = (prefer = '') => ({
    apikey: key,
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
    ...(prefer ? { Prefer: prefer } : {}),
  });
  return { url, headers };
}

async function readJson(response) {
  const text = await response.text().catch(() => '');
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { message: text };
  }
}

/**
 * Addresses from the list that must not get marketing email.
 * Throws when the check cannot run, so callers never send without it.
 */
async function fetchSuppressedEmails(emails) {
  const db = supabase();
  if (!db) throw new Error('Supabase is not configured');
  const clean = [...new Set(emails.map(normaliseEmail).filter(Boolean))];
  const suppressed = new Set();
  for (let i = 0; i < clean.length; i += 100) {
    const chunk = clean.slice(i, i + 100);
    const filter = `in.(${chunk.map((e) => `"${e}"`).join(',')})`;
    const response = await fetch(
      `${db.url}/rest/v1/email_contacts?select=email&status=neq.subscribed&email=${encodeURIComponent(filter)}`,
      { headers: db.headers() }
    );
    const payload = await readJson(response);
    if (!response.ok) {
      throw new Error(`Could not check unsubscribes (${payload?.message || response.status}). Apply sql/email_contacts.sql in Supabase.`);
    }
    (Array.isArray(payload) ? payload : []).forEach((row) => suppressed.add(String(row.email || '').toLowerCase()));
  }
  return suppressed;
}

const STATUS_TIME_COLUMN = { unsubscribed: 'unsubscribed_at', bounced: 'bounced_at', complained: 'complained_at' };

/** Marks an address unsubscribed, bounced or complained (creates the contact if needed). */
async function setContactStatus(email, status, source) {
  const db = supabase();
  const clean = normaliseEmail(email);
  if (!db || !clean || !STATUS_TIME_COLUMN[status]) return false;
  const now = new Date().toISOString();
  const response = await fetch(`${db.url}/rest/v1/email_contacts?on_conflict=email`, {
    method: 'POST',
    headers: db.headers('resolution=merge-duplicates,return=minimal'),
    body: JSON.stringify({ email: clean, status, status_source: source, [STATUS_TIME_COLUMN[status]]: now, updated_at: now }),
  });
  return response.ok;
}

/** Undoes an unsubscribe. Bounced or complained addresses stay blocked. */
async function resubscribeContact(email) {
  const db = supabase();
  const clean = normaliseEmail(email);
  if (!db || !clean) return false;
  const response = await fetch(`${db.url}/rest/v1/email_contacts?email=eq.${encodeURIComponent(clean)}&status=eq.unsubscribed`, {
    method: 'PATCH',
    headers: db.headers('return=representation'),
    body: JSON.stringify({ status: 'subscribed', status_source: 'resubscribe_page', updated_at: new Date().toISOString() }),
  });
  if (!response.ok) return false;
  const rows = await readJson(response);
  return Array.isArray(rows) && rows.length > 0;
}

async function findSendByProviderId(providerEmailId) {
  const db = supabase();
  if (!db || !providerEmailId) return null;
  const response = await fetch(
    `${db.url}/rest/v1/reengagement_email_sends?provider_email_id=eq.${encodeURIComponent(providerEmailId)}&select=tracking_id,firebase_uid,email&limit=1`,
    { headers: db.headers() }
  );
  if (!response.ok) return null;
  const rows = await readJson(response);
  return Array.isArray(rows) ? rows[0] || null : null;
}

async function findSendByTrackingId(trackingId) {
  const db = supabase();
  if (!db || !trackingId) return null;
  const response = await fetch(
    `${db.url}/rest/v1/reengagement_email_sends?tracking_id=eq.${encodeURIComponent(trackingId)}&select=tracking_id,firebase_uid,email&limit=1`,
    { headers: db.headers() }
  );
  if (!response.ok) return null;
  const rows = await readJson(response);
  return Array.isArray(rows) ? rows[0] || null : null;
}

async function updateSend(trackingId, updates) {
  const db = supabase();
  if (!db || !trackingId) return;
  await fetch(`${db.url}/rest/v1/reengagement_email_sends?tracking_id=eq.${encodeURIComponent(trackingId)}`, {
    method: 'PATCH',
    headers: db.headers('return=minimal'),
    body: JSON.stringify({ ...updates, updated_at: new Date().toISOString() }),
  }).catch(() => {});
}

async function insertEvent(row) {
  const db = supabase();
  if (!db) return;
  await fetch(`${db.url}/rest/v1/reengagement_email_events`, {
    method: 'POST',
    headers: db.headers('return=minimal'),
    body: JSON.stringify(row),
  }).catch(() => {});
}

/* ---------- Resend webhooks ---------- */

async function readRawBody(req) {
  if (Buffer.isBuffer(req.body)) return req.body.toString('utf8');
  if (typeof req.body === 'string') return req.body;
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** Checks the Svix signature Resend puts on every webhook. */
function verifyWebhookSignature(rawBody, headers, secret) {
  const id = String(headers['svix-id'] || '');
  const timestamp = String(headers['svix-timestamp'] || '');
  const signatures = String(headers['svix-signature'] || '');
  if (!id || !timestamp || !signatures || !secret) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > WEBHOOK_TOLERANCE_SECONDS) return false;
  let key;
  try {
    key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  } catch {
    return false;
  }
  const expected = Buffer.from(crypto.createHmac('sha256', key).update(`${id}.${timestamp}.${rawBody}`).digest('base64'));
  return signatures.split(' ').some((part) => {
    const [version, sig] = part.split(',');
    if (version !== 'v1' || !sig) return false;
    const given = Buffer.from(sig);
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
  });
}

/** Handles one verified Resend event: blocks bounced/complained addresses and logs the event. */
async function handleResendEvent(event) {
  const type = String(event?.type || '');
  const data = event?.data || {};
  const recipients = (Array.isArray(data.to) ? data.to : [data.to]).map(normaliseEmail).filter(Boolean);
  const send = await findSendByProviderId(String(data.email_id || ''));

  let eventType = '';
  if (type === 'email.delivered') eventType = 'delivered';
  if (type === 'email.complained') eventType = 'complained';
  if (type === 'email.bounced') {
    // Resend sends email.bounced for permanent failures; skip anything explicitly marked temporary.
    const bounceType = String(data.bounce?.type || '').toLowerCase();
    if (bounceType === 'transient' || bounceType === 'temporary') return { ignored: 'transient bounce' };
    eventType = 'bounced';
  }
  if (!eventType) return { ignored: type || 'unknown event' };

  if (eventType === 'bounced' || eventType === 'complained') {
    await Promise.all(recipients.map((email) => setContactStatus(email, eventType, `resend_${eventType}`)));
    if (send) await updateSend(send.tracking_id, { status: eventType });
  }
  if (send) {
    await insertEvent({ tracking_id: send.tracking_id, event_type: eventType, firebase_uid: send.firebase_uid || null, email: send.email || recipients[0] || null });
  }
  return { handled: eventType };
}

module.exports = {
  normaliseEmail,
  unsubscribeToken,
  verifyUnsubscribeToken,
  buildUnsubscribe,
  fetchSuppressedEmails,
  setContactStatus,
  resubscribeContact,
  findSendByTrackingId,
  insertEvent,
  readRawBody,
  verifyWebhookSignature,
  handleResendEvent,
};
