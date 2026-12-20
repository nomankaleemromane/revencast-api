'use strict';

/*
 * Email campaigns (admin "Campaigns" tab). Tables and SQL functions: sql/email_campaigns.sql.
 *
 * A campaign = one email (built-in or editor template) + an audience (tags and/or picked
 * contacts) + a time. Scheduling freezes the email content, so later template edits don't
 * change what goes out. The queue is run every minute by pg_cron (sql/email_campaign_cron.sql)
 * calling POST /api/welcome-email?a=run_queue with the x-email-queue-secret header, and once
 * right away by "Send now".
 */

const crypto = require('crypto');
const { db, rpc, inList, isUuid, uuidList, clampInt, searchTerm } = require('./_email-db.js');
const { renderEmail, renderCustomEmail, parseTemplateKey } = require('./_email-templates.js');
const { sendMarketing } = require('./_email-send.js');
const { resolveTemplate } = require('./_email-template-store.js');

class ActionError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const FIELDS = 'id,name,template_key,subject,custom_body,content,audience,status,scheduled_at,started_at,finished_at,recipient_count,sent_count,failed_count,skipped_count,last_error,created_by,updated_by,created_at,updated_at';
const LIST_FIELDS = 'id,name,template_key,subject,audience,status,scheduled_at,started_at,finished_at,recipient_count,sent_count,failed_count,skipped_count,last_error,updated_at';
const STATUSES = ['draft', 'scheduled', 'sending', 'sent', 'cancelled'];
const RECIPIENT_STATUSES = ['queued', 'sending', 'sent', 'failed', 'skipped', 'cancelled'];
const MAX_ATTEMPTS = 3;
const BATCH_SIZE = 50;
const BATCHES_PER_RUN = 2;
const MAX_DAYS_AHEAD = 90;

const actor = (auth) => String(auth?.email || '').trim().toLowerCase() || null;
const now = () => new Date().toISOString();

function cleanAudience(input = {}) {
  return {
    all: Boolean(input.all),
    tags_any: uuidList(input.tags_any, 50),
    tags_all: uuidList(input.tags_all, 50),
    tags_exclude: uuidList(input.tags_exclude, 50),
    contact_ids: uuidList(input.contact_ids, 5000),
  };
}

const audienceIsEmpty = (a) => !a.all && !a.tags_any.length && !a.tags_all.length && !a.contact_ids.length;

async function getCampaign(id) {
  if (!isUuid(id)) throw new ActionError('Unknown campaign', 404);
  const { data } = await db('GET', 'email_campaigns', { query: { select: FIELDS, id: `eq.${id}`, limit: 1 } });
  const row = Array.isArray(data) ? data[0] : null;
  if (!row) throw new ActionError('Campaign not found', 404);
  return row;
}

async function patchCampaign(id, body, where = {}) {
  const { data } = await db('PATCH', 'email_campaigns', {
    query: { id: `eq.${id}`, select: FIELDS, ...where },
    prefer: 'return=representation',
    body: { ...body, updated_at: now() },
  });
  return Array.isArray(data) ? data[0] : null;
}

async function audienceCount(audience) {
  const { data } = await rpc('email_audience_count', { p_audience: audience });
  return Number(data) || 0;
}

/** What will actually be sent, frozen at scheduling time. */
async function freezeContent(campaign) {
  const resolved = await resolveTemplate(campaign.template_key); // editor templates must be published
  if (resolved.template) {
    const t = resolved.template;
    return {
      kind: 'custom',
      key: resolved.key,
      subject: campaign.subject || '',
      template: { id: t.id, name: t.name, subject: t.subject, preheader: t.preheader, body: t.body, reason: t.reason, campaign: t.campaign, version: t.version },
    };
  }
  return { kind: 'builtin', key: resolved.key, subject: campaign.subject || '', custom_body: campaign.custom_body || '' };
}

function rendererFor(content) {
  if (content?.kind === 'custom') {
    return (recipient, opts) => renderCustomEmail(content.template, { recipient, subject: content.subject, trackingId: opts.trackingId, unsubscribeUrl: opts.unsubscribeUrl });
  }
  const key = parseTemplateKey(content?.key);
  return (recipient, opts) => renderEmail(key, { recipient, subject: content?.subject, customBody: content?.custom_body, trackingId: opts.trackingId, unsubscribeUrl: opts.unsubscribeUrl });
}

/* ---------- queue ---------- */

const isRateLimit = (msg) => /rate.?limit|too many requests|quota|daily.*limit|429/i.test(String(msg || ''));

