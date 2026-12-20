'use strict';

const crypto = require('crypto');
const { renderEmail, listTemplates, parseTemplateKey, FROM_ADDRESS, REPLY_TO, SITE_ORIGIN } = require('./_email-templates.js');
const {
  normaliseEmail,
  verifyUnsubscribeToken,
  buildUnsubscribe,
  fetchSuppressedEmails,
  setContactStatus,
  resubscribeContact,
  findSendByTrackingId,
  insertEvent,
  readRawBody,
  verifyWebhookSignature,
  handleResendEvent
} = require('./_email-compliance.js');
const { EMAIL_ADMIN_ACTIONS, handleEmailAdminAction } = require('./_email-admin.js');

function getEnv(name) {
  return String(process.env[name] || '').trim();
}

function supabaseHeaders(serviceRoleKey, prefer = '') {
  return {
    apikey: serviceRoleKey,
    Authorization: `Bearer ${serviceRoleKey}`,
    'Content-Type': 'application/json',
    ...(prefer ? { Prefer: prefer } : {})
  };
}

async function parseJsonSafe(response) {
  const text = await response.text().catch(() => '');
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { error: text };
  }
}

// The API's own origin, used for the one-click unsubscribe URL in the List-Unsubscribe header.
function getOrigin(req) {
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').trim();
  const proto = String(req.headers['x-forwarded-proto'] || 'https').trim();
  return host ? `${proto}://${host}` : 'https://revencast-api.vercel.app';
}

function buildTrackingId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return `${Date.now()}-${crypto.randomBytes(12).toString('hex')}`;
}

/*
 * Links in emails now go straight to www.revencast.com (no redirect through this API and no
 * open pixel): links on a different domain from the sender are a strong spam signal.
 * The website reports the visit itself (src/lib/emailTracking.js) with a GET ...&b=1 beacon,
 * and the email_tracking_id in the link still carries purchase attribution to checkout.
 */

async function insertTrackingSend(row) {
  const SUPABASE_URL = getEnv('SUPABASE_URL');
  const SUPABASE_SERVICE_ROLE_KEY = getEnv('SUPABASE_SERVICE_ROLE_KEY');
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) return false;
  try {
    const response = await fetch(`${SUPABASE_URL.replace(/\/+$/, '')}/rest/v1/reengagement_email_sends`, {
      method: 'POST',
      headers: supabaseHeaders(SUPABASE_SERVICE_ROLE_KEY, 'return=minimal'),
      body: JSON.stringify(row)
    });
    return response.ok;
  } catch {
    return false;
  }
}

async function updateTrackingSend(trackingId, updates) {
  const SUPABASE_URL = getEnv('SUPABASE_URL');
  const SUPABASE_SERVICE_ROLE_KEY = getEnv('SUPABASE_SERVICE_ROLE_KEY');
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !trackingId) return;
  try {
    await fetch(`${SUPABASE_URL.replace(/\/+$/, '')}/rest/v1/reengagement_email_sends?tracking_id=eq.${encodeURIComponent(trackingId)}`, {
      method: 'PATCH',
      headers: supabaseHeaders(SUPABASE_SERVICE_ROLE_KEY, 'return=minimal'),
      body: JSON.stringify({ ...updates, updated_at: new Date().toISOString() })
    });
  } catch {}
}

async function insertTrackingEvent(row) {
  const SUPABASE_URL = getEnv('SUPABASE_URL');
  const SUPABASE_SERVICE_ROLE_KEY = getEnv('SUPABASE_SERVICE_ROLE_KEY');
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) return;
  try {
    await fetch(`${SUPABASE_URL.replace(/\/+$/, '')}/rest/v1/reengagement_email_events`, {
      method: 'POST',
      headers: supabaseHeaders(SUPABASE_SERVICE_ROLE_KEY, 'return=minimal'),
      body: JSON.stringify(row)
    });
  } catch {}
}

function parseTrackingId(value) {
  return String(value || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 120);
}

function safeTargetUrl(raw) {
  const fallback = 'https://www.revencast.com/pricing?return_context=simulation_resume&utm_source=email&utm_medium=reengagement&utm_campaign=preview_upgrade';
  const value = String(raw || '').trim();
  if (!value) return fallback;
  try {
    const url = new URL(value, 'https://www.revencast.com');
    const host = url.hostname.toLowerCase();
    if (host === 'revencast.com' || host === 'www.revencast.com') return url.toString();
  } catch {}
  return fallback;
}

