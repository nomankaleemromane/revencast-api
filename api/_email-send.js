'use strict';

/*
 * Sends marketing email through Resend's batch endpoint, with everything a marketing send needs:
 * de-duplication, the suppression list (unsubscribed / bounced / complained are never emailed),
 * a tracking id per email, the signed unsubscribe link and one-click headers, and a row in
 * reengagement_email_sends that the Resend webhook later updates (delivered, bounced, ...).
 *
 * Used by the admin Templates tab (reengage), test sends and the campaign queue.
 */

const crypto = require('crypto');
const { FROM_ADDRESS, REPLY_TO } = require('./_email-templates.js');
const { normaliseEmail, buildUnsubscribe, fetchSuppressedEmails } = require('./_email-compliance.js');
const { db } = require('./_email-db.js');

const RESEND_BATCH_LIMIT = 100;

class SendError extends Error {
  constructor(message, status = 500) {
    super(message);
    this.status = status;
  }
}

function buildTrackingId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return `${Date.now()}-${crypto.randomBytes(12).toString('hex')}`;
}

const clean = (value) => String(value ?? '').trim() || null;

async function safeDb(...args) {
  try {
    return await db(...args);
  } catch {
    return null;
  }
}

async function resendBatch(resendApiKey, emails) {
  try {
    const response = await fetch('https://api.resend.com/emails/batch', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${resendApiKey}`,
        'User-Agent': 'Revencast/1.0',
      },
      body: JSON.stringify(emails),
    });
    const text = await response.text().catch(() => '');
    let payload = {};
    try { payload = text ? JSON.parse(text) : {}; } catch { payload = { message: text }; }
    if (!response.ok) return { ids: [], error: payload?.message || payload?.error || `resend_${response.status}` };
    return { ids: Array.isArray(payload?.data) ? payload.data : [], error: '' };
  } catch (err) {
    return { ids: [], error: err?.message || 'Network error' };
  }
}

/**
 * @param {object} opts
 * @param {Array<object>} opts.recipients  [{ email, name, firebase_uid, idea_name, target_country, preview_report_id, ... }]
 * @param {Function} opts.render           (recipient, { trackingId, unsubscribeUrl }) => { subject, html, text }
 * @param {string} opts.apiOrigin          this API's origin, for the one-click unsubscribe URL
 * @param {string} opts.resendApiKey
 * @param {Function} [opts.sendRow]        (recipient) => extra columns for reengagement_email_sends
 * @param {number} [opts.max]              most recipients accepted in one call
 * @returns {Promise<{ sent_count, error_count, skipped_count, results, errors, skipped }>}
 */
async function sendMarketing({ recipients, render, apiOrigin, resendApiKey, sendRow, max = RESEND_BATCH_LIMIT }) {
  if (!Array.isArray(recipients) || recipients.length === 0) throw new SendError('recipients array is required with at least one recipient', 400);
  if (recipients.length > Math.min(max, RESEND_BATCH_LIMIT)) throw new SendError(`Cannot send to more than ${Math.min(max, RESEND_BATCH_LIMIT)} recipients at once`, 400);
  if (!resendApiKey) throw new SendError('RESEND_API_KEY is not configured');
  // Marketing email must carry a working unsubscribe link, so refuse to send without the signing secret.
  if (!String(process.env.EMAIL_UNSUBSCRIBE_SECRET || '').trim()) {
    throw new SendError('EMAIL_UNSUBSCRIBE_SECRET is not configured, so unsubscribe links cannot be created. Nothing was sent.');
  }

  const errors = [];
  const skipped = [];
  const results = [];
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

  let suppressed;
  try {
    suppressed = await fetchSuppressedEmails(valid.map((item) => item.email));
  } catch (err) {
    throw new SendError(err?.message || 'Could not check unsubscribes. Nothing was sent.');
  }

  const jobs = [];
  for (const { recipient, email } of valid) {
    if (suppressed.has(email)) {
      skipped.push({ email, reason: 'unsubscribed_or_bounced' });
      continue;
    }
    const trackingId = buildTrackingId();
    const unsubscribe = buildUnsubscribe({ apiOrigin, email, trackingId });
    let rendered;
    try {
      rendered = render({ ...recipient, email }, { trackingId, unsubscribeUrl: unsubscribe.pageUrl });
    } catch (err) {
      errors.push({ email, error: err?.message || 'Could not render the email' });
      continue;
    }
    jobs.push({ recipient, email, trackingId, rendered, headers: unsubscribe.headers });
  }

  if (jobs.length) {
    await safeDb('POST', 'reengagement_email_sends', {
      prefer: 'return=minimal',
      body: jobs.map((job) => ({
        tracking_id: job.trackingId,
        firebase_uid: clean(job.recipient.firebase_uid),
        email: job.email,
        display_name: clean(job.recipient.name),
        idea_name: clean(job.recipient.idea_name),
        target_country: clean(job.recipient.target_country),
        preview_report_id: clean(job.recipient.preview_report_id),
        subject: job.rendered.subject,
        status: 'pending',
        ...(sendRow ? sendRow(job.recipient) : {}),
      })),
    });

    const { ids, error: batchError } = await resendBatch(resendApiKey, jobs.map((job) => ({
      from: FROM_ADDRESS,
      to: job.email,
      reply_to: REPLY_TO,
      subject: job.rendered.subject,
      html: job.rendered.html,
      text: job.rendered.text,
      headers: job.headers,
    })));

    const now = new Date().toISOString();
    await Promise.all(jobs.map(async (job, index) => {
      const where = { query: { tracking_id: `eq.${job.trackingId}` }, prefer: 'return=minimal' };
      if (batchError) {
        await safeDb('PATCH', 'reengagement_email_sends', { ...where, body: { status: 'failed', error: batchError, updated_at: now } });
        errors.push({ email: job.email, error: batchError });
        return;
      }
      const providerId = ids[index]?.id || null;
      await safeDb('PATCH', 'reengagement_email_sends', { ...where, body: { status: 'sent', provider_email_id: providerId, sent_at: now, updated_at: now } });
      await safeDb('POST', 'reengagement_email_events', {
        prefer: 'return=minimal',
        body: { tracking_id: job.trackingId, event_type: 'sent', firebase_uid: clean(job.recipient.firebase_uid), email: job.email },
      });
      results.push({ email: job.email, status: 'sent', email_id: providerId || '', tracking_id: job.trackingId });
    }));

    if (results.length) {
      await safeDb('PATCH', 'email_contacts', {
        query: { email: `in.(${results.map((r) => `"${r.email.replace(/["\\]/g, '')}"`).join(',')})` },
        prefer: 'return=minimal',
        body: { last_sent_at: now },
      });
    }
  }

  return {
    sent_count: results.length,
    error_count: errors.length,
    skipped_count: skipped.length,
    results,
    errors: errors.length ? errors : undefined,
    skipped: skipped.length ? skipped : undefined,
  };
}

module.exports = { sendMarketing, buildTrackingId, SendError, RESEND_BATCH_LIMIT };
