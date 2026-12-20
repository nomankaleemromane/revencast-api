'use strict';

/*
 * Templates written in the admin editor (table email_templates, sql/email_templates.sql),
 * and the Templates tab's actions, which now cover both built-in and editor templates.
 *
 * Template keys: built-in templates use their name (e.g. "saved_preview"); editor templates
 * use "db:<uuid>". Only published editor templates appear in the Templates tab.
 */

const { db, isUuid } = require('./_email-db.js');
const {
  renderEmail,
  renderCustomEmail,
  listTemplates: listBuiltins,
  parseTemplateKey,
  builtinAsPlainText,
  slugify,
  TEMPLATES,
} = require('./_email-templates.js');
const { sendMarketing } = require('./_email-send.js');
const { isRichBody, renderRich } = require('./_email-rich.js');

class ActionError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const FIELDS = 'id,name,description,subject,preheader,body,reason,campaign,status,version,created_by,updated_by,created_at,updated_at,published_at';
const LIST_FIELDS = 'id,name,description,subject,status,version,updated_by,updated_at,published_at';
const STATUSES = ['draft', 'published', 'archived'];
const LIMITS = { name: 80, description: 300, subject: 200, preheader: 200, body: 20000, reason: 300 };
const SAMPLE_RECIPIENT = { email: 'sam@example.com', name: 'Sam', idea_name: 'Dog walking app', target_country: 'UAE', onboarding_credits_remaining: 2 };
const NEW_BODY = 'Hi {name},\n\nWrite your message here, the way you would write to one person.\n\n[See what is new](https://www.revencast.com/)\n\nReply to this email if you have any questions.';

const dbKeyId = (key) => {
  const m = String(key || '').match(/^db:(.+)$/);
  return m && isUuid(m[1]) ? m[1] : '';
};
const isDbKey = (key) => /^db:/.test(String(key || ''));
const actor = (auth) => String(auth?.email || '').trim().toLowerCase() || null;

function cleanText(value, max, { multiline = false } = {}) {
  let s = String(value ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
  if (!multiline) s = s.replace(/\s+/g, ' ');
  return s.trim().slice(0, max);
}

/** Plain-text bodies are cut to the limit; rich (HTML) bodies are refused instead, since cutting HTML breaks it. */
function cleanBody(value) {
  const raw = String(value ?? '');
  if (!isRichBody(raw)) return cleanText(raw, LIMITS.body, { multiline: true });
  const s = raw.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim();
  if (s.length > LIMITS.body) {
    throw new ActionError(`The email is too long to save (${s.length.toLocaleString()} of ${LIMITS.body.toLocaleString()} characters of HTML). Shorten it or simplify the HTML blocks.`);
  }
  return s;
}

/** Validates editor fields; returns a clean object with only known columns. */
function cleanFields(input = {}) {
  const out = {
    name: cleanText(input.name, LIMITS.name),
    description: cleanText(input.description, LIMITS.description),
    subject: cleanText(input.subject, LIMITS.subject),
    preheader: cleanText(input.preheader, LIMITS.preheader),
    body: cleanBody(input.body),
    reason: cleanText(input.reason, LIMITS.reason),
    campaign: slugify(input.campaign || input.name, ''),
  };
  if (!out.name) throw new ActionError('Give the template a name.');
  const badLink = isRichBody(out.body) ? null : out.body.match(/\]\((?!https:\/\/)([^)]*)\)/);
  if (badLink) throw new ActionError(`Links must start with https:// (found "${badLink[1].slice(0, 60)}").`);
  return out;
}

function forPublish(t) {
  if (!t.subject) throw new ActionError('Add a subject line before publishing.');
  const words = isRichBody(t.body) ? renderRich(t.body).text : t.body;
  if (!words || words.replace(/\s+/g, ' ').trim().length < 20) throw new ActionError('Write the email before publishing.');
}

