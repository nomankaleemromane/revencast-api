'use strict';

/*
 * Team inbox for the admin dashboard: addresses, incoming mail, reading, sending and saved replies.
 * Incoming mail arrives from the forwarding service at welcome-email?a=inbound_mail&key=<MAIL_INBOUND_SECRET>.
 * Every read and write is limited to the addresses the staff member is assigned, unless they have inbox_all.
 */

const crypto = require('crypto');
const { db, DbError, isUuid, clampInt, searchTerm } = require('./_email-db.js');
const { can, requirePermission, audit, cleanAddresses } = require('./_staff.js');

const MAIL_DOMAIN = 'revencast.com';
const LOCAL_RE = /^([a-z0-9]|[a-z0-9][a-z0-9._-]{0,62}[a-z0-9])$/;
const EMAIL_RE = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;
const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
const LIST_FIELDS = 'id,direction,from_address,to_address,to_local_part,subject,folder,is_read,is_starred,deleted_at,received_at,sent_at,created_at,sender_email,lead_type,lead_id';

const fail = (message, status = 400) => new DbError(message, status);
const getEnv = (name) => String(process.env[name] || '').trim();

function hasInbox(ctx) {
  return can(ctx, 'inbox_all') || can(ctx, 'inbox_own');
}

/** Local parts this person may read and send from; null means every address. */
function scopeOf(ctx) {
  if (can(ctx, 'inbox_all')) return null;
  if (!can(ctx, 'inbox_own')) throw fail('You do not have access to the inbox', 403);
  return (ctx.addresses || []).filter((a) => LOCAL_RE.test(a));
}

function inScope(scope, localPart) {
  return scope === null || scope.includes(String(localPart || '').toLowerCase());
}

function scopeFilter(scope) {
  if (scope === null) return undefined;
  return `in.(${scope.map((a) => `"${a}"`).join(',')})`;
}

function firstAddress(value) {
  const match = String(value || '').match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  return match ? match[0].toLowerCase() : '';
}

function splitEmails(value) {
  const raw = Array.isArray(value) ? value : String(value || '').split(/[,;\s]+/);
  return [...new Set(raw.map((v) => String(v || '').trim().toLowerCase()).filter(Boolean))];
}

