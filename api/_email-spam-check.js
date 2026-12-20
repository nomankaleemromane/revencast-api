'use strict';

/*
 * Spam and deliverability checks for admin emails.
 *
 * analyzeEmail()  looks at one rendered email (subject, HTML, text, headers) and lists what
 *                 could send it to spam, with a 0-10 score (10 = nothing found).
 * checkDomain()   looks up the sending domain's DNS (SPF, DKIM, DMARC, bounce MX), asks
 *                 Resend whether the domain is verified and checks the Spamhaus domain list.
 *
 * Findings: { id, area, level: 'pass' | 'info' | 'warn' | 'fail', title, detail }.
 * Only 'warn' and 'fail' lower the score. Rules are deliberately few and explainable:
 * modern filters care far more about domain setup, links and complaints than single words.
 */

const dns = require('dns').promises;
const { renderEmail, renderCustomEmail, FROM_ADDRESS, POSTAL_ADDRESS } = require('./_email-templates.js');
const { buildUnsubscribe } = require('./_email-compliance.js');

const SENDING_DOMAIN = 'revencast.com';
const WEIGHTS = { fail: 2, warn: 0.75, info: 0, pass: 0 };
const SCORE_CAP_PER_ID = 3;

/* Phrases that filters and people both read as hard selling. Single words like "free" are left alone. */
const STRONG_PHRASES = [
  'act now', 'click here', 'buy now', 'order now', '100% free', 'risk-free', 'risk free', 'no obligation',
  'winner', 'you have been selected', 'congratulations', 'make money', 'earn money', 'earn cash', 'double your',
  'cash bonus', 'dear friend', 'once in a lifetime', 'limited time offer', 'urgent', 'this is not spam', "this isn't spam",
  '100% guaranteed', 'guaranteed income', 'lowest price', 'call now', 'apply now', 'special promotion', 'miracle',
  'investment opportunity', 'wire transfer', 'no credit check', 'get paid', 'extra income', 'what are you waiting for',
];
const MILD_PHRASES = ['free', 'discount', 'deal', 'sale', 'limited time', 'exclusive', 'bonus', 'promo', 'offer'];

const SHORTENERS = new Set(['bit.ly', 'tinyurl.com', 't.co', 'goo.gl', 'ow.ly', 'is.gd', 'buff.ly', 'rebrand.ly', 'cutt.ly', 'shorturl.at', 'rb.gy', 'tiny.cc', 'lnkd.in', 's.id']);
const SHARED_HOSTS = ['vercel.app', 'netlify.app', 'herokuapp.com', 'github.io', 'web.app', 'firebaseapp.com', 'pages.dev', 'blogspot.com', 'wixsite.com', 'weebly.com', 'glitch.me', 'repl.co', 'ngrok.io', 'ngrok-free.app'];

const finding = (id, area, level, title, detail = '') => ({ id, area, level, title, detail });

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function phraseHits(text, phrases) {
  const lower = String(text || '').toLowerCase();
  return phrases.filter((p) => new RegExp(`(^|[^a-z0-9])${escapeRegExp(p)}($|[^a-z0-9])`, 'i').test(lower));
}