async function getTrackingSendRow(trackingId) {
  const SUPABASE_URL = getEnv('SUPABASE_URL');
  const SUPABASE_SERVICE_ROLE_KEY = getEnv('SUPABASE_SERVICE_ROLE_KEY');
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !trackingId) return null;
  try {
    const response = await fetch(
      `${SUPABASE_URL.replace(/\/+$/, '')}/rest/v1/reengagement_email_sends?tracking_id=eq.${encodeURIComponent(trackingId)}&select=tracking_id,firebase_uid,email&limit=1`,
      { headers: supabaseHeaders(SUPABASE_SERVICE_ROLE_KEY) }
    );
    const payload = await parseJsonSafe(response);
    if (!response.ok) return null;
    return Array.isArray(payload) ? payload[0] : null;
  } catch {
    return null;
  }
}

function transparentGif() {
  return Buffer.from('R0lGODlhAQABAPAAAP///wAAACH5BAAAAAAALAAAAAABAAEAAAICRAEAOw==', 'base64');
}

async function handleTrackingRequest(req, res) {
  const trackingId = parseTrackingId(req.query?.t);
  const eventType = String(req.query?.e || '').trim().toLowerCase() === 'click' ? 'click' : 'open';
  const targetUrl = safeTargetUrl(req.query?.u);

  if (trackingId) {
    try {
      const send = await getTrackingSendRow(trackingId);
      if (send) {
        await insertTrackingEvent({
          tracking_id: trackingId,
          event_type: eventType,
          firebase_uid: send.firebase_uid || null,
          email: send.email || null,
          target_url: eventType === 'click' ? targetUrl : null,
          user_agent: String(req.headers['user-agent'] || '').slice(0, 500),
          ip_address: String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim().slice(0, 120),
          referrer: String(req.headers.referer || req.headers.referrer || '').slice(0, 500)
        });
      }
    } catch {
      // Tracking must never block an email open pixel or click redirect.
    }
  }

  // Beacon from the website when someone lands from an email link (no redirect, no body).
  if (String(req.query?.b || '') === '1') {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(204).end();
  }

  // Older emails still link through here; keep redirecting them to the website.
  if (eventType === 'click') {
    res.statusCode = 302;
    res.setHeader('Location', targetUrl);
    return res.end();
  }

  const gif = transparentGif();
  res.setHeader('Content-Type', 'image/gif');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.setHeader('Content-Length', String(gif.length));
  return res.status(200).end(gif);
}

/* ---------- unsubscribe ---------- */

function tokenFrom(source) {
  return {
    m: String(source?.m || '').slice(0, 400),
    s: String(source?.s || '').slice(0, 200),
    t: parseTrackingId(source?.t)
  };
}

async function logUnsubscribeEvent(trackingId, email) {
  if (!trackingId) return;
  const send = await findSendByTrackingId(trackingId);
  if (send && String(send.email || '').toLowerCase() === email) {
    await insertEvent({ tracking_id: trackingId, event_type: 'unsubscribed', firebase_uid: send.firebase_uid || null, email });
  }
}

// Someone opened the List-Unsubscribe URL in a browser: show the website's page instead.
function redirectToUnsubscribePage(req, res) {
  const { m, s, t } = tokenFrom(req.query);
  const page = new URL('/unsubscribe', SITE_ORIGIN);
  if (m) page.searchParams.set('m', m);
  if (s) page.searchParams.set('s', s);
  if (t) page.searchParams.set('t', t);
  res.statusCode = 302;
  res.setHeader('Location', page.toString());
  return res.end();
}

// RFC 8058 one-click unsubscribe: the mail app POSTs "List-Unsubscribe=One-Click" to the header URL.
async function handleOneClickUnsubscribe(req, res) {
  const { m, s, t } = tokenFrom(req.query);
  const email = verifyUnsubscribeToken(m, s);
  if (!email) return res.status(400).json({ error: 'Invalid unsubscribe link' });
  const ok = await setContactStatus(email, 'unsubscribed', 'one_click');
  if (!ok) return res.status(500).json({ error: 'Could not unsubscribe' });
  await logUnsubscribeEvent(t, email);
  return res.status(200).json({ ok: true });
}

// The website's /unsubscribe page (confirm button, then an undo button).
async function handleUnsubscribePage(req, res, action) {
  const { m, s, t } = tokenFrom(req.body);
  const email = verifyUnsubscribeToken(m, s);
  if (!email) return res.status(400).json({ error: 'This unsubscribe link is not valid. Reply to any of our emails and we will remove you by hand.' });
  if (action === 'unsubscribe') {
    const ok = await setContactStatus(email, 'unsubscribed', 'unsubscribe_page');
    if (!ok) return res.status(500).json({ error: 'Could not unsubscribe right now. Please try again in a minute.' });
    await logUnsubscribeEvent(t, email);
    return res.status(200).json({ ok: true, status: 'unsubscribed' });
  }
  await resubscribeContact(email);
  return res.status(200).json({ ok: true, status: 'subscribed' });
}