function escapeHtml(value) {
  return String(value || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function stripAttachmentData(attachments) {
  return (Array.isArray(attachments) ? attachments : []).map(({ data, ...rest }) => ({ ...rest, has_data: Boolean(data) }));
}

async function getAddressRows(onlyActive = true) {
  const { data } = await db('GET', 'mail_addresses', { query: { select: '*', order: 'local_part.asc', ...(onlyActive ? { is_active: 'eq.true' } : {}) } });
  return data || [];
}

async function loadMessage(id) {
  if (!isUuid(id)) throw fail('Invalid email id');
  const { data } = await db('GET', 'mail_messages', { query: { select: '*', id: `eq.${id}` } });
  const row = data?.[0];
  if (!row) throw fail('Email not found', 404);
  return row;
}

function assertMessageInScope(scope, row) {
  if (!inScope(scope, row.to_local_part)) throw fail('Email not found', 404);
}

/* ---------- Sending ---------- */

async function sendViaResend(payload) {
  const key = getEnv('RESEND_API_KEY');
  if (!key) throw fail('RESEND_API_KEY is not configured', 500);
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw fail(data?.message || data?.error || `Resend error ${response.status}`, 502);
  return data;
}

function senderLine(address) {
  const email = `${address.local_part}@${MAIL_DOMAIN}`;
  const name = String(address.display_name || '').replace(/["<>\r\n]/g, '').trim();
  return name ? `${name} <${email}>` : email;
}

function withSignature(html, text, signature) {
  const sig = String(signature || '').trim();
  if (!sig) return { html, text };
  return {
    html: `${html || `<p>${escapeHtml(text || '').replace(/\n/g, '<br>')}</p>`}<p style="margin-top:20px;color:#555;">${escapeHtml(sig).replace(/\n/g, '<br>')}</p>`,
    text: `${text || ''}\n\n${sig}`.trim(),
  };
}

function htmlToText(html) {
  return String(html || '')
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6])\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/* ---------- Incoming mail (forwardemail.net or ImprovMX) ---------- */

function extractHeader(headers, name) {
  if (!headers) return '';
  if (Array.isArray(headers)) {
    const item = headers.find((h) => String(h?.key || '').toLowerCase() === name.toLowerCase());
    if (!item) return '';
    const line = String(item.line || '');
    const i = line.indexOf(':');
    return i >= 0 ? line.slice(i + 1).trim() : line.trim();
  }
  if (typeof headers === 'string') {
    const match = headers.match(new RegExp(`^${name}:\\s*(.+)$`, 'im'));
    return match ? match[1].trim() : '';
  }
  if (typeof headers === 'object') {
    const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
    return key ? String(headers[key]).trim() : '';
  }
  return '';
}

function addressList(value) {
  if (!value) return '';
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) return value.map(addressList).filter(Boolean).join(', ');
  if (typeof value === 'object') {
    if (Array.isArray(value.value)) return addressList(value.value);
    if (value.address) return value.name ? `${value.name} <${value.address}>` : String(value.address).trim();
    if (value.text) return String(value.text).trim();
  }
  return '';
}

function attachmentData(att) {
  const raw = att?.content ?? att?.data;
  if (!raw) return null;
  if (typeof raw === 'string') return raw;
  if (raw.type === 'Buffer' && Array.isArray(raw.data)) return Buffer.from(raw.data).toString('base64');
  return null;
}

function parseInbound(body) {
  const b = body || {};
  const isForwardEmail = Boolean(b.session || b.recipients || b.headerLines || b.envelope);
  const h = b.headers;
  const hl = b.headerLines;
  const src = isForwardEmail ? b : (b.email || b);
  const pick = (...values) => values.map((v) => String(v || '').trim()).find(Boolean) || '';

  const from = isForwardEmail ? (addressList(b.from) || extractHeader(h, 'from') || extractHeader(hl, 'from')) : pick(src.from, b.from);
  let to = isForwardEmail
    ? (pick(b.session?.recipient) || addressList(b.recipients) || addressList(b.to) || extractHeader(h, 'x-original-to') || extractHeader(hl, 'x-original-to') || extractHeader(h, 'to'))
    : pick(src.envelope_to, src.to, b.to);
  // Prefer the recipient that is on our domain (a mail can be addressed to several people).
  const ours = String(to).match(new RegExp(`[A-Z0-9._%+-]+@${MAIL_DOMAIN.replace('.', '\\.')}`, 'i'));
  if (ours) to = ours[0];

  const rawAttachments = Array.isArray(src.attachments) ? src.attachments : [];
  const attachments = rawAttachments.slice(0, 20).map((att, i) => {
    const data = attachmentData(att);
    return {
      filename: String(att.filename || att.name || `attachment-${i + 1}`).slice(0, 200),
      content_type: String(att.contentType || att.content_type || att.mime_type || 'application/octet-stream').slice(0, 120),
      size: Number(att.size || att.length || 0) || null,
      data: data && data.length <= 1500000 ? data : null,
    };
  });

  return {
    from,
    to,
    subject: pick(b.subject, src.subject, extractHeader(h, 'subject')) || '(No subject)',
    text: pick(src.text, b.text, src.body) || null,
    html: pick(src.html, b.html) || null,
    cc: (isForwardEmail ? addressList(b.cc) : pick(src.cc)) || null,
    replyTo: (isForwardEmail ? (addressList(b.replyTo) || extractHeader(h, 'reply-to') || extractHeader(hl, 'reply-to')) : pick(src['reply-to'], src.replyTo)) || null,
    inReplyTo: pick(b.inReplyTo, src['in-reply-to'], src.inReplyTo, extractHeader(h, 'in-reply-to'), extractHeader(hl, 'in-reply-to')) || null,
    references: (isForwardEmail ? (addressList(b.references) || extractHeader(h, 'references') || extractHeader(hl, 'references')) : pick(src.references)) || null,
    messageId: pick(b.messageId, src.message_id, src.messageId, extractHeader(h, 'message-id'), extractHeader(hl, 'message-id')) || null,
    attachments,
  };
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

async function handleInbound(req, res) {
  const secret = getEnv('MAIL_INBOUND_SECRET');
  if (!secret) return res.status(503).json({ error: 'Inbound mail is not set up yet' });
  const given = req.query?.key || req.headers['x-inbound-secret'];
  if (!safeEqual(given, secret)) return res.status(401).json({ error: 'Unauthorized' });

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
  const mail = parseInbound(body);
  const recipient = firstAddress(mail.to);
  if (!mail.from || !recipient) return res.status(400).json({ error: 'Missing from or to' });
  const [localPart, domain] = recipient.split('@');

  // Skip duplicates the forwarding service retries.
  if (mail.messageId) {
    const dup = await db('GET', 'mail_messages', { query: { select: 'id', message_id: `eq.${mail.messageId}`, direction: 'eq.inbound', limit: 1 } }).catch(() => ({ data: [] }));
    if (dup.data?.length) return res.status(200).json({ ok: true, duplicate: true });
  }

  const row = {
    direction: 'inbound',
    message_id: mail.messageId,
    from_address: mail.from.slice(0, 500),
    to_address: String(mail.to).slice(0, 2000),
    to_local_part: domain === MAIL_DOMAIN ? localPart : `${localPart}@${domain}`,
    cc: mail.cc,
    subject: String(mail.subject).slice(0, 998),
    text_body: mail.text,
    html_body: mail.html,
    reply_to: mail.replyTo,
    in_reply_to: mail.inReplyTo,
    email_references: mail.references,
    attachments: mail.attachments.length ? mail.attachments : null,
    folder: 'inbox',
    received_at: new Date().toISOString(),
  };
  const saved = await db('POST', 'mail_messages', { body: row, prefer: 'return=representation' });

  // Optional copy to a personal inbox.
  try {
    const { data } = await db('GET', 'mail_addresses', { query: { select: '*', local_part: `eq.${localPart}`, is_active: 'eq.true' } });
    const address = data?.[0];
    if (domain === MAIL_DOMAIN && address?.forward_to && EMAIL_RE.test(address.forward_to)) {
      await sendViaResend({
        from: `Revencast inbox <inbox@${MAIL_DOMAIN}>`,
        to: [address.forward_to],
        reply_to: firstAddress(mail.replyTo || mail.from) || undefined,
        subject: `[${localPart}@${MAIL_DOMAIN}] ${row.subject}`,
        html: `<p style="color:#666;font-size:13px;">From ${escapeHtml(mail.from)} to ${escapeHtml(recipient)}</p>${mail.html || `<pre>${escapeHtml(mail.text || '')}</pre>`}`,
      });
    }
  } catch { /* the email is saved; a failed copy doesn't lose it */ }

  return res.status(200).json({ ok: true, id: saved.data?.[0]?.id || null });
}

/* ---------- Actions ---------- */

const UPDATE_CHANGES = {
  read: { is_read: true },
  unread: { is_read: false },
  star: { is_starred: true },
  unstar: { is_starred: false },
  archive: { folder: 'archive' },
  unarchive: { folder: 'inbox' },
  trash: () => ({ deleted_at: new Date().toISOString() }),
  restore: { deleted_at: null },
};

const ACTIONS = {
  mail_addresses_list: {
    check: (ctx) => { if (!hasInbox(ctx) && !can(ctx, 'mail_addresses')) throw fail('You do not have access to the inbox', 403); },
    run: async (body, ctx) => {
      const all = can(ctx, 'mail_addresses') || can(ctx, 'inbox_all');
      const rows = await getAddressRows(!all);
      const mine = can(ctx, 'inbox_all') ? rows.map((r) => r.local_part) : (ctx.addresses || []);
      return {
        domain: MAIL_DOMAIN,
        addresses: all ? rows : rows.filter((r) => mine.includes(r.local_part)),
        mine,
      };
    },
  },

  mail_address_save: {
    permission: 'mail_addresses',
    run: async (body, ctx) => {
      const id = String(body.id || '').trim();
      const localPart = String(body.local_part || '').trim().toLowerCase().split('@')[0];
      if (!id && !LOCAL_RE.test(localPart)) throw fail('Use letters, numbers, dots, dashes or underscores, like sara or sales.team');
      const forwardTo = String(body.forward_to || '').trim().toLowerCase();
      if (forwardTo && !EMAIL_RE.test(forwardTo)) throw fail('The forward address is not a valid email');
      const row = {
        display_name: String(body.display_name || '').trim().slice(0, 120) || null,
        signature: String(body.signature || '').trim().slice(0, 2000) || null,
        forward_to: forwardTo || null,
        is_active: body.is_active === undefined ? true : Boolean(body.is_active),
        updated_at: new Date().toISOString(),
      };
      let saved;
      if (id) {
        if (!isUuid(id)) throw fail('Invalid address id');
        saved = await db('PATCH', 'mail_addresses', { query: { id: `eq.${id}` }, body: row, prefer: 'return=representation' });
        if (!saved.data?.length) throw fail('Address not found', 404);
      } else {
        const exists = await db('GET', 'mail_addresses', { query: { select: 'id', local_part: `eq.${localPart}` } });
        if (exists.data?.length) throw fail(`${localPart}@${MAIL_DOMAIN} already exists`);
        saved = await db('POST', 'mail_addresses', { body: { ...row, local_part: localPart, created_by: ctx.email }, prefer: 'return=representation' });
      }
      const address = saved.data[0];

      // Optionally give it to people straight away.
      const assignTo = Array.isArray(body.assign_to) ? body.assign_to.map((e) => String(e || '').toLowerCase()).filter(Boolean).slice(0, 50) : [];
      for (const email of assignTo) {
        const found = await db('GET', 'staff_members', { query: { select: 'id,addresses', email: `eq.${email}` } });
        const member = found.data?.[0];
        if (!member) continue;
        const next = cleanAddresses([...(member.addresses || []), address.local_part]);
        await db('PATCH', 'staff_members', { query: { id: `eq.${member.id}` }, body: { addresses: next, updated_at: new Date().toISOString() } });
      }
      await audit(ctx, id ? 'address_updated' : 'address_created', `${address.local_part}@${MAIL_DOMAIN}`, { forward_to: row.forward_to, is_active: row.is_active, assigned: assignTo });
      return { address };
    },
  },

  mail_address_delete: {
    permission: 'mail_addresses',
    run: async (body, ctx) => {
      const id = String(body.id || '').trim();
      if (!isUuid(id)) throw fail('Invalid address id');
      const found = await db('GET', 'mail_addresses', { query: { select: '*', id: `eq.${id}` } });
      const address = found.data?.[0];
      if (!address) throw fail('Address not found', 404);
      // Mail already received stays in the inbox; the address just stops being offered.
      await db('DELETE', 'mail_addresses', { query: { id: `eq.${id}` } });
      await audit(ctx, 'address_deleted', `${address.local_part}@${MAIL_DOMAIN}`);
      return { removed: true };
    },
  },

  mail_list: {
    check: (ctx) => scopeOf(ctx),
    run: async (body, ctx) => {
      const scope = scopeOf(ctx);
      if (scope && !scope.length) return { emails: [], total: 0, unread: 0, counts: {}, no_addresses: true };
      const folder = String(body.folder || 'inbox');
      const limit = clampInt(body.limit, 1, 100, 50);
      const offset = clampInt(body.offset, 0, 100000, 0);
      const address = String(body.address || '').trim().toLowerCase();
      const term = searchTerm(body.search);

      const box = address ? (inScope(scope, address) ? `eq.${address}` : 'eq.__none__') : scopeFilter(scope);
      const query = { select: LIST_FIELDS, to_local_part: box, order: 'created_at.desc', limit, offset };
      if (folder === 'inbox') Object.assign(query, { direction: 'eq.inbound', folder: 'eq.inbox', deleted_at: 'is.null' });
      else if (folder === 'sent') Object.assign(query, { direction: 'eq.outbound', deleted_at: 'is.null' });
      else if (folder === 'starred') Object.assign(query, { is_starred: 'eq.true', deleted_at: 'is.null' });
      else if (folder === 'archive') Object.assign(query, { folder: 'eq.archive', deleted_at: 'is.null' });
      else if (folder === 'trash') Object.assign(query, { deleted_at: 'not.is.null' });
      else throw fail('Unknown folder');
      if (body.unread) query.is_read = 'eq.false';
      if (term) query.or = `(subject.ilike.*${term}*,from_address.ilike.*${term}*,to_address.ilike.*${term}*,text_body.ilike.*${term}*)`;

      const [list, unread] = await Promise.all([
        db('GET', 'mail_messages', { query, prefer: 'count=exact' }),
        db('GET', 'mail_messages', {
          query: { select: 'id', to_local_part: box, direction: 'eq.inbound', folder: 'eq.inbox', deleted_at: 'is.null', is_read: 'eq.false', limit: 1 },
          prefer: 'count=exact',
        }),
      ]);
      return { emails: list.data || [], total: list.count ?? (list.data || []).length, unread: unread.count || 0, limit, offset };
    },
  },

  mail_get: {
    check: (ctx) => scopeOf(ctx),
    run: async (body, ctx) => {
      const scope = scopeOf(ctx);
      const row = await loadMessage(String(body.id || ''));
      assertMessageInScope(scope, row);
      if (!row.is_read) {
        await db('PATCH', 'mail_messages', { query: { id: `eq.${row.id}` }, body: { is_read: true } });
        row.is_read = true;
      }
      return { email: { ...row, attachments: stripAttachmentData(row.attachments) } };
    },
  },

  mail_attachment: {
    check: (ctx) => scopeOf(ctx),
    run: async (body, ctx) => {
      const scope = scopeOf(ctx);
      const row = await loadMessage(String(body.id || ''));
      assertMessageInScope(scope, row);
      const index = clampInt(body.index, 0, 50, 0);
      const att = (Array.isArray(row.attachments) ? row.attachments : [])[index];
      if (!att?.data) throw fail('This attachment was too large to keep', 404);
      return { filename: att.filename, content_type: att.content_type, data: att.data };
    },
  },

  mail_update: {
    check: (ctx) => scopeOf(ctx),
    run: async (body, ctx) => {
      const scope = scopeOf(ctx);
      const ids = [...new Set((Array.isArray(body.ids) ? body.ids : [body.id]).map(String).filter(isUuid))].slice(0, 200);
      const change = UPDATE_CHANGES[String(body.change || '')];
      if (!ids.length) throw fail('Pick at least one email');
      if (!change) throw fail('Unknown change');
      const query = { id: `in.(${ids.join(',')})` };
      const box = scopeFilter(scope);
      if (box) query.to_local_part = box;
      const patch = typeof change === 'function' ? change() : change;
      const { data } = await db('PATCH', 'mail_messages', { query, body: patch, prefer: 'return=representation' });
      return { updated: (data || []).length };
    },
  },

  mail_send: {
    check: (ctx) => scopeOf(ctx),
    run: async (body, ctx) => {
      const scope = scopeOf(ctx);
      const fromLocal = String(body.from || '').trim().toLowerCase().split('@')[0];
      if (!fromLocal) throw fail('Pick an address to send from');
      if (!inScope(scope, fromLocal)) throw fail('You can only send from your own addresses', 403);
      const { data: addrRows } = await db('GET', 'mail_addresses', { query: { select: '*', local_part: `eq.${fromLocal}`, is_active: 'eq.true' } });
      const address = addrRows?.[0];
      if (!address) throw fail(`${fromLocal}@${MAIL_DOMAIN} is not an active address`);

      const to = splitEmails(body.to);
      const cc = splitEmails(body.cc);
      const bcc = splitEmails(body.bcc);
      const bad = [...to, ...cc, ...bcc].find((e) => !EMAIL_RE.test(e));
      if (bad) throw fail(`Not a valid email: ${bad}`);
      if (!to.length) throw fail('Add at least one recipient');
      if (to.length + cc.length + bcc.length > 50) throw fail('Up to 50 recipients per email');
      const subject = String(body.subject || '').trim().slice(0, 998);
      if (!subject) throw fail('Add a subject');
      const rawHtml = String(body.html || '').trim();
      const rawText = String(body.text || '').trim() || htmlToText(rawHtml);
      if (!rawHtml && !rawText) throw fail('Write a message');
      const { html, text } = withSignature(rawHtml, rawText, address.signature);

      const attachments = (Array.isArray(body.attachments) ? body.attachments : []).slice(0, 10).map((a) => ({
        filename: String(a?.filename || '').slice(0, 200),
        content: String(a?.content || ''),
        content_type: String(a?.content_type || '').slice(0, 120) || undefined,
      })).filter((a) => a.filename && a.content);
      const totalBytes = attachments.reduce((sum, a) => sum + Math.floor(a.content.length * 0.75), 0);
      if (totalBytes > MAX_ATTACHMENT_BYTES) throw fail('Attachments are too large. Keep them under 5 MB in total.');

      // Threading when replying.
      let replyTo = null;
      const headers = {};
      if (body.reply_to_id) {
        replyTo = await loadMessage(String(body.reply_to_id));
        assertMessageInScope(scope, replyTo);
        if (replyTo.message_id) {
          headers['In-Reply-To'] = replyTo.message_id;
          headers.References = [replyTo.email_references, replyTo.message_id].filter(Boolean).join(' ').slice(0, 4000);
        }
      }

      const sent = await sendViaResend({
        from: senderLine(address),
        to,
        ...(cc.length ? { cc } : {}),
        ...(bcc.length ? { bcc } : {}),
        subject,
        html: html || undefined,
        text: text || undefined,
        ...(Object.keys(headers).length ? { headers } : {}),
        ...(attachments.length ? { attachments: attachments.map((a) => ({ filename: a.filename, content: a.content, ...(a.content_type ? { content_type: a.content_type } : {}) })) } : {}),
      });

      const leadType = ['agent_request', 'contact'].includes(body.lead_type) ? body.lead_type : null;
      const leadId = leadType && isUuid(body.lead_id) ? body.lead_id : null;
      const saved = await db('POST', 'mail_messages', {
        body: {
          direction: 'outbound',
          from_address: senderLine(address),
          to_address: to.join(', '),
          to_local_part: fromLocal,
          cc: cc.join(', ') || null,
          bcc: bcc.join(', ') || null,
          subject,
          text_body: text || null,
          html_body: html || null,
          in_reply_to: headers['In-Reply-To'] || null,
          email_references: headers.References || null,
          attachments: attachments.length ? attachments.map((a) => ({ filename: a.filename, content_type: a.content_type || null })) : null,
          folder: 'sent',
          is_read: true,
          sender_email: ctx.email,
          resend_id: sent?.id || null,
          lead_type: leadType,
          lead_id: leadId,
          sent_at: new Date().toISOString(),
        },
        prefer: 'return=representation',
      }).catch(() => ({ data: [] }));
      if (replyTo && !replyTo.is_read) await db('PATCH', 'mail_messages', { query: { id: `eq.${replyTo.id}` }, body: { is_read: true } }).catch(() => {});
      return { sent: true, id: saved.data?.[0]?.id || null };
    },
  },

  mail_replies_list: {
    check: (ctx) => { if (!hasInbox(ctx)) throw fail('You do not have access to the inbox', 403); },
    run: async () => {
      const { data } = await db('GET', 'mail_saved_replies', { query: { select: '*', order: 'title.asc' } });
      return { replies: data || [] };
    },
  },

  mail_reply_save: {
    check: (ctx) => { if (!hasInbox(ctx)) throw fail('You do not have access to the inbox', 403); },
    run: async (body, ctx) => {
      const title = String(body.title || '').trim().slice(0, 120);
      const text = String(body.body || '').trim().slice(0, 10000);
      if (!title || !text) throw fail('Give the reply a title and some text');
      const id = String(body.id || '').trim();
      if (id) {
        if (!isUuid(id)) throw fail('Invalid reply id');
        const found = await db('GET', 'mail_saved_replies', { query: { select: '*', id: `eq.${id}` } });
        const reply = found.data?.[0];
        if (!reply) throw fail('Saved reply not found', 404);
        if (reply.created_by !== ctx.email && !can(ctx, 'mail_addresses')) throw fail('Only the person who wrote it, or an admin, can change it', 403);
        const saved = await db('PATCH', 'mail_saved_replies', { query: { id: `eq.${id}` }, body: { title, body: text, updated_at: new Date().toISOString() }, prefer: 'return=representation' });
        return { reply: saved.data?.[0] };
      }
      const saved = await db('POST', 'mail_saved_replies', { body: { title, body: text, created_by: ctx.email }, prefer: 'return=representation' });
      return { reply: saved.data?.[0] };
    },
  },

  mail_reply_delete: {
    check: (ctx) => { if (!hasInbox(ctx)) throw fail('You do not have access to the inbox', 403); },
    run: async (body, ctx) => {
      const id = String(body.id || '').trim();
      if (!isUuid(id)) throw fail('Invalid reply id');
      const found = await db('GET', 'mail_saved_replies', { query: { select: '*', id: `eq.${id}` } });
      const reply = found.data?.[0];
      if (!reply) throw fail('Saved reply not found', 404);
      if (reply.created_by !== ctx.email && !can(ctx, 'mail_addresses')) throw fail('Only the person who wrote it, or an admin, can delete it', 403);
      await db('DELETE', 'mail_saved_replies', { query: { id: `eq.${id}` } });
      return { removed: true };
    },
  },

  mail_lead_thread: {
    check: (ctx) => { if (!can(ctx, 'leads')) throw fail('You do not have access to leads', 403); },
    run: async (body, ctx) => {
      const leadId = String(body.lead_id || '');
      const email = String(body.email || '').trim().toLowerCase();
      if (!isUuid(leadId)) throw fail('Invalid lead id');
      const sent = await db('GET', 'mail_messages', { query: { select: LIST_FIELDS, lead_id: `eq.${leadId}`, order: 'created_at.desc', limit: 50 } });
      let received = { data: [] };
      // Replies from the lead: only from inboxes this person can read.
      const scope = hasInbox(ctx) ? scopeOf(ctx) : [];
      if (EMAIL_RE.test(email) && (scope === null || scope.length)) {
        received = await db('GET', 'mail_messages', { query: { select: LIST_FIELDS, direction: 'eq.inbound', to_local_part: scopeFilter(scope), from_address: `ilike.*${searchTerm(email).replace(/\s/g, '')}*`, order: 'created_at.desc', limit: 50 } });
      }
      const all = [...(sent.data || []), ...(received.data || [])].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
      return { emails: all };
    },
  },
};

async function handleMailAction(action, body, ctx) {
  const def = ACTIONS[action];
  if (def.permission) requirePermission(ctx, def.permission);
  else requirePermission(ctx, null);
  if (def.check) def.check(ctx);
  return def.run(body || {}, ctx);
}

module.exports = { ACTIONS, MAIL_ACTIONS: new Set(Object.keys(ACTIONS)), handleMailAction, handleInbound, parseInbound, MAIL_DOMAIN };
