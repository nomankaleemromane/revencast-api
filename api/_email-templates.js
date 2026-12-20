'use strict';

/*
 * Revencast emails.
 *
 * Every email is a plain, personal-looking message: white background, normal text,
 * one clear link, no images, no web fonts, no tracking pixel. Plain emails like these
 * reach the inbox far more often than designed newsletters.
 *
 * Each email is written once as a list of blocks; the same blocks become the HTML part
 * and the plain-text part, so the two always say the same thing.
 *
 * Marketing emails (TEMPLATES, admin "Templates" tab) always carry an unsubscribe link.
 * Transactional emails (welcome, purchase receipt) do not, but share the same look.
 *
 * Inline markup in block text: **bold** and [label](https://...). Values that come from
 * users (names, ideas) go through v() so they can never add markup or links.
 *
 * Templates written in the admin rich-text editor (body starting with <!--rich-->) are
 * HTML instead; _email-rich.js rebuilds them from an allowlist with email-safe inline styles.
 */

const { isRichBody, renderRich } = require('./_email-rich.js');

const SITE_ORIGIN = 'https://www.revencast.com';
const FROM_ADDRESS = 'Revencast Team <hello@revencast.com>';
const REPLY_TO = 'support@revencast.com';
const POSTAL_ADDRESS = 'Revencast, SRTIP, Sharjah, UAE';
const SIGNATURE = 'Revencast Team';

const STYLE = {
  text: '#1f2937',
  muted: '#6b7280',
  link: '#1d4ed8',
  line: '#e5e7eb',
  font: "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif",
};

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** A user-supplied value, safe to drop into block text: no markup, no line breaks. */
function v(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().replace(/[\\*[\]()]/g, '\\$&');
}

function firstNameOf(name) {
  const first = String(name || '').trim().split(/\s+/)[0] || '';
  if (!first || first.includes('@')) return 'there';
  return first === first.toLowerCase() ? first.charAt(0).toUpperCase() + first.slice(1) : first;
}

/* ---------- inline markup ---------- */

function renderInline(src, mode) {
  const kept = [];
  let out = String(src ?? '').replace(/\\([\\*[\]()])/g, (_, ch) => {
    kept.push(ch);
    return `\u0000${kept.length - 1}\u0000`;
  });
  if (mode === 'html') {
    out = escapeHtml(out)
      .replace(/\[([^\]]+)\]\((https:\/\/[^\s)]+)\)/g, (_, label, url) => `<a href="${url}" style="color:${STYLE.link};text-decoration:underline;">${label}</a>`)
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  } else {
    out = out
      .replace(/\[([^\]]+)\]\((https:\/\/[^\s)]+)\)/g, (_, label, url) => (label === url ? url : `${label} (${url})`))
      .replace(/\*\*([^*]+)\*\*/g, '$1');
  }
  return out.replace(/\u0000(\d+)\u0000/g, (_, i) => kept[Number(i)]);
}

/* ---------- blocks ---------- */

const para = (text) => ({ type: 'p', text });
const list = (items) => ({ type: 'list', items });
const action = (label, url) => ({ type: 'link', label, url });

/**
 * Admin-written text: blank line = new paragraph, lines starting with "- " = bullet list,
 * and a paragraph that is only a link, [Label](https://...), becomes the email's main link.
 */
function blocksFromPlainText(raw, fill) {
  return String(raw || '')
    .replace(/\r\n?/g, '\n')
    .split(/\n\s*\n/)
    .map((chunk) => chunk.trim())
    .filter(Boolean)
    .map((chunk) => {
      const lines = chunk.split('\n').map((line) => line.trim());
      const solo = lines.length === 1 && lines[0].match(/^\[([^\]]+)\]\((https:\/\/[^\s)]+)\)$/);
      if (solo) return action(solo[1].replace(/\*\*/g, ''), solo[2]);
      if (lines.every((line) => /^[-*]\s+/.test(line))) return list(lines.map((line) => fill(line.replace(/^[-*]\s+/, ''))));
      return para(fill(lines.join(' ')));
    });
}

function blockHtml(block) {
  const p = `margin:0 0 16px;`;
  if (block.type === 'html') return block.html; // already sanitised by renderRich()
  if (block.type === 'list') {
    return `<ul style="margin:0 0 16px;padding-left:22px;">${block.items.map((item) => `<li style="margin:0 0 6px;">${renderInline(item, 'html')}</li>`).join('')}</ul>`;
  }
  if (block.type === 'link') {
    return `<p style="${p}"><a href="${escapeHtml(block.url)}" style="color:${STYLE.link};font-weight:600;text-decoration:underline;">${escapeHtml(block.label)}</a></p>`;
  }
  return `<p style="${p}">${renderInline(block.text, 'html')}</p>`;
}