async function upsertRecipients(rows) {
  if (!rows.length) return;
  await db('POST', 'email_campaign_recipients', {
    query: { on_conflict: 'id' },
    prefer: 'resolution=merge-duplicates,return=minimal',
    body: rows,
  });
}

/**
 * Starts due campaigns and sends up to BATCHES_PER_RUN × BATCH_SIZE queued emails.
 * @returns {{ started, claimed, sent, skipped, failed, retried, finished, stopped? }}
 */
async function runQueue({ apiOrigin, resendApiKey, batches = BATCHES_PER_RUN, batchSize = BATCH_SIZE } = {}) {
  const summary = { started: 0, claimed: 0, sent: 0, skipped: 0, failed: 0, retried: 0, finished: 0 };
  const { data: started } = await rpc('email_start_due_campaigns');
  summary.started = Number(started) || 0;
  const campaigns = new Map();

  for (let b = 0; b < batches; b += 1) {
    const { data: claimed } = await rpc('email_claim_queued', { p_limit: batchSize });
    const rows = Array.isArray(claimed) ? claimed : [];
    if (!rows.length) break;
    summary.claimed += rows.length;

    const byCampaign = new Map();
    rows.forEach((row) => {
      if (!byCampaign.has(row.campaign_id)) byCampaign.set(row.campaign_id, []);
      byCampaign.get(row.campaign_id).push(row);
    });

    for (const [campaignId, group] of byCampaign) {
      if (!campaigns.has(campaignId)) campaigns.set(campaignId, await getCampaign(campaignId).catch(() => null));
      const campaign = campaigns.get(campaignId);
      // Every row carries the same columns: PostgREST bulk upserts need matching keys.
      const base = (row) => ({ id: row.id, campaign_id: row.campaign_id, email: row.email, attempts: row.attempts || 1, tracking_id: null, sent_at: null, error: null });
      const updates = [];

      if (!campaign || !campaign.content) {
        group.forEach((row) => updates.push({ ...base(row), status: 'failed', error: 'Campaign content missing' }));
        summary.failed += group.length;
        await upsertRecipients(updates);
        continue;
      }

      let out;
      try {
        out = await sendMarketing({
          recipients: group.map((row) => ({ ...(row.attributes || {}), name: row.name || '', firebase_uid: row.firebase_uid || '', email: row.email })),
          render: rendererFor(campaign.content),
          apiOrigin,
          resendApiKey,
          sendRow: () => ({ campaign_id: campaignId }),
        });
      } catch (err) {
        out = { results: [], skipped: [], errors: group.map((row) => ({ email: row.email, error: err?.message || 'Send failed' })) };
      }

      const sentBy = new Map((out.results || []).map((r) => [r.email, r]));
      const skippedBy = new Set((out.skipped || []).map((s) => s.email));
      const errorBy = new Map((out.errors || []).map((e) => [String(e.email || '').toLowerCase(), e.error]));
      let rateLimited = false;
      const at = now();

      for (const row of group) {
        const email = String(row.email || '').toLowerCase();
        if (sentBy.has(email)) {
          updates.push({ ...base(row), status: 'sent', tracking_id: sentBy.get(email).tracking_id, sent_at: at });
          summary.sent += 1;
        } else if (skippedBy.has(email)) {
          updates.push({ ...base(row), status: 'skipped', error: 'Unsubscribed, bounced or complained' });
          summary.skipped += 1;
        } else {
          const error = errorBy.get(email) || 'Not sent';
          if (isRateLimit(error)) {
            // Resend's rate or daily limit: put it back without using up an attempt.
            rateLimited = true;
            updates.push({ ...base(row), status: 'queued', attempts: Math.max(0, (row.attempts || 1) - 1), error });
            summary.retried += 1;
          } else if ((row.attempts || 1) < MAX_ATTEMPTS && !/invalid email/i.test(error)) {
            updates.push({ ...base(row), status: 'queued', error });
            summary.retried += 1;
          } else {
            updates.push({ ...base(row), status: 'failed', error });
            summary.failed += 1;
          }
        }
      }
      await upsertRecipients(updates);
      const firstError = (out.errors || [])[0]?.error;
      if (firstError) await patchCampaign(campaignId, { last_error: String(firstError).slice(0, 500) }).catch(() => {});
      if (rateLimited) {
        summary.stopped = 'rate_limited';
        break;
      }
    }
    if (summary.stopped) break;
    if (rows.length < batchSize) break;
    await new Promise((r) => setTimeout(r, 600)); // stay under Resend's requests-per-second limit
  }

  const { data: finished } = await rpc('email_finish_campaigns');
  summary.finished = Number(finished) || 0;
  return summary;
}