/* ---------- Resend webhooks (bounces, complaints, deliveries) ---------- */

async function handleResendWebhook(req, res) {
  const secret = getEnv('RESEND_WEBHOOK_SECRET');
  if (!secret) return res.status(500).json({ error: 'Resend webhook is not configured' });
  let rawBody = '';
  try {
    rawBody = await readRawBody(req);
  } catch {
    return res.status(400).json({ error: 'Could not read body' });
  }
  if (!verifyWebhookSignature(rawBody, req.headers, secret)) return res.status(401).json({ error: 'Invalid signature' });
  let event;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return res.status(400).json({ error: 'Invalid JSON' });
  }
  const result = await handleResendEvent(event);
  return res.status(200).json({ ok: true, ...result });
}

async function handler(req, res) {
  const { authorizeRequest, setCors } = await import('./_auth-utils.js');
  setCors(res, 'GET, POST, OPTIONS');

  try {
    if (req.method === 'OPTIONS') return res.status(200).end();
    const isUnsubscribeUrl = String(req.query?.a || '') === 'unsubscribe';
    if (req.method === 'GET') {
      if (isUnsubscribeUrl) return redirectToUnsubscribePage(req, res);
      return handleTrackingRequest(req, res);
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    // Public routes (no sign-in): Resend webhooks, one-click unsubscribe, and the website's unsubscribe page.
    // The webhook check must run before anything reads req.body, so the raw body is still available.
    if (req.headers['svix-id']) return handleResendWebhook(req, res);
    if (isUnsubscribeUrl) return handleOneClickUnsubscribe(req, res);
    const publicAction = String(req.body?.action || '').trim();
    if (publicAction === 'unsubscribe' || publicAction === 'resubscribe') return handleUnsubscribePage(req, res, publicAction);

    const auth = await authorizeRequest(req, res, {
      allowInternalSecret: false,
      allowBearer: true,
      allowAnonymous: false
    });
    if (!auth || !auth.ok) return;

    const RESEND_API_KEY = getEnv('RESEND_API_KEY');
    if (!RESEND_API_KEY) {
      return res.status(500).json({ error: 'RESEND_API_KEY is not configured' });
    }

    const action = String(req.body?.action || 'welcome').trim();

    // ─── Welcome Email Flow ───
    // DISABLED: welcome emails are now sent exclusively from the supabase-proxy handler
    // (ensureUserAccount → sendWelcomeEmail). This path is intentionally a no-op to avoid
    // duplicate sends. Returns 200 so any caller expecting a success response isn't broken.
    if (action === 'welcome') {
      return res.status(200).json({ ok: true, skipped: true, reason: 'Welcome email sending disabled on this endpoint' });
    }

    // ─── Admin email templates (admin console "Templates" tab) ───
    if (action === 'list_templates' || action === 'preview_template' || action === 'reengage' || EMAIL_ADMIN_ACTIONS.has(action)) {
      const adminEmails = new Set([
        'nomanromane@gmail.com',
        'armaan2004ahmed@gmail.com',
      ]);
      const adminEmail = String(auth.email || '').trim().toLowerCase();
      if (!adminEmails.has(adminEmail)) {
        return res.status(403).json({ error: 'Only admins can use email templates' });
      }

      // Contacts, tags and the other email tools (api/_email-admin.js).
      if (EMAIL_ADMIN_ACTIONS.has(action)) {
        return handleEmailAdminAction(action, req.body || {}, res, auth, { apiOrigin: getOrigin(req), resendApiKey: RESEND_API_KEY });
      }

      if (action === 'list_templates') {
        return res.status(200).json({ templates: listTemplates() });
      }

      // Renders the real email for the admin preview (nothing is sent or stored).
      if (action === 'preview_template') {
        const rendered = renderEmail(req.body?.template_key, {
          recipient: req.body?.recipient || {},
          subject: req.body?.subject_line,
          customBody: req.body?.custom_body
        });
        return res.status(200).json({ template_key: rendered.key, subject: rendered.subject, html: rendered.html, text: rendered.text });
      }

      const { recipients, custom_body, subject_line } = req.body || {};
      const templateKey = parseTemplateKey(req.body?.template_key);

      if (!Array.isArray(recipients) || recipients.length === 0) {
        return res.status(400).json({ error: 'recipients array is required with at least one recipient' });
      }
      if (recipients.length > 50) {
        return res.status(400).json({ error: 'Cannot send to more than 50 recipients at once' });
      }

      // Marketing email must carry a working unsubscribe link, so refuse to send without the signing secret.
      if (!getEnv('EMAIL_UNSUBSCRIBE_SECRET')) {
        return res.status(500).json({ error: 'EMAIL_UNSUBSCRIBE_SECRET is not configured, so unsubscribe links cannot be created. Nothing was sent.' });
      }

      const errors = [];
      const skipped = [];
      const seen = new Set();
      const valid = [];
      for (const recipient of recipients) {
        const raw = String(recipient?.email || '').trim().toLowerCase();
        const email = normaliseEmail(raw);
        if (!email) {
          errors.push({ email: raw, error: 'Missing or invalid email address' });
          continue;
        }
        if (seen.has(email)) continue;
        seen.add(email);
        valid.push({ recipient, email });
      }

      // Never email anyone who unsubscribed, bounced or marked us as spam.
      let suppressed;
      try {
        suppressed = await fetchSuppressedEmails(valid.map((item) => item.email));
      } catch (err) {
        return res.status(500).json({ error: err?.message || 'Could not check unsubscribes. Nothing was sent.' });
      }

      const apiOrigin = getOrigin(req);
      const jobs = [];
      for (const { recipient, email } of valid) {
        if (suppressed.has(email)) {
          skipped.push({ email, reason: 'unsubscribed_or_bounced' });
          continue;
        }
        const trackingId = buildTrackingId();
        const unsubscribe = buildUnsubscribe({ apiOrigin, email, trackingId });
        const rendered = renderEmail(templateKey, {
          recipient: { ...recipient, email },
          subject: subject_line,
          customBody: custom_body,
          trackingId,
          unsubscribeUrl: unsubscribe.pageUrl
        });
        jobs.push({ recipient, email, trackingId, rendered, headers: unsubscribe.headers });
      }

      await Promise.all(jobs.map((job) => insertTrackingSend({
        tracking_id: job.trackingId,
        firebase_uid: String(job.recipient.firebase_uid || '').trim() || null,
        email: job.email,
        display_name: String(job.recipient.name || '').trim() || null,
        idea_name: String(job.recipient.idea_name || '').trim() || null,
        target_country: String(job.recipient.target_country || '').trim() || null,
        preview_report_id: String(job.recipient.preview_report_id || '').trim() || null,
        subject: job.rendered.subject,
        status: 'pending'
      })));

      // One Resend batch call per request (up to 100 emails) stays inside Resend's per-second rate limit.
      const results = [];
      if (jobs.length) {
        let ids = [];
        let batchError = '';
        try {
          const response = await fetch('https://api.resend.com/emails/batch', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${RESEND_API_KEY}`,
              'User-Agent': 'Revencast/1.0'
            },
            body: JSON.stringify(jobs.map((job) => ({
              from: FROM_ADDRESS,
              to: job.email,
              reply_to: REPLY_TO,
              subject: job.rendered.subject,
              html: job.rendered.html,
              text: job.rendered.text,
              headers: job.headers
            })))
          });
          const payload = await parseJsonSafe(response);
          if (response.ok) ids = Array.isArray(payload?.data) ? payload.data : [];
          else batchError = payload?.message || payload?.error || `resend_${response.status}`;
        } catch (err) {
          batchError = err?.message || 'Network error';
        }

        const sentAt = new Date().toISOString();
        await Promise.all(jobs.map(async (job, index) => {
          if (batchError) {
            await updateTrackingSend(job.trackingId, { status: 'failed', error: batchError });
            errors.push({ email: job.email, error: batchError });
            return;
          }
          const providerId = ids[index]?.id || null;
          await updateTrackingSend(job.trackingId, { status: 'sent', provider_email_id: providerId, sent_at: sentAt });
          await insertTrackingEvent({
            tracking_id: job.trackingId,
            event_type: 'sent',
            firebase_uid: String(job.recipient.firebase_uid || '').trim() || null,
            email: job.email
          });
          results.push({ email: job.email, status: 'sent', email_id: providerId || '', tracking_id: job.trackingId });
        }));
      }

      return res.status(200).json({
        ok: true,
        template_key: templateKey,
        sent_count: results.length,
        error_count: errors.length,
        skipped_count: skipped.length,
        results,
        errors: errors.length > 0 ? errors : undefined,
        skipped: skipped.length > 0 ? skipped : undefined
      });
    }

    return res.status(400).json({ error: `Unknown action: ${action}` });

  } catch (err) {
    setCors(res, 'GET, POST, OPTIONS');
    return res.status(500).json({ error: 'Email request failed', details: err?.message || 'Unknown error' });
  }
}

module.exports = handler;
module.exports.config = { runtime: 'nodejs' };
