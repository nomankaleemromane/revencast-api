'use strict';

/*
 * Email contacts and tags (admin "Contacts" tab). Tables: sql/email_contacts_tags.sql.
 * Every action returns a plain object; errors are thrown as DbError / ActionError.
 */

const { db, rpc, inList, isUuid, uuidList, clampInt, searchTerm } = require('./_email-db.js');
const { normaliseEmail } = require('./_email-compliance.js');

class ActionError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const STATUSES = ['subscribed', 'unsubscribed', 'bounced', 'complained'];
const TAG_COLORS = ['blue', 'teal', 'violet', 'coral', 'slate'];
const CONTACT_FIELDS = 'id,email,name,status,status_source,source,attributes,firebase_uid,created_at,updated_at,last_sent_at,unsubscribed_at,bounced_at,complained_at';

function cleanName(value) {
  return String(value || '').replace(/[\u0000-\u001f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 120);
}

function shapeContact(row) {
  const tagIds = (Array.isArray(row?.tags) ? row.tags : []).map((t) => t.tag_id).filter(Boolean);
  const { tags, f, ...rest } = row || {};
  void tags; void f;
  return { ...rest, tag_ids: tagIds };
}

async function listContacts(body) {
  const limit = clampInt(body.limit, 1, 200, 50);
  const offset = clampInt(body.offset, 0, 1000000, 0);
  const status = STATUSES.includes(body.status) ? body.status : '';
  const tagId = isUuid(body.tag_id) ? body.tag_id : '';
  const q = searchTerm(body.query);
  const query = {
    select: `${CONTACT_FIELDS},tags:email_contact_tags(tag_id)${tagId ? ',f:email_contact_tags!inner(tag_id)' : ''}`,
    order: 'created_at.desc',
    limit,
    offset,
  };
  if (status) query.status = `eq.${status}`;
  if (tagId) query['f.tag_id'] = `eq.${tagId}`;
  if (q) query.or = `(email.ilike.*${q}*,name.ilike.*${q}*)`;
  const { data, count } = await db('GET', 'email_contacts', { query, prefer: 'count=exact' });

  // Totals per status for the filter chips.
  const counts = {};
  await Promise.all(['', ...STATUSES].map(async (s) => {
    const r = await db('GET', 'email_contacts', { query: { select: 'id', limit: 1, ...(s ? { status: `eq.${s}` } : {}) }, prefer: 'count=exact' });
    counts[s || 'all'] = r.count || 0;
  }));

  return { contacts: (data || []).map(shapeContact), total: count || 0, limit, offset, counts };
}

/** Adds contacts by email; existing contacts keep their name and status. Optionally tags them all. */
async function addContacts(body, auth) {
  if (body.consent !== true) throw new ActionError('Confirm that these people agreed to get email from Revencast.');
  const rows = Array.isArray(body.contacts) ? body.contacts : [];
  if (!rows.length) throw new ActionError('Add at least one email address.');
  if (rows.length > 2000) throw new ActionError('Add at most 2,000 contacts at a time.');
  const tagIds = uuidList(body.tag_ids, 20);

  const invalid = [];
  const byEmail = new Map();
  for (const row of rows) {
    const email = normaliseEmail(row?.email);
    if (!email) { invalid.push(String(row?.email || '').slice(0, 120)); continue; }
    if (!byEmail.has(email)) byEmail.set(email, cleanName(row?.name) || null);
  }
  const emails = [...byEmail.keys()];
  const source = body.source === 'import' ? 'import' : 'manual';
  const note = `added_by:${String(auth?.email || 'admin').slice(0, 120)}`;

  let created = 0;
  const ids = [];
  for (let i = 0; i < emails.length; i += 200) {
    const chunk = emails.slice(i, i + 200);
    const inserted = await db('POST', 'email_contacts', {
      query: { on_conflict: 'email', select: 'id' },
      prefer: 'resolution=ignore-duplicates,return=representation',
      body: chunk.map((email) => ({ email, name: byEmail.get(email), source, status_source: note })),
    });
    created += Array.isArray(inserted.data) ? inserted.data.length : 0;
    for (let j = 0; j < chunk.length; j += 100) {
      const found = await db('GET', 'email_contacts', { query: { select: 'id', email: inList(chunk.slice(j, j + 100)) } });
      (found.data || []).forEach((r) => ids.push(r.id));
    }
  }

  if (tagIds.length && ids.length) await tagContacts({ ids, tag_id: tagIds, mode: 'add' }, { allowMany: true });
  return { created, existing: emails.length - created, invalid, contact_ids: ids };
}

async function updateContact(body) {
  if (!isUuid(body.id)) throw new ActionError('Missing contact');
  const updates = { updated_at: new Date().toISOString() };
  if (body.name !== undefined) updates.name = cleanName(body.name) || null;
  const { data } = await db('PATCH', 'email_contacts', { query: { id: `eq.${body.id}`, select: CONTACT_FIELDS }, prefer: 'return=representation', body: updates });
  return { contact: (data || [])[0] || null };
}

/** Admins can unsubscribe people. Only the person can subscribe again (from the email link). */
async function unsubscribeContacts(body) {
  const ids = uuidList(body.ids);
  if (!ids.length) throw new ActionError('Select at least one contact');
  const now = new Date().toISOString();
  const { data } = await db('PATCH', 'email_contacts', {
    query: { id: inList(ids), status: 'eq.subscribed', select: 'id' },
    prefer: 'return=representation',
    body: { status: 'unsubscribed', status_source: 'admin', unsubscribed_at: now, updated_at: now },
  });
  return { updated: (data || []).length };
}

async function deleteContacts(body) {
  const ids = uuidList(body.ids);
  if (!ids.length) throw new ActionError('Select at least one contact');
  // Keep unsubscribed, bounced and complained addresses so they are never mailed again.
  const { data } = await db('DELETE', 'email_contacts', { query: { id: inList(ids), status: 'eq.subscribed', select: 'id' }, prefer: 'return=representation' });
  const deleted = (data || []).length;
  return { deleted, kept: ids.length - deleted };
}

async function tagContacts(body, { allowMany = false } = {}) {
  const ids = uuidList(body.ids, allowMany ? 5000 : 1000);
  const tagIds = uuidList(Array.isArray(body.tag_id) ? body.tag_id : [body.tag_id], 20);
  if (!ids.length || !tagIds.length) throw new ActionError('Select contacts and a tag');
  const { data: tags } = await db('GET', 'email_tags', { query: { select: 'id,kind', id: inList(tagIds) } });
  if ((tags || []).some((t) => t.kind === 'auto')) throw new ActionError('Automatic tags are set from account data and cannot be changed by hand.');
  if ((tags || []).length !== tagIds.length) throw new ActionError('Tag not found');

  if (body.mode === 'remove') {
    let removed = 0;
    for (let i = 0; i < ids.length; i += 100) {
      const { data } = await db('DELETE', 'email_contact_tags', {
        query: { contact_id: inList(ids.slice(i, i + 100)), tag_id: inList(tagIds), select: 'contact_id' },
        prefer: 'return=representation',
      });
      removed += (data || []).length;
    }
    return { removed };
  }
  let added = 0;
  for (let i = 0; i < ids.length; i += 500) {
    const links = ids.slice(i, i + 500).flatMap((contactId) => tagIds.map((tagId) => ({ contact_id: contactId, tag_id: tagId })));
    const { data } = await db('POST', 'email_contact_tags', {
      query: { on_conflict: 'contact_id,tag_id', select: 'contact_id' },
      prefer: 'resolution=ignore-duplicates,return=representation',
      body: links,
    });
    added += (data || []).length;
  }
  return { added };
}

async function listTags() {
  const { data } = await db('GET', 'email_tags', { query: { select: 'id,name,color,description,kind,created_at,email_contact_tags(count)', order: 'kind.asc,name.asc' } });
  return {
    tags: (data || []).map(({ email_contact_tags: links, ...tag }) => ({ ...tag, contact_count: Number(links?.[0]?.count || 0) })),
  };
}

async function saveTag(body) {
  const name = cleanName(body.name).slice(0, 60);
  if (!name) throw new ActionError('Give the tag a name');
  const color = TAG_COLORS.includes(body.color) ? body.color : 'blue';
  const description = cleanName(body.description).slice(0, 200) || null;
  try {
    if (isUuid(body.id)) {
      const { data } = await db('PATCH', 'email_tags', {
        query: { id: `eq.${body.id}`, kind: 'eq.manual', select: 'id,name,color,description,kind' },
        prefer: 'return=representation',
        body: { name, color, description, updated_at: new Date().toISOString() },
      });
      if (!(data || []).length) throw new ActionError('Automatic tags cannot be renamed');
      return { tag: data[0] };
    }
    const { data } = await db('POST', 'email_tags', { query: { select: 'id,name,color,description,kind' }, prefer: 'return=representation', body: { name, color, description, kind: 'manual' } });
    return { tag: (data || [])[0] };
  } catch (err) {
    if (err.code === '23505') throw new ActionError(`A tag called "${name}" already exists`);
    throw err;
  }
}

async function deleteTag(body) {
  if (!isUuid(body.id)) throw new ActionError('Missing tag');
  const { data } = await db('DELETE', 'email_tags', { query: { id: `eq.${body.id}`, kind: 'eq.manual', select: 'id' }, prefer: 'return=representation' });
  if (!(data || []).length) throw new ActionError('Automatic tags cannot be deleted');
  return { deleted: true };
}

async function syncContacts() {
  const { data } = await rpc('email_sync_contacts');
  return { result: data || {} };
}

const ACTIONS = {
  contacts_list: listContacts,
  contacts_add: addContacts,
  contacts_update: updateContact,
  contacts_unsubscribe: unsubscribeContacts,
  contacts_delete: deleteContacts,
  contacts_tag: (body) => tagContacts(body),
  contacts_sync: syncContacts,
  tags_list: listTags,
  tags_save: saveTag,
  tags_delete: deleteTag,
};

module.exports = { ACTIONS, ActionError, STATUSES, TAG_COLORS };