function decodeEntities(s) {
  return String(s || '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&middot;/g, '·');
}

function htmlToText(html) {
  return decodeEntities(String(html || '')
    .replace(/<(script|style|title)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<div style="display:none[\s\S]*?<\/div>/i, ' ')
    .replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function words(text) {
  return String(text || '').split(/\s+/).filter((w) => /[a-z0-9]/i.test(w));
}

function capsRatio(text) {
  const letters = String(text || '').replace(/https?:\/\/\S+/g, '').match(/[a-z]/gi) || [];
  if (!letters.length) return { ratio: 0, letters: 0 };
  const upper = letters.filter((c) => c >= 'A' && c <= 'Z').length;
  return { ratio: upper / letters.length, letters: letters.length };
}

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

const isOwnHost = (host) => host === SENDING_DOMAIN || host.endsWith(`.${SENDING_DOMAIN}`);
const isSharedHost = (host) => SHARED_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
const isIpHost = (host) => /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith('[');
const looksLikeUrl = (label) => /^(https?:\/\/)?([a-z0-9-]+\.)+[a-z]{2,}(\/\S*)?$/i.test(String(label || '').trim());

function extractLinks(html) {
  const links = [];
  const re = /<a\b[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(String(html || '')))) {
    links.push({ url: decodeEntities(m[1]).trim(), label: htmlToText(m[2]) });
  }
  return links;
}

function extractPreheader(html) {
  const m = String(html || '').match(/<div style="display:none[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
  return m ? decodeEntities(m[1]).trim() : '';
}

function headerValue(headers, name) {
  const key = Object.keys(headers || {}).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? String(headers[key] || '') : '';
}

/* ---------- content ---------- */

function checkSubject(subject, out) {
  const s = String(subject || '').trim();
  if (!s) {
    out.push(finding('subject_empty', 'subject', 'fail', 'Subject line is empty', 'Emails without a subject are often filtered and rarely opened.'));
    return;
  }
  if (s.length > 78) out.push(finding('subject_long', 'subject', 'warn', `Subject is long (${s.length} characters)`, 'Phones show about 40-50 characters. Keep it under 60.'));
  else if (s.length > 60) out.push(finding('subject_long', 'subject', 'info', `Subject is ${s.length} characters`, 'Phones may cut it off after about 45 characters.'));
  else out.push(finding('subject_length', 'subject', 'pass', `Subject length is fine (${s.length} characters)`));

  const caps = capsRatio(s);
  const capsWords = (s.match(/\b[A-Z]{4,}\b/g) || []).length;
  if ((caps.letters >= 8 && caps.ratio > 0.5) || capsWords >= 2) {
    out.push(finding('subject_caps', 'subject', 'warn', 'Subject uses a lot of capital letters', 'Write it like a normal sentence.'));
  }
  const bangs = (s.match(/!/g) || []).length;
  if (bangs >= 2) out.push(finding('subject_exclaim', 'subject', 'warn', `Subject has ${bangs} exclamation marks`, 'Use at most one.'));
  if (/^\s*(re|fwd?)\s*:/i.test(s)) {
    out.push(finding('subject_fake_reply', 'subject', 'fail', 'Subject pretends to be a reply or forward', '"Re:" or "Fwd:" on a first email is deceptive and is treated as spam.'));
  }
  const emoji = (s.match(/\p{Extended_Pictographic}/gu) || []).length;
  if (emoji > 1) out.push(finding('subject_emoji', 'subject', 'info', `Subject has ${emoji} emoji`, 'One at most looks more personal.'));
  if (/[$€£]\s?\d|\d+\s?%\s*off/i.test(s)) out.push(finding('subject_money', 'subject', 'info', 'Subject mentions prices or discounts', 'Price-led subjects usually land in the Promotions tab.'));

  const strong = phraseHits(s, STRONG_PHRASES);
  if (strong.length) out.push(finding('subject_phrases', 'subject', 'fail', 'Subject uses hard-selling phrases', strong.map((p) => `"${p}"`).join(', ')));
  const mild = phraseHits(s, MILD_PHRASES);
  if (mild.length) out.push(finding('subject_mild', 'subject', 'info', 'Subject uses sales words', `${mild.map((p) => `"${p}"`).join(', ')}. Fine in moderation; can push the email into Promotions.`));
}

function checkBody({ html, text, preheader, subject }, out) {
  const htmlText = htmlToText(html);
  const textWords = words(text).length;
  const htmlWords = words(htmlText).length;

  if (!String(text || '').trim()) {
    out.push(finding('text_missing', 'structure', 'fail', 'No plain-text version', 'Send a plain-text part with the HTML. HTML-only mail scores worse.'));
  } else {
    out.push(finding('text_present', 'structure', 'pass', 'Has a plain-text version'));
    if (htmlWords && Math.abs(textWords - htmlWords) / Math.max(textWords, htmlWords) > 0.5) {
      out.push(finding('text_mismatch', 'structure', 'warn', 'Plain text and HTML say different things', `${textWords} words in plain text, ${htmlWords} in HTML.`));
    }
  }

  if (htmlWords < 20) out.push(finding('body_short', 'content', 'warn', `Very little text (${htmlWords} words)`, 'A link with almost no words around it looks like spam. Write a few sentences.'));
  else if (htmlWords > 600) out.push(finding('body_long', 'content', 'info', `Long email (${htmlWords} words)`, 'Shorter emails get more clicks.'));
  else out.push(finding('body_length', 'content', 'pass', `Text length is fine (${htmlWords} words)`));

  const bytes = Buffer.byteLength(String(html || ''), 'utf8');
  if (bytes > 102 * 1024) out.push(finding('html_clipped', 'structure', 'fail', `HTML is ${Math.round(bytes / 1024)} KB`, 'Gmail cuts off emails over 102 KB, hiding the unsubscribe link.'));
  else out.push(finding('html_size', 'structure', 'pass', `Email size is fine (${Math.max(1, Math.round(bytes / 1024))} KB)`));

  if (/<(script|form|iframe|embed|object)\b/i.test(html)) {
    out.push(finding('html_active', 'structure', 'fail', 'Contains scripts, forms or embeds', 'Email clients block these and filters punish them.'));
  }
  const images = String(html || '').match(/<img\b[^>]*>/gi) || [];
  if (images.length) {
    if (htmlWords < images.length * 60) out.push(finding('image_ratio', 'structure', 'warn', `${images.length} image(s) with little text`, 'Image-heavy emails are a common spam pattern. Add more text, or fewer images.'));
    const noAlt = images.filter((img) => !/\balt="[^"]+"/i.test(img)).length;
    if (noAlt) out.push(finding('image_alt', 'structure', 'info', `${noAlt} image(s) without alt text`));
  } else {
    out.push(finding('no_images', 'structure', 'pass', 'No images (plain emails reach the inbox more often)'));
  }
  if (/fonts\.googleapis|<link\b[^>]*stylesheet/i.test(html)) out.push(finding('web_fonts', 'structure', 'info', 'Loads external fonts or stylesheets', 'Many clients block them. Inline styles are safer.'));

  const caps = capsRatio(htmlText);
  if (caps.letters >= 200 && caps.ratio > 0.25) out.push(finding('body_caps', 'content', 'warn', `${Math.round(caps.ratio * 100)}% of letters are capitals`, 'Shouting reads as spam.'));
  const bangs = (htmlText.match(/!/g) || []).length;
  if (bangs > 3) out.push(finding('body_exclaim', 'content', 'warn', `${bangs} exclamation marks`, 'Keep it to one or two.'));

  const strong = phraseHits(htmlText, STRONG_PHRASES);
  if (strong.length) out.push(finding('body_phrases', 'content', strong.length > 2 ? 'fail' : 'warn', 'Uses hard-selling phrases', strong.map((p) => `"${p}"`).join(', ')));
  else out.push(finding('body_phrases', 'content', 'pass', 'No hard-selling phrases'));

  const leftovers = [...new Set(`${subject} ${text} ${htmlText}`.match(/\{[a-z_]+\}/gi) || [])];
  if (leftovers.length) out.push(finding('placeholders', 'content', 'fail', 'Unfilled placeholders', `${leftovers.join(', ')} would be sent as written.`));

  if (!preheader) out.push(finding('preheader_missing', 'content', 'info', 'No preview text', 'Inboxes then show the first line of the email instead.'));
  else if (preheader.trim().toLowerCase() === String(subject || '').trim().toLowerCase()) out.push(finding('preheader_same', 'content', 'info', 'Preview text repeats the subject'));
}

function checkLinks(html, unsubscribeUrl, out) {
  const links = extractLinks(html).filter((l) => l.url && !l.url.startsWith('mailto:'));
  const content = links.filter((l) => !(unsubscribeUrl && l.url === unsubscribeUrl) && !/unsubscribe/i.test(l.label));
  const unique = [...new Set(content.map((l) => l.url.split('?')[0]))];

  if (unique.length > 5) out.push(finding('links_many', 'links', 'warn', `${unique.length} different links`, 'One or two clear links work best.'));
  else out.push(finding('links_count', 'links', 'pass', `${unique.length} link${unique.length === 1 ? '' : 's'}`));

  const bad = { short: new Set(), ip: new Set(), http: new Set(), shared: new Set(), other: new Set(), mismatch: [], clickHere: 0 };
  for (const link of links) {
    const host = hostOf(link.url);
    if (!host) continue;
    if (SHORTENERS.has(host)) bad.short.add(host);
    if (isIpHost(host)) bad.ip.add(host);
    if (link.url.startsWith('http://')) bad.http.add(host);
    if (isSharedHost(host)) bad.shared.add(host);
    else if (!isOwnHost(host)) bad.other.add(host);
    if (looksLikeUrl(link.label)) {
      const shown = hostOf(/^https?:/i.test(link.label) ? link.label : `https://${link.label}`).replace(/^www\./, '');
      if (shown && shown !== host.replace(/^www\./, '')) bad.mismatch.push(`${link.label} → ${host}`);
    }
    if (/^(click )?here$/i.test(link.label.trim())) bad.clickHere += 1;
  }
  if (bad.short.size) out.push(finding('links_shortener', 'links', 'fail', 'Uses link shorteners', `${[...bad.short].join(', ')}. Shorteners are heavily abused; link to the full address.`));
  if (bad.ip.size) out.push(finding('links_ip', 'links', 'fail', 'Links to a bare IP address', [...bad.ip].join(', ')));
  if (bad.mismatch.length) out.push(finding('links_mismatch', 'links', 'fail', 'Link text shows a different address than it opens', bad.mismatch.slice(0, 3).join('; ')));
  if (bad.http.size) out.push(finding('links_http', 'links', 'warn', 'Links without https', [...bad.http].join(', ')));
  if (bad.shared.size) out.push(finding('links_shared', 'links', 'warn', 'Links to shared hosting domains', `${[...bad.shared].join(', ')}. These share reputation with everyone on them; link to revencast.com.`));
  if (bad.other.size) out.push(finding('links_other', 'links', 'info', 'Links to other domains', [...bad.other].join(', ')));
  if (bad.clickHere) out.push(finding('links_click_here', 'links', 'warn', '"Click here" link text', 'Say where the link goes, e.g. "See your report".'));
  if (!bad.short.size && !bad.ip.size && !bad.mismatch.length && !bad.http.size && !bad.shared.size) {
    out.push(finding('links_clean', 'links', 'pass', `Links go to ${SENDING_DOMAIN} over https`));
  }
}

function checkCompliance({ html, text, headers, from, unsubscribeUrl }, out) {
  const htmlLinks = extractLinks(html);
  const hasUnsubHtml = htmlLinks.some((l) => /unsubscribe/i.test(l.label) || (unsubscribeUrl && l.url === unsubscribeUrl));
  const hasUnsubText = /unsubscribe/i.test(String(text || ''));
  if (hasUnsubHtml && hasUnsubText) out.push(finding('unsub_link', 'compliance', 'pass', 'Unsubscribe link in the email'));
  else out.push(finding('unsub_link', 'compliance', 'fail', 'No unsubscribe link', 'Marketing emails must have a visible unsubscribe link (Gmail and Yahoo bulk sender rules, CAN-SPAM, UAE PDPL).'));

  const listUnsub = headerValue(headers, 'List-Unsubscribe');
  const listPost = headerValue(headers, 'List-Unsubscribe-Post');
  if (/^<https:\/\//.test(listUnsub) && /One-Click/i.test(listPost)) {
    out.push(finding('unsub_header', 'compliance', 'pass', 'One-click unsubscribe header set'));
  } else {
    out.push(finding('unsub_header', 'compliance', 'fail', 'No one-click unsubscribe header', 'Gmail and Yahoo require List-Unsubscribe and List-Unsubscribe-Post for bulk mail. Sending sets them when EMAIL_UNSUBSCRIBE_SECRET is configured.'));
  }

  const plainAll = `${htmlToText(html)} ${text}`;
  if (plainAll.includes(POSTAL_ADDRESS) || /SRTIP|P\.?O\.? Box|\b\d{3,}\b.*(street|st\.|road|rd\.)/i.test(plainAll)) {
    out.push(finding('postal_address', 'compliance', 'pass', 'Postal address in the footer'));
  } else {
    out.push(finding('postal_address', 'compliance', 'fail', 'No postal address', 'CAN-SPAM requires a physical address in marketing email.'));
  }

  const fromMatch = String(from || '').match(/^\s*(.*?)\s*<([^>]+)>\s*$/);
  const fromName = fromMatch ? fromMatch[1].replace(/^"|"$/g, '') : '';
  const fromEmail = (fromMatch ? fromMatch[2] : String(from || '')).trim().toLowerCase();
  if (!fromEmail.endsWith(`@${SENDING_DOMAIN}`)) out.push(finding('from_domain', 'compliance', 'fail', 'From address is not on the sending domain', `${fromEmail || 'missing'}: DKIM and DMARC only line up for @${SENDING_DOMAIN}.`));
  else if (/^(no-?reply|do-?not-?reply)@/.test(fromEmail)) out.push(finding('from_noreply', 'compliance', 'warn', 'Sent from a no-reply address', 'Replies are a strong good signal; use an address people can answer.'));
  else out.push(finding('from_ok', 'compliance', 'pass', `Sent from ${fromName ? `${fromName} ` : ''}<${fromEmail}>`));
}

function scoreOf(findings) {
  const perId = {};
  for (const f of findings) perId[f.id] = Math.min(SCORE_CAP_PER_ID, (perId[f.id] || 0) + (WEIGHTS[f.level] || 0));
  const lost = Object.values(perId).reduce((a, b) => a + b, 0);
  const score = Math.max(0, Math.round((10 - lost) * 10) / 10);
  const rating = score >= 8 ? 'good' : score >= 5 ? 'needs_work' : 'high_risk';
  return { score, rating };
}

const LEVEL_ORDER = { fail: 0, warn: 1, info: 2, pass: 3 };
const sortFindings = (list) => list.slice().sort((a, b) => LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level]);

/**
 * @param {object} email { subject, html, text, preheader?, headers?, from?, unsubscribeUrl? }
 * @returns {{ score, rating, counts, findings }}
 */
function analyzeEmail(email = {}) {
  const html = String(email.html || '');
  const text = String(email.text || '');
  const subject = String(email.subject || '');
  const preheader = email.preheader != null ? String(email.preheader) : extractPreheader(html);
  const out = [];
  checkSubject(subject, out);
  checkBody({ html, text, preheader, subject }, out);
  checkLinks(html, email.unsubscribeUrl, out);
  checkCompliance({ html, text, headers: email.headers || {}, from: email.from || FROM_ADDRESS, unsubscribeUrl: email.unsubscribeUrl }, out);
  const findings = sortFindings(out);
  const counts = findings.reduce((acc, f) => ({ ...acc, [f.level]: (acc[f.level] || 0) + 1 }), { fail: 0, warn: 0, info: 0, pass: 0 });
  return { ...scoreOf(findings), counts, findings };
}

/* ---------- domain ---------- */

const flatTxt = (records) => (records || []).map((r) => (Array.isArray(r) ? r.join('') : String(r)));

async function safeLookup(fn, name) {
  try {
    return { ok: true, value: await fn(name) };
  } catch (err) {
    if (['ENOTFOUND', 'ENODATA', 'ENOTIMP'].includes(err?.code)) return { ok: true, value: [] };
    return { ok: false, error: err?.code || err?.message || 'lookup failed' };
  }
}

async function resendDomainStatus(domain, { fetchImpl, resendApiKey }) {
  if (!resendApiKey) return { level: 'info', title: 'Resend domain status not checked', detail: 'RESEND_API_KEY is not set here.' };
  try {
    const resp = await fetchImpl('https://api.resend.com/domains', { headers: { Authorization: `Bearer ${resendApiKey}` } });
    if (resp.status === 401 || resp.status === 403) {
      return { level: 'info', title: 'Resend domain status not available', detail: 'The API key can only send email, so it cannot read domain settings. Check the domain in the Resend dashboard.' };
    }
    if (!resp.ok) return { level: 'info', title: 'Resend domain status not available', detail: `Resend answered ${resp.status}.` };
    const body = await resp.json();
    const item = (body?.data || []).find((d) => String(d.name || '').toLowerCase() === domain);
    if (!item) return { level: 'fail', title: `${domain} is not added in Resend`, detail: 'Add and verify the domain in Resend before sending.' };
    if (item.status === 'verified') return { level: 'pass', title: `${domain} is verified in Resend`, detail: item.region ? `Region: ${item.region}` : '' };
    return { level: 'fail', title: `${domain} is ${item.status || 'not verified'} in Resend`, detail: 'Finish the DNS records Resend lists for the domain.' };
  } catch (err) {
    return { level: 'info', title: 'Resend domain status not available', detail: err?.message || 'Request failed' };
  }
}

async function spamhausDomain(domain, resolve4) {
  const r = await safeLookup(resolve4, `${domain}.dbl.spamhaus.org`);
  if (!r.ok) return { level: 'info', title: 'Spamhaus domain list not checked', detail: `Lookup failed (${r.error}).` };
  const answers = r.value || [];
  if (!answers.length) return { level: 'pass', title: `${domain} is not on the Spamhaus domain blocklist` };
  if (answers.some((a) => a.startsWith('127.255.255.'))) {
    return { level: 'info', title: 'Spamhaus domain list not checked', detail: 'Spamhaus refused the lookup from this server. Check it at check.spamhaus.org.' };
  }
  if (answers.some((a) => /^127\.0\.1\.\d+$/.test(a))) {
    return { level: 'fail', title: `${domain} is on the Spamhaus domain blocklist`, detail: 'Most mail will be blocked. Request removal at check.spamhaus.org.' };
  }
  return { level: 'info', title: 'Spamhaus answered with an unexpected code', detail: answers.join(', ') };
}

/**
 * @param {string} domain sending domain
 * @param {object} deps { resolveTxt, resolveMx, resolve4, fetchImpl, resendApiKey } (all optional, for tests)
 * @returns {{ domain, score, rating, counts, findings, records }}
 */
async function checkDomain(domain = SENDING_DOMAIN, deps = {}) {
  const d = String(domain || SENDING_DOMAIN).trim().toLowerCase();
  const resolveTxt = deps.resolveTxt || dns.resolveTxt.bind(dns);
  const resolveMx = deps.resolveMx || dns.resolveMx.bind(dns);
  const resolve4 = deps.resolve4 || dns.resolve4.bind(dns);
  const fetchImpl = deps.fetchImpl || fetch;
  const out = [];
  const records = {};

  const [rootTxt, sendTxt, sendMx, dkimTxt, dmarcTxt] = await Promise.all([
    safeLookup(resolveTxt, d),
    safeLookup(resolveTxt, `send.${d}`),
    safeLookup(resolveMx, `send.${d}`),
    safeLookup(resolveTxt, `resend._domainkey.${d}`),
    safeLookup(resolveTxt, `_dmarc.${d}`),
  ]);
  const failedLookup = (r, id, title) => {
    if (r.ok) return false;
    out.push(finding(id, 'domain', 'info', `${title}: lookup failed`, String(r.error)));
    return true;
  };

  // DKIM: Resend signs with d=<domain>, so this is what DMARC lines up on.
  if (!failedLookup(dkimTxt, 'dkim', 'DKIM')) {
    const dkim = flatTxt(dkimTxt.value).find((t) => /(^|;)\s*p=/.test(t));
    records.dkim = Boolean(dkim);
    if (dkim) out.push(finding('dkim', 'domain', 'pass', 'DKIM key published (resend._domainkey)'));
    else out.push(finding('dkim', 'domain', 'fail', 'No DKIM key at resend._domainkey', `Add the DKIM TXT record Resend shows for ${d}.`));
  }

  // SPF + bounce MX on the Resend return-path subdomain.
  if (!failedLookup(sendTxt, 'spf_send', 'SPF for send.')) {
    const spf = flatTxt(sendTxt.value).filter((t) => /^v=spf1\b/i.test(t));
    records.spf_send = spf[0] || '';
    if (spf.length > 1) out.push(finding('spf_send', 'domain', 'fail', `send.${d} has ${spf.length} SPF records`, 'Only one SPF record is allowed; merge them.'));
    else if (spf[0] && /include:amazonses\.com/i.test(spf[0])) out.push(finding('spf_send', 'domain', 'pass', `SPF set on send.${d}`));
    else if (spf[0]) out.push(finding('spf_send', 'domain', 'warn', `SPF on send.${d} does not include Resend`, `Expected include:amazonses.com, found "${spf[0]}".`));
    else out.push(finding('spf_send', 'domain', 'fail', `No SPF record on send.${d}`, 'Add the SPF TXT record Resend shows for the domain.'));
  }
  if (!failedLookup(sendMx, 'mx_send', 'Bounce MX')) {
    const mx = (sendMx.value || []).map((m) => m.exchange);
    records.mx_send = mx;
    if (mx.length) out.push(finding('mx_send', 'domain', 'pass', `Bounce handling MX set on send.${d}`));
    else out.push(finding('mx_send', 'domain', 'fail', `No MX record on send.${d}`, 'Bounces cannot come back without it. Add the MX record Resend shows.'));
  }

  // Root SPF: optional for Resend, but there must not be two.
  if (!failedLookup(rootTxt, 'spf_root', 'SPF')) {
    const spf = flatTxt(rootTxt.value).filter((t) => /^v=spf1\b/i.test(t));
    records.spf_root = spf[0] || '';
    if (spf.length > 1) out.push(finding('spf_root', 'domain', 'fail', `${d} has ${spf.length} SPF records`, 'Two SPF records break SPF for every sender on the domain. Merge them into one.'));
    else if (spf[0]) {
      const lookups = (spf[0].match(/\b(include|a|mx|ptr|exists|redirect)[:=]/gi) || []).length;
      if (lookups > 10) out.push(finding('spf_root', 'domain', 'warn', `SPF on ${d} uses about ${lookups} DNS lookups`, 'More than 10 makes SPF fail.'));
      else if (/\+all\b/i.test(spf[0])) out.push(finding('spf_root', 'domain', 'fail', `SPF on ${d} ends in +all`, 'That lets anyone send as your domain. Use ~all.'));
      else out.push(finding('spf_root', 'domain', 'pass', `SPF record on ${d}`));
    } else {
      out.push(finding('spf_root', 'domain', 'info', `No SPF record on ${d} itself`, `Resend's SPF lives on send.${d}, so this is not required. Add one if other services (e.g. Google Workspace) send as @${d}.`));
    }
  }

  // DMARC.
  if (!failedLookup(dmarcTxt, 'dmarc', 'DMARC')) {
    const dmarc = flatTxt(dmarcTxt.value).filter((t) => /^v=DMARC1\b/i.test(t));
    records.dmarc = dmarc[0] || '';
    if (dmarc.length > 1) out.push(finding('dmarc', 'domain', 'fail', `${dmarc.length} DMARC records`, 'Keep exactly one record at _dmarc.'));
    else if (!dmarc[0]) out.push(finding('dmarc', 'domain', 'fail', 'No DMARC record', 'Gmail and Yahoo require DMARC for bulk senders. Start with: v=DMARC1; p=none; rua=mailto:dmarc@' + d));
    else {
      const policy = (dmarc[0].match(/(?:^|;)\s*p=([a-z]+)/i) || [])[1]?.toLowerCase() || '';
      const hasRua = /(?:^|;)\s*rua=/i.test(dmarc[0]);
      if (policy === 'quarantine' || policy === 'reject') out.push(finding('dmarc', 'domain', 'pass', `DMARC policy is ${policy}`));
      else if (policy === 'none') out.push(finding('dmarc', 'domain', 'info', 'DMARC policy is none (monitoring)', 'Meets the bulk sender rules. After a few weeks of clean reports, move to p=quarantine.'));
      else out.push(finding('dmarc', 'domain', 'fail', 'DMARC record has no valid policy', dmarc[0]));
      if (!hasRua) out.push(finding('dmarc_rua', 'domain', 'info', 'DMARC has no report address (rua)', 'Add rua=mailto:… to see who sends as your domain.'));
    }
  }

  const [resend, spamhaus] = await Promise.all([
    resendDomainStatus(d, { fetchImpl, resendApiKey: deps.resendApiKey }),
    spamhausDomain(d, resolve4),
  ]);
  out.push(finding('resend_status', 'domain', resend.level, resend.title, resend.detail || ''));
  out.push(finding('spamhaus', 'domain', spamhaus.level, spamhaus.title, spamhaus.detail || ''));

  const findings = sortFindings(out);
  const counts = findings.reduce((acc, f) => ({ ...acc, [f.level]: (acc[f.level] || 0) + 1 }), { fail: 0, warn: 0, info: 0, pass: 0 });
  return { domain: d, ...scoreOf(findings), counts, findings, records };
}

/* ---------- admin actions ---------- */

const SAMPLE_RECIPIENT = { email: 'sam@example.com', name: 'Sam', idea_name: 'Dog walking app', target_country: 'UAE', onboarding_credits_remaining: 2 };

/**
 * Renders an email the way a real send would (with unsubscribe link and headers) and checks it.
 * body: { template_key, subject_line, custom_body, recipient } for a template,
 *       or { template: { subject, preheader, body, reason, ... } } for unsaved editor fields.
 * ctx.render(body, recipient, renderOpts) can supply the renderer (used for saved editor templates).
 */
function checkTemplateEmail(body = {}, ctx = {}) {
  const recipient = body.recipient && body.recipient.email ? body.recipient : SAMPLE_RECIPIENT;
  const unsub = buildUnsubscribe({ apiOrigin: ctx.apiOrigin || 'https://revencast-api.vercel.app', email: recipient.email, trackingId: 'spam-check' });
  const opts = { recipient, subject: body.subject_line, customBody: body.custom_body, trackingId: 'spam-check', unsubscribeUrl: unsub?.pageUrl };
  let rendered;
  if (ctx.render) rendered = ctx.render(recipient, opts);
  else if (body.template && typeof body.template === 'object') rendered = renderCustomEmail(body.template, opts);
  else rendered = renderEmail(body.template_key, opts);
  const report = analyzeEmail({
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text,
    headers: unsub?.headers || {},
    from: FROM_ADDRESS,
    unsubscribeUrl: unsub?.pageUrl,
  });
  return { ...report, subject: rendered.subject };
}

const ACTIONS = {
  async spam_check(body, _auth, ctx) {
    if (/^db:/.test(String(body.template_key || '')) && !body.template) {
      // Saved editor template (required here, not at the top, to keep the modules independent).
      const { resolveTemplate } = require('./_email-template-store.js');
      const resolved = await resolveTemplate(body.template_key, { allowDraft: true });
      return { report: checkTemplateEmail(body, { ...ctx, render: (recipient, opts) => resolved.render(recipient, opts) }) };
    }
    return { report: checkTemplateEmail(body, ctx) };
  },
  async deliverability_check(_body, _auth, ctx) {
    return { report: await checkDomain(SENDING_DOMAIN, { resendApiKey: ctx.resendApiKey, ...(ctx.dnsDeps || {}) }) };
  },
};

module.exports = { ACTIONS, analyzeEmail, checkDomain, checkTemplateEmail, htmlToText, extractLinks, SENDING_DOMAIN };