async function getTemplate(id) {
  if (!isUuid(id)) throw new ActionError('Unknown template', 404);
  const { data } = await db('GET', 'email_templates', { query: { select: FIELDS, id: `eq.${id}`, limit: 1 } });
  const row = Array.isArray(data) ? data[0] : null;
  if (!row) throw new ActionError('Template not found', 404);
  return row;
}

async function saveVersion(row, auth) {
  try {
    await db('POST', 'email_template_versions', {
      prefer: 'return=minimal',
      body: {
        template_id: row.id,
        version: row.version,
        content: { name: row.name, description: row.description, subject: row.subject, preheader: row.preheader, body: row.body, reason: row.reason, campaign: row.campaign, status: row.status },
        created_by: actor(auth),
      },
    });
  } catch {
    // History is a convenience; never fail a save because of it.
  }
}

/**
 * Resolves any template key to a renderer: (recipient, { subject, customBody, trackingId, unsubscribeUrl }) => rendered.
 * Editor templates must be published unless allowDraft is set (previews and test sends).
 */
async function resolveTemplate(key, { allowDraft = false } = {}) {
  if (isDbKey(key)) {
    const id = dbKeyId(key);
    const tpl = await getTemplate(id);
    if (tpl.status === 'archived' || (!allowDraft && tpl.status !== 'published')) {
      throw new ActionError(`"${tpl.name}" is ${tpl.status}. Publish it in the template editor first.`);
    }
    return {
      key: `db:${tpl.id}`,
      template: tpl,
      render: (recipient, opts = {}) => renderCustomEmail(tpl, { recipient, subject: opts.subject, trackingId: opts.trackingId, unsubscribeUrl: opts.unsubscribeUrl }),
    };
  }
  const builtin = parseTemplateKey(key);
  return {
    key: builtin,
    template: null,
    render: (recipient, opts = {}) => renderEmail(builtin, { recipient, subject: opts.subject, customBody: opts.customBody, trackingId: opts.trackingId, unsubscribeUrl: opts.unsubscribeUrl }),
  };
}

async function listPublished() {
  try {
    const { data } = await db('GET', 'email_templates', { query: { select: 'id,name,description,subject', status: 'eq.published', order: 'updated_at.desc', limit: 200 } });
    return (data || []).map((t) => ({
      key: `db:${t.id}`,
      label: t.name,
      description: t.description || 'Written in the template editor.',
      audience: 'all_users',
      default_subject: t.subject,
      needs_live_site: false,
      custom: true,
    }));
  } catch {
    // Before sql/email_templates.sql is run, the built-in templates still work.
    return [];
  }
}

