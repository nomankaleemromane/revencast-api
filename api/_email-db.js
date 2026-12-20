'use strict';

/*
 * Small Supabase REST helper for the email admin modules (service role, server side only).
 */

function getEnv(name) {
  return String(process.env[name] || '').trim();
}

class DbError extends Error {
  constructor(message, status, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function config() {
  const url = getEnv('SUPABASE_URL').replace(/\/+$/, '');
  const key = getEnv('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !key) throw new DbError('Supabase is not configured', 500);
  return { url, key };
}

/**
 * db('GET', 'email_contacts', { query: { select: '*' }, prefer: 'count=exact' })
 * Returns { data, count }. Throws DbError on failure, with a hint when a table is missing.
 */
async function db(method, path, { query, body, prefer, headers } = {}) {
  const { url, key } = config();
  const target = new URL(`${url}/rest/v1/${path}`);
  Object.entries(query || {}).forEach(([k, v]) => {
    if (v === undefined || v === null || v === '') return;
    target.searchParams.append(k, String(v));
  });
  const response = await fetch(target.toString(), {
    method,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      ...(prefer ? { Prefer: prefer } : {}),
      ...(headers || {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text().catch(() => '');
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = { message: text }; }
  }
  if (!response.ok) {
    const code = data?.code || '';
    let message = data?.message || data?.error || `supabase_${response.status}`;
    if (code === '42P01' || code === 'PGRST205' || /does not exist|could not find the table/i.test(message)) {
      message = `${message}. Run the email SQL files in Supabase (see the pull request).`;
    }
    throw new DbError(message, response.status >= 500 ? 500 : 400, code);
  }
  const range = response.headers.get('content-range') || '';
  const total = range.includes('/') ? Number(range.split('/')[1]) : null;
  return { data, count: Number.isFinite(total) ? total : null };
}

const rpc = (name, args = {}) => db('POST', `rpc/${name}`, { body: args });

/** PostgREST in.(...) list, quoted. Values must already be validated. */
function inList(values) {
  return `in.(${values.map((v) => `"${String(v).replace(/["\\]/g, '')}"`).join(',')})`;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (value) => UUID_RE.test(String(value || ''));
const uuidList = (values, max = 1000) => [...new Set((Array.isArray(values) ? values : []).map(String).filter(isUuid))].slice(0, max);

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.floor(n))) : fallback;
}

/** Strips characters that would break a PostgREST filter expression. */
function searchTerm(value) {
  return String(value || '').replace(/[,()*%"\\:]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
}

module.exports = { db, rpc, DbError, inList, isUuid, uuidList, clampInt, searchTerm };