function secretMatches(given, expected) {
  const a = Buffer.from(String(given || ''), 'utf8');
  const b = Buffer.from(String(expected || ''), 'utf8');
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

/** POST /api/welcome-email?a=run_queue, called by pg_cron. No sign-in; needs x-email-queue-secret. */
async function handleQueueRequest(req, res, { apiOrigin } = {}) {
  const expected = String(process.env.EMAIL_QUEUE_SECRET || '').trim();
  if (!expected) return res.status(503).json({ error: 'EMAIL_QUEUE_SECRET is not configured' });
  if (!secretMatches(req.headers['x-email-queue-secret'], expected)) return res.status(401).json({ error: 'Unauthorized' });
  const resendApiKey = String(process.env.RESEND_API_KEY || '').trim();
  if (!resendApiKey) return res.status(500).json({ error: 'RESEND_API_KEY is not configured' });
  try {
    const summary = await runQueue({ apiOrigin, resendApiKey });
    return res.status(200).json({ ok: true, ...summary });
  } catch (err) {
    return res.status(500).json({ error: err?.message || 'Queue run failed' });
  }
}

/* ---------- admin actions ---------- */

function cleanCampaign(input = {}) {
  const name = String(input.name || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!name) throw new ActionError('Give the campaign a name.');
  const key = String(input.template_key || '').trim();
  if (!key) throw new ActionError('Choose an email.');
  if (/^db:/.test(key) && !isUuid(key.slice(3))) throw new ActionError('Unknown template');
  return {
    name,
    template_key: /^db:/.test(key) ? key : parseTemplateKey(key),
    subject: String(input.subject || '').replace(/\s+/g, ' ').trim().slice(0, 200),
    custom_body: /^db:/.test(key) ? '' : String(input.custom_body || '').replace(/\r\n?/g, '\n').trim().slice(0, 20000),
    audience: cleanAudience(input.audience),
  };
}

async function schedule(body, auth, { sendNow = false } = {}) {
  const campaign = await getCampaign(body.id);
  if (campaign.status !== 'draft') throw new ActionError(`This campaign is ${campaign.status}.`);
  const when = sendNow ? new Date() : new Date(body.scheduled_at);
  if (!sendNow) {
    if (Number.isNaN(when.getTime())) throw new ActionError('Pick a date and time.');
    if (when.getTime() < Date.now() - 5 * 60 * 1000) throw new ActionError('That time has already passed.');
    if (when.getTime() > Date.now() + MAX_DAYS_AHEAD * 864e5) throw new ActionError(`Schedule at most ${MAX_DAYS_AHEAD} days ahead.`);
  }
  const audience = cleanAudience(campaign.audience);
  if (audienceIsEmpty(audience)) throw new ActionError('Choose who gets this campaign.');
  const count = await audienceCount(audience);
  if (!count) throw new ActionError('Nobody in this audience is subscribed.');
  const content = await freezeContent(campaign);
  const row = await patchCampaign(campaign.id, {
    status: 'scheduled', scheduled_at: when.toISOString(), content, recipient_count: count, last_error: null, updated_by: actor(auth),
  }, { status: 'eq.draft' });
  if (!row) throw new ActionError('The campaign changed in the meantime. Reload and try again.', 409);
  return row;
}

const ACTIONS = {
  async campaigns_list(body) {
    const status = STATUSES.includes(body.status) ? body.status : '';
    const { data } = await db('GET', 'email_campaigns', {
      query: { select: LIST_FIELDS, ...(status ? { status: `eq.${status}` } : {}), order: 'created_at.desc', limit: clampInt(body.limit, 1, 200, 100) },
    });
    return { campaigns: data || [] };
  },

  async campaigns_get(body) {
    return { campaign: await getCampaign(body.id) };
  },

  async campaigns_save(body, auth) {
    const fields = cleanCampaign(body.campaign || {});
    if (body.id) {
      const current = await getCampaign(body.id);
      if (current.status !== 'draft') throw new ActionError('Only drafts can be edited. Unschedule it first.');
      const row = await patchCampaign(current.id, { ...fields, updated_by: actor(auth) }, { status: 'eq.draft' });
      if (!row) throw new ActionError('The campaign changed in the meantime. Reload and try again.', 409);
      return { campaign: row };
    }
    const { data } = await db('POST', 'email_campaigns', {
      query: { select: FIELDS },
      prefer: 'return=representation',
      body: { ...fields, status: 'draft', created_by: actor(auth), updated_by: actor(auth) },
    });
    return { campaign: data?.[0] };
  },

  async campaigns_duplicate(body, auth) {
    const current = await getCampaign(body.id);
    const fields = cleanCampaign({ ...current, name: `Copy of ${current.name}`.slice(0, 120) });
    const { data } = await db('POST', 'email_campaigns', {
      query: { select: FIELDS },
      prefer: 'return=representation',
      body: { ...fields, status: 'draft', created_by: actor(auth), updated_by: actor(auth) },
    });
    return { campaign: data?.[0] };
  },

  async campaigns_delete(body) {
    const current = await getCampaign(body.id);
    if (current.status !== 'draft') throw new ActionError('Only drafts can be deleted. Sent and cancelled campaigns are kept for their stats.');
    await db('DELETE', 'email_campaigns', { query: { id: `eq.${current.id}`, status: 'eq.draft' }, prefer: 'return=minimal' });
    return { deleted: current.id };
  },

  /** How many subscribed contacts an audience reaches, with a few examples. */
  async audience_preview(body) {
    const audience = cleanAudience(body.audience);
    if (audienceIsEmpty(audience)) return { count: 0, sample: [] };
    const [count, sample] = await Promise.all([
      audienceCount(audience),
      db('POST', 'rpc/email_resolve_audience', { query: { limit: 8 }, body: { p_audience: audience } }).then((r) => r.data || []),
    ]);
    return { count, sample: sample.map((s) => s.email) };
  },

  /** Contacts picked one by one: names and emails for the chips in the audience builder. */
  async audience_contacts(body) {
    const ids = uuidList(body.ids, 500);
    if (!ids.length) return { contacts: [] };
    const { data } = await db('GET', 'email_contacts', { query: { select: 'id,email,name,status', id: inList(ids), limit: 500 } });
    return { contacts: data || [] };
  },

  async campaigns_schedule(body, auth) {
    return { campaign: await schedule(body, auth) };
  },

  async campaigns_send_now(body, auth, ctx) {
    const scheduled = await schedule(body, auth, { sendNow: true });
    const run = await runQueue({ apiOrigin: ctx.apiOrigin, resendApiKey: ctx.resendApiKey });
    return { campaign: await getCampaign(scheduled.id), run };
  },

  async campaigns_unschedule(body, auth) {
    const current = await getCampaign(body.id);
    if (current.status !== 'scheduled') throw new ActionError(current.status === 'sending' ? 'It is already sending. Cancel it instead.' : `This campaign is ${current.status}.`);
    const row = await patchCampaign(current.id, { status: 'draft', scheduled_at: null, content: null, updated_by: actor(auth) }, { status: 'eq.scheduled' });
    if (!row) throw new ActionError('It started sending in the meantime. Cancel it instead.', 409);
    return { campaign: row };
  },

  async campaigns_cancel(body, auth) {
    const current = await getCampaign(body.id);
    if (!['scheduled', 'sending'].includes(current.status)) throw new ActionError(`This campaign is ${current.status}.`);
    await patchCampaign(current.id, { status: 'cancelled', finished_at: now(), updated_by: actor(auth) }, { status: 'in.(scheduled,sending)' });
    await db('PATCH', 'email_campaign_recipients', {
      query: { campaign_id: `eq.${current.id}`, status: 'eq.queued' },
      prefer: 'return=minimal',
      body: { status: 'cancelled' },
    });
    await rpc('email_finish_campaigns');
    return { campaign: await getCampaign(current.id) };
  },

  async campaigns_recipients(body) {
    const campaign = await getCampaign(body.id);
    const status = RECIPIENT_STATUSES.includes(body.status) ? body.status : '';
    const q = searchTerm(body.query);
    const { data, count } = await db('GET', 'email_campaign_recipients', {
      query: {
        select: 'id,email,status,attempts,error,sent_at,tracking_id',
        campaign_id: `eq.${campaign.id}`,
        ...(status ? { status: `eq.${status}` } : {}),
        ...(q ? { email: `ilike.*${q}*` } : {}),
        order: 'id.asc',
        limit: clampInt(body.limit, 1, 200, 50),
        offset: clampInt(body.offset, 0, 1000000, 0),
      },
      prefer: 'count=exact',
    });
    return { recipients: data || [], total: count ?? (data || []).length };
  },

  /** Runs the queue once from the admin panel (the same work the every-minute job does). */
  async campaigns_run_queue(_body, _auth, ctx) {
    return { run: await runQueue({ apiOrigin: ctx.apiOrigin, resendApiKey: ctx.resendApiKey }) };
  },
};

module.exports = { ACTIONS, runQueue, handleQueueRequest, cleanAudience, getCampaign, ActionError };