const ACTIONS = {
  /* ---- Templates tab (built-in + published editor templates) ---- */

  async list_templates() {
    return { templates: [...listBuiltins(), ...(await listPublished())] };
  },

  async preview_template(body) {
    const resolved = await resolveTemplate(body.template_key, { allowDraft: true });
    const rendered = resolved.render(body.recipient || {}, { subject: body.subject_line, customBody: body.custom_body });
    return { template_key: resolved.key, subject: rendered.subject, html: rendered.html, text: rendered.text };
  },

  async reengage(body, _auth, ctx) {
    const resolved = await resolveTemplate(body.template_key);
    const out = await sendMarketing({
      recipients: body.recipients,
      max: 50,
      apiOrigin: ctx.apiOrigin,
      resendApiKey: ctx.resendApiKey,
      render: (recipient, opts) => resolved.render(recipient, { ...opts, subject: body.subject_line, customBody: body.custom_body }),
    });
    return { template_key: resolved.key, ...out };
  },

  /* ---- Template editor ---- */

  async templates_list(body) {
    const status = STATUSES.includes(body.status) ? body.status : '';
    const { data } = await db('GET', 'email_templates', {
      query: { select: LIST_FIELDS, ...(status ? { status: `eq.${status}` } : { status: 'neq.archived' }), order: 'updated_at.desc', limit: 500 },
    });
    return {
      templates: data || [],
      builtins: Object.values(TEMPLATES).map((t) => ({ key: t.key, label: t.label, description: t.description })),
    };
  },

  async templates_get(body) {
    return { template: await getTemplate(body.id) };
  },

  /** Unsaved fields for a new template: blank, or a copy of a built-in template. */
  async templates_new(body) {
    if (body.from_builtin) return { template: { ...builtinAsPlainText(body.from_builtin), status: 'draft' } };
    return { template: { name: '', description: '', subject: '', preheader: '', body: NEW_BODY, reason: '', campaign: '', status: 'draft' } };
  },

  async templates_save(body, auth) {
    const fields = cleanFields(body.template || {});
    const now = new Date().toISOString();
    let row;
    if (body.id) {
      const current = await getTemplate(body.id);
      if (current.status === 'published') forPublish(fields);
      const { data } = await db('PATCH', 'email_templates', {
        query: { id: `eq.${current.id}`, select: FIELDS },
        prefer: 'return=representation',
        body: { ...fields, version: current.version + 1, updated_by: actor(auth), updated_at: now },
      });
      row = data?.[0];
    } else {
      const { data } = await db('POST', 'email_templates', {
        query: { select: FIELDS },
        prefer: 'return=representation',
        body: { ...fields, status: 'draft', created_by: actor(auth), updated_by: actor(auth) },
      });
      row = data?.[0];
    }
    if (!row) throw new ActionError('The template was not saved', 500);
    await saveVersion(row, auth);
    return { template: row };
  },

  async templates_set_status(body, auth) {
    const status = STATUSES.includes(body.status) ? body.status : '';
    if (!status) throw new ActionError('Unknown status');
    const current = await getTemplate(body.id);
    if (status === 'published') forPublish(current);
    const now = new Date().toISOString();
    const { data } = await db('PATCH', 'email_templates', {
      query: { id: `eq.${current.id}`, select: FIELDS },
      prefer: 'return=representation',
      body: { status, updated_by: actor(auth), updated_at: now, ...(status === 'published' ? { published_at: now } : {}) },
    });
    return { template: data?.[0] || { ...current, status } };
  },

  async templates_duplicate(body, auth) {
    const current = await getTemplate(body.id);
    const copy = cleanFields({ ...current, name: `Copy of ${current.name}`.slice(0, LIMITS.name) });
    const { data } = await db('POST', 'email_templates', {
      query: { select: FIELDS },
      prefer: 'return=representation',
      body: { ...copy, status: 'draft', created_by: actor(auth), updated_by: actor(auth) },
    });
    return { template: data?.[0] };
  },

  /** Renders unsaved editor fields (nothing is stored or sent). */
  async templates_preview(body) {
    const tpl = { ...cleanFields({ ...(body.template || {}), name: body.template?.name || 'Draft' }), id: body.id || '' };
    const rendered = renderCustomEmail(tpl, { recipient: body.recipient?.email ? body.recipient : SAMPLE_RECIPIENT });
    return { subject: rendered.subject, html: rendered.html, text: rendered.text };
  },

  /** Sends the current editor fields (saved or not) to the signed-in admin only. */
  async templates_test_send(body, auth, ctx) {
    const to = actor(auth);
    if (!to) throw new ActionError('Your account has no email address', 400);
    const tpl = { ...cleanFields({ ...(body.template || {}), name: body.template?.name || 'Draft' }), id: body.id || '' };
    const sample = body.recipient?.email ? body.recipient : SAMPLE_RECIPIENT;
    const out = await sendMarketing({
      recipients: [{ ...sample, email: to, firebase_uid: '' }],
      apiOrigin: ctx.apiOrigin,
      resendApiKey: ctx.resendApiKey,
      render: (recipient, opts) => {
        const rendered = renderCustomEmail(tpl, { recipient, trackingId: opts.trackingId, unsubscribeUrl: opts.unsubscribeUrl });
        return { ...rendered, subject: `[Test] ${rendered.subject}` };
      },
    });
    return { to, ...out };
  },
};

module.exports = { ACTIONS, resolveTemplate, getTemplate, cleanFields, ActionError, SAMPLE_RECIPIENT };