function blockText(block) {
  if (block.type === 'html') return block.text;
  if (block.type === 'list') return block.items.map((item) => `- ${renderInline(item, 'text')}`).join('\n');
  if (block.type === 'link') return `${block.label}:\n${block.url}`;
  return renderInline(block.text, 'text');
}

/**
 * Builds { html, text } for one email.
 * footer: { reason, unsubscribeUrl? } — unsubscribeUrl is required for marketing emails.
 */
function renderMessage({ title, preheader, blocks, footer }) {
  const reason = renderInline(footer.reason, 'html');
  const unsubscribe = footer.unsubscribeUrl
    ? `<a href="${escapeHtml(footer.unsubscribeUrl)}" style="color:${STYLE.muted};text-decoration:underline;">Unsubscribe</a> &middot; `
    : '';
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
</head>
<body style="margin:0;padding:0;background:#ffffff;">
<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;">${escapeHtml(preheader)}</div>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:#ffffff;">
<tr><td style="padding:24px 16px;">
<div style="max-width:560px;margin:0 auto;font-family:${STYLE.font};font-size:16px;line-height:1.6;color:${STYLE.text};">
${blocks.map(blockHtml).join('\n')}
<p style="margin:24px 0 0;">${escapeHtml(SIGNATURE)}<br><a href="${SITE_ORIGIN}" style="color:${STYLE.muted};text-decoration:underline;">revencast.com</a></p>
<div style="margin-top:32px;padding-top:16px;border-top:1px solid ${STYLE.line};font-size:13px;line-height:1.5;color:${STYLE.muted};">
${reason}<br>
${unsubscribe}${escapeHtml(POSTAL_ADDRESS)}
</div>
</div>
</td></tr>
</table>
</body>
</html>`;

  const text = [
    ...blocks.map(blockText),
    `${SIGNATURE}\nrevencast.com`,
    [
      '--',
      renderInline(footer.reason, 'text'),
      footer.unsubscribeUrl ? `Unsubscribe: ${footer.unsubscribeUrl}` : '',
      POSTAL_ADDRESS,
    ].filter(Boolean).join('\n'),
  ].join('\n\n');

  return { html, text };
}

/* ---------- marketing templates ---------- */
// Each template: admin metadata + preheader(ctx) + body(ctx) + link + after(ctx) + reason(ctx).
// A custom body from the admin replaces body() and after(); the greeting, link, sign-off and footer stay.
// ctx = { firstName, idea, ideaDescription, country, credits, link(path, params) }

const inCountry = (ctx) => (ctx.country ? ` in ${v(ctx.country)}` : '');
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

const TEMPLATES = {
  platform_update: {
    key: 'platform_update',
    label: "What's new: new website & AI agents",
    description: 'Tells users about the new website, where idea validation lives now, and the new AI agent service.',
    audience: 'all_users',
    defaultSubject: 'A quick update from Revencast',
    campaign: 'platform_update',
    medium: 'announcement',
    link: { label: 'See how the AI agents work', path: '/agents' },
    preheader: () => 'Idea validation has a new home, and there is a new way we can help.',
    body: (ctx) => [
      para('We have rebuilt the Revencast website, and there are two changes worth knowing about.'),
      para(`**Idea validation has its own page.** Everything you used before is still there, at [revencast.com/validate](${ctx.link('/validate')}). Your sign-in, credits and saved reports have not changed.`),
      para('**We now build AI agents for businesses.** They answer leads, run email campaigns, handle support questions and take repetitive work off your plate, using tools you already have, like HubSpot, Gmail, Shopify and Slack.'),
      para('If there is a task in your business you would like to hand off, this page explains how it works. The first call is free:'),
    ],
    after: () => [
      para('Or reply to this email with the task you have in mind, and we will tell you honestly whether an agent is a good fit.'),
    ],
    reason: () => 'You are getting this because you have a Revencast account.',
  },

  onboarding_credits: {
    key: 'onboarding_credits',
    label: 'Free simulations reminder',
    description: 'Reminds users that they still have free idea validations in their account.',
    audience: 'free_credits',
    defaultSubject: 'You have {credits} Revencast {simulation_label} left',
    campaign: 'onboarding_simulations_reminder',
    medium: 'reengagement',
    link: { label: 'Start a simulation', path: '/simulation' },
    preheader: () => 'Use one on the idea you keep coming back to.',
    body: (ctx) => [
      para(`You still have ${plural(ctx.credits, 'simulation')} in your Revencast account, on us.`),
      para('Each one takes an idea and the market you want to sell in, and gives you a written report: who you would be competing with, what people already pay, the main risks and practical next steps.'),
      para('A good way to use one: pick the idea you keep coming back to but have not tested yet. Setting it up takes a few minutes.'),
    ],
    after: () => [
      para('Not sure what to test? Reply with a sentence about what you are working on and we will suggest how to frame it.'),
    ],
    reason: () => 'You are getting this because you have unused simulations in your Revencast account.',
  },

  saved_preview: {
    key: 'saved_preview',
    label: 'Saved preview reminder',
    description: 'A gentle reminder that their free preview is saved and can be continued.',
    audience: 'free_credits',
    defaultSubject: 'Your "{idea}" preview is still saved',
    campaign: 'preview_upgrade',
    medium: 'reengagement',
    link: { label: 'Continue your preview', path: '/pricing', params: { return_context: 'simulation_resume' } },
    preheader: () => 'Pick up where you left off, with nothing to type again.',
    body: (ctx) => [
      para(`A few days ago you started a Revencast preview for **${v(ctx.idea)}**${inCountry(ctx)}. It is still saved in your account.`),
      para('The preview gave you the first signals. The full report goes further:'),
      list([
        'Who you would be competing with, and what they charge',
        'Rough revenue, costs, and when you would break even',
        'The main risks, and a step-by-step launch plan',
      ]),
      para('You can continue with the same idea and market, so there is nothing to fill in again:'),
    ],
    after: () => [
      para('If the idea has changed since, just reply and tell us. We read every reply.'),
    ],
    reason: (ctx) => `You are getting this because you ran a free preview for "${v(ctx.idea)}" on Revencast.`,
  },

  full_report: {
    key: 'full_report',
    label: 'Full report offer',
    description: 'What the full report includes, with the single-report and 5-report prices.',
    audience: 'free_credits',
    defaultSubject: 'What the full report would show for "{idea}"',
    campaign: 'preview_upgrade',
    medium: 'reengagement',
    link: { label: 'Continue to the full report', path: '/pricing', params: { return_context: 'simulation_resume' } },
    preheader: () => 'Competitors, numbers and a launch plan, built on the preview you already ran.',
    body: (ctx) => [
      para(`You ran a preview for **${v(ctx.idea)}**${inCountry(ctx)}. The preview is the first read. The full report answers the questions that usually decide whether an idea is worth pursuing:`),
      list([
        'Who else is doing this, and what they charge',
        'Estimated revenue, costs and when you would break even',
        'What people say about this problem in forums and reviews',
        'The main risks, and a step-by-step plan with milestones',
      ]),
      para('A single full report is $1.99 and uses the idea and market you already entered. If you are testing several ideas, 5 reports are $9.95.'),
    ],
    after: () => [
      para('Questions about what is included? Just reply.'),
    ],
    reason: (ctx) => `You are getting this because you ran a free preview for "${v(ctx.idea)}" on Revencast.`,
  },
};

const DEFAULT_TEMPLATE = 'saved_preview';

function parseTemplateKey(value) {
  const key = String(value || '').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(TEMPLATES, key) ? key : DEFAULT_TEMPLATE;
}

function listTemplates() {
  return Object.values(TEMPLATES).map(({ key, label, description, audience, defaultSubject }) => ({
    key, label, description, audience, default_subject: defaultSubject, needs_live_site: false,
  }));
}

function normaliseRecipient(recipient = {}) {
  const email = String(recipient.email || '').trim().toLowerCase();
  const name = String(recipient.name || recipient.display_name || '').trim();
  const rawCredits = Number(recipient.onboarding_credits_remaining || 0);
  return {
    email,
    name,
    firstName: firstNameOf(name),
    idea: String(recipient.idea_name || '').trim() || 'your idea',
    ideaDescription: String(recipient.product_idea || '').trim(),
    country: String(recipient.target_country || '').trim(),
    credits: Math.max(1, Math.min(2, rawCredits || 2)),
  };
}

function placeholderValues(r) {
  return {
    idea: r.idea,
    name: r.firstName,
    country: r.country || 'your market',
    credits: String(r.credits),
    simulation_label: r.credits === 1 ? 'simulation' : 'simulations',
    simulation_verb: r.credits === 1 ? 'is' : 'are',
  };
}

function fillPlaceholders(value, r, escapeValue = (x) => x) {
  const values = placeholderValues(r);
  return String(value || '').replace(/\{(idea|name|country|credits|simulation_label|simulation_verb)\}/g, (_, k) => escapeValue(values[k]));
}

function fillSubject(subject, template, r) {
  const value = String(subject || '').trim() || template.defaultSubject;
  return fillPlaceholders(value, r).replace(/\s+/g, ' ').trim();
}

/** Builds a website link with UTM tags and, when sending, the tracking id used for purchase attribution. */
function makeLinker(template, { trackingId } = {}) {
  return (path, params = {}) => {
    const url = new URL(path, SITE_ORIGIN);
    Object.entries(params).forEach(([k, val]) => url.searchParams.set(k, val));
    url.searchParams.set('utm_source', 'email');
    url.searchParams.set('utm_medium', template.medium);
    url.searchParams.set('utm_campaign', template.campaign);
    if (trackingId) url.searchParams.set('email_tracking_id', trackingId);
    return url.toString();
  };
}

/**
 * Renders a marketing template.
 * @param {string} key template key
 * @param {object} options { recipient, subject, customBody, trackingId, unsubscribeUrl }
 * @returns {{ key, subject, html, text, destinationUrl }}
 */
function renderEmail(key, options = {}) {
  const template = TEMPLATES[parseTemplateKey(key)];
  const r = normaliseRecipient(options.recipient);
  const link = makeLinker(template, { trackingId: options.trackingId });
  const ctx = { ...r, link };
  const customBody = String(options.customBody || '').trim();
  const destinationUrl = link(template.link.path, template.link.params || {});
  const subject = fillSubject(options.subject, template, r);

  const main = customBody
    ? blocksFromPlainText(customBody, (text) => fillPlaceholders(text, r, v))
    : template.body(ctx);
  const blocks = [
    // A custom body is written in full by the admin, greeting included.
    ...(customBody ? [] : [para(`Hi ${v(r.firstName)},`)]),
    ...main,
    action(template.link.label, destinationUrl),
    ...(customBody ? [] : template.after(ctx)),
  ];

  const { html, text } = renderMessage({
    title: subject,
    preheader: template.preheader(ctx),
    blocks,
    footer: {
      reason: template.reason(ctx),
      unsubscribeUrl: options.unsubscribeUrl || `${SITE_ORIGIN}/unsubscribe`,
    },
  });
  return { key: template.key, subject, html, text, destinationUrl };
}

/* ---------- templates written in the admin editor (email_templates table) ---------- */

const DEFAULT_REASON = 'You are getting this because you have a Revencast account.';
const isSiteUrl = (url) => /^https:\/\/(www\.)?revencast\.com(\/|$|\?|#)/i.test(url);

function slugify(value, fallback = 'campaign') {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || fallback;
}

/**
 * Renders a template written in the admin editor.
 * tpl: { id, name, subject, preheader, body, reason, campaign }. The body is the plain-text format
 * above, written in full (greeting included). Links to revencast.com get UTM tags and, when sending,
 * the tracking id for purchase attribution; the sign-off and the unsubscribe footer are added here.
 * @returns {{ key, subject, html, text }}
 */
function renderCustomEmail(tpl = {}, options = {}) {
  const r = normaliseRecipient(options.recipient);
  const link = makeLinker({ medium: 'campaign', campaign: slugify(tpl.campaign || tpl.name) }, { trackingId: options.trackingId });
  const track = (url) => (isSiteUrl(url) ? link(url) : url);
  const subject = fillPlaceholders(String(options.subject || '').trim() || tpl.subject || '', r).replace(/\s+/g, ' ').trim();

  let blocks;
  if (isRichBody(tpl.body)) {
    // Rich editor HTML: rebuilt from an allowlist; placeholders are filled in text only, then escaped.
    const rich = renderRich(tpl.body, { fill: (text) => fillPlaceholders(text, r), track });
    blocks = rich.html.trim() ? [{ type: 'html', html: rich.html, text: rich.text }] : [];
  } else {
    // Links are tagged before placeholders are filled, so user values can never become links.
    const tagged = String(tpl.body || '').replace(/\]\((https:\/\/[^\s)]+)\)/g, (_, url) => `](${track(url)})`);
    blocks = blocksFromPlainText(tagged, (text) => fillPlaceholders(text, r, v));
  }

  const { html, text } = renderMessage({
    title: subject,
    preheader: fillPlaceholders(tpl.preheader || '', r),
    blocks: blocks.length ? blocks : [para(' ')],
    footer: {
      reason: fillPlaceholders(String(tpl.reason || '').trim() || DEFAULT_REASON, r, v),
      unsubscribeUrl: options.unsubscribeUrl || `${SITE_ORIGIN}/unsubscribe`,
    },
  });
  return { key: tpl.id ? `db:${tpl.id}` : 'draft', subject, html, text };
}

/** A built-in template as editable plain text, for "start from a built-in template". */
function builtinAsPlainText(key) {
  const template = TEMPLATES[parseTemplateKey(key)];
  const plainLink = (path, params = {}) => {
    const url = new URL(path, SITE_ORIGIN);
    Object.entries(params).forEach(([k, val]) => url.searchParams.set(k, val));
    return url.toString();
  };
  // {placeholders} survive v() unchanged, so they come out as placeholders again.
  const ctx = { firstName: '{name}', idea: '{idea}', ideaDescription: '', country: '{country}', credits: 2, link: plainLink };
  const toText = (block) => {
    if (block.type === 'list') return block.items.map((item) => `- ${item}`).join('\n');
    if (block.type === 'link') return `[${block.label}](${block.url})`;
    return block.text;
  };
  const body = [
    para('Hi {name},'),
    ...template.body(ctx),
    action(template.link.label, plainLink(template.link.path, template.link.params || {})),
    ...template.after(ctx),
  ].map(toText).join('\n\n');
  return {
    name: template.label,
    description: template.description,
    subject: template.defaultSubject,
    preheader: template.preheader(ctx),
    body,
    reason: template.reason(ctx),
    campaign: template.campaign,
  };
}

/* ---------- transactional emails ---------- */

function renderWelcomeEmail({ name, email, credits = 2 } = {}) {
  const n = Math.max(1, Number(credits) || 2);
  const start = `${SITE_ORIGIN}/simulation?utm_source=email&utm_medium=welcome&utm_campaign=onboarding_simulations`;
  const subject = 'Welcome to Revencast';
  const { html, text } = renderMessage({
    title: subject,
    preheader: `Your account is ready, with ${plural(n, 'simulation')} to start.`,
    blocks: [
      para(`Hi ${v(firstNameOf(name))},`),
      para(`Thanks for signing up. Your account is ready, and we have added ${plural(n, 'simulation')} to it so you can try Revencast properly before paying for anything.`),
      para('How it works:'),
      list([
        'Describe your idea and pick the market you want to sell in',
        'Revencast researches competitors, pricing and demand',
        'You get a written report with the risks and next steps',
      ]),
      action('Run your first simulation', start),
      para('If you get stuck or something looks off, reply to this email. It comes straight to our team.'),
    ],
    footer: { reason: `You are getting this because a Revencast account was created with ${v(email)}.` },
  });
  return { subject, html, text };
}

function renderPurchaseEmail({ planName, creditsLabel, amountLabel } = {}) {
  const plan = String(planName || 'Revencast simulations');
  const subject = `Payment confirmed: ${plan}`;
  const { html, text } = renderMessage({
    title: subject,
    preheader: 'Your simulations have been added to your account.',
    blocks: [
      para('Hi there,'),
      para('Thanks for your purchase. Your simulations have been added to your account.'),
      list([
        `Plan: ${v(plan)}`,
        `Simulations: ${v(creditsLabel)}`,
        `Amount paid: ${v(amountLabel)}`,
      ]),
      para('Each simulation creates one full market validation report.'),
      action('Go to your dashboard', `${SITE_ORIGIN}/dashboard`),
      para('Questions about this payment? Reply to this email.'),
    ],
    footer: { reason: 'You are getting this because you bought simulations on Revencast with this email address.' },
  });
  return { subject, html, text };
}

module.exports = {
  TEMPLATES,
  SITE_ORIGIN,
  FROM_ADDRESS,
  REPLY_TO,
  POSTAL_ADDRESS,
  parseTemplateKey,
  listTemplates,
  renderEmail,
  renderCustomEmail,
  builtinAsPlainText,
  slugify,
  DEFAULT_REASON,
  renderWelcomeEmail,
  renderPurchaseEmail,
  escapeHtml,
  firstNameOf,
};
