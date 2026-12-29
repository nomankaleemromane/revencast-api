'use strict';

// NOTE: This function is intentionally CommonJS-compatible (no top-level `import` / `export`).
// Vercel may execute `/api/*.js` as CommonJS unless the project is configured as ESM.
// We use dynamic `import()` to load shared helpers in both ESM and CJS deployments.

const { getStaffContext, can, permissionForAdminAction } = require('./_staff.js');

const DEBUG_LOGS =
  String(process.env.APP_DEBUG_LOGS || '').toLowerCase() === 'true' ||
  process.env.APP_DEBUG_LOGS === '1';

function logError(...args) {
  if (DEBUG_LOGS) console.error(...args);
}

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

const REPORT_CHAT_MAX_USER_MESSAGES = 10;
const REPORT_CHAT_MAX_CONTENT_CHARS = 12000;

async function assertReportOwned(supabaseUrl, serviceKey, uid, reportId) {
  const url = `${supabaseUrl.replace(/\/+$/, '')}/rest/v1/reports?id=eq.${encodeURIComponent(
    reportId
  )}&select=id,user_id`;
  const response = await fetch(url, {
    method: 'GET',
    headers: supabaseHeaders(serviceKey)
  });
  const payload = await parseJsonSafe(response);
  if (!response.ok) {
    return { ok: false, payload };
  }
  const row = Array.isArray(payload) ? payload[0] : null;
  if (!row || String(row.user_id || '') !== String(uid || '')) {
    return { ok: false, payload: { error: 'not_found' } };
  }
  return { ok: true, row };
}

async function rpc(supabaseUrl, serviceKey, functionName, body) {
  const response = await fetch(`${supabaseUrl.replace(/\/+$/, '')}/rest/v1/rpc/${functionName}`, {
    method: 'POST',
    headers: supabaseHeaders(serviceKey),
    body: JSON.stringify(body || {})
  });
  const payload = await parseJsonSafe(response);
  if (!response.ok) {
    const errorDetail = {
      status: response.status,
      statusText: response.statusText,
      message: payload?.message,
      error: payload?.error,
      details: payload?.details,
      hint: payload?.hint,
      code: payload?.code,
      rawPayload: payload
    };
    logError(`RPC ${functionName} failed:`, JSON.stringify(errorDetail, null, 2));
    throw new Error(JSON.stringify(errorDetail));
  }
  return payload;
}

// Welcome email: a plain, personal-looking message (see api/_email-templates.js).
async function sendWelcomeEmail(resendApiKey, email, displayName, credits = 2) {
  if (!resendApiKey || !email) return;
  try {
    const { renderWelcomeEmail, FROM_ADDRESS, REPLY_TO } = require('./_email-templates.js');
    const rendered = renderWelcomeEmail({ name: displayName, email, credits });
    await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${resendApiKey}`,
        'User-Agent': 'Revencast/1.0'
      },
      body: JSON.stringify({
        from: FROM_ADDRESS,
        to: email,
        reply_to: REPLY_TO,
        subject: rendered.subject,
        html: rendered.html,
        text: rendered.text
      })
    });
  } catch (err) {
    logError('Welcome email send failed (non-blocking):', err?.message || err);
  }
}

async function claimWelcomeEmailSlot(supabaseUrl, serviceKey, uid) {
  // Atomic conditional update: only succeeds (returns a row) for the ONE caller
  // that flips welcome_email_sent_at from null -> now. Any concurrent or
  // subsequent caller sees the filter no longer match and gets an empty array.
  const now = new Date().toISOString();
  const response = await fetch(
    `${supabaseUrl.replace(/\/+$/, '')}/rest/v1/user_accounts?firebase_uid=eq.${encodeURIComponent(uid)}&welcome_email_sent_at=is.null&select=firebase_uid`,
    {
      method: 'PATCH',
      headers: supabaseHeaders(serviceKey, 'return=representation'),
      body: JSON.stringify({ welcome_email_sent_at: now })
    }
  );
  if (!response.ok) return false;
  const payload = await parseJsonSafe(response);
  const claimedRow = Array.isArray(payload) ? payload[0] : null;
  return Boolean(claimedRow);
}

async function ensureUserAccount(supabaseUrl, serviceKey, auth, body = {}) {
  const displayName = String(body?.display_name || body?.name || '').trim();
  const email = String(body?.email || '').trim();
  const companyName = String(body?.company_name || body?.company || '').trim();
  const response = await fetch(`${supabaseUrl.replace(/\/+$/, '')}/rest/v1/user_accounts?on_conflict=firebase_uid`, {
    method: 'POST',
    headers: supabaseHeaders(serviceKey, 'resolution=merge-duplicates,return=representation'),
    body: JSON.stringify({
      firebase_uid: auth.uid,
      ...(email ? { email } : {}),
      ...(displayName ? { display_name: displayName } : {}),
      ...(companyName ? { company_name: companyName } : {}),
      updated_at: new Date().toISOString()
    })
  });
  const payload = await parseJsonSafe(response);
  if (!response.ok) {
    throw new Error(payload?.message || payload?.error || `supabase_account_${response.status}`);
  }
  const row = Array.isArray(payload) ? payload[0] : payload;

  // Atomic and idempotent: records the free-credit grant in the ledger and
  // prevents retries or concurrent authentication requests from double-granting.
  await rpc(supabaseUrl, serviceKey, 'grant_onboarding_credits', {
    p_firebase_uid: auth.uid,
    p_credits: 2,
    p_metadata: { source: 'registration', grant_version: '2026-09-onboarding-credits' }
  });
  const accountWithGrant = await getUserAccount(supabaseUrl, serviceKey, auth.uid);
  const grantedCredits = Number(accountWithGrant?.onboarding_credits_granted || 2);

  // Send the welcome email at most once per user, ever — guaranteed by an
  // atomic DB-level claim rather than inferring "new user" from timestamps.
  if (accountWithGrant && email) {
    claimWelcomeEmailSlot(supabaseUrl, serviceKey, auth.uid)
      .then((claimed) => {
        if (claimed) {
          const resendApiKey = getEnv('RESEND_API_KEY');
          sendWelcomeEmail(resendApiKey, email, displayName, grantedCredits);
        }
      })
      .catch((err) => logError('Welcome email claim failed (non-blocking):', err?.message || err));
  }

  return accountWithGrant || row;
}

async function updateUserAccountProfile(supabaseUrl, serviceKey, auth, body = {}) {
  const displayName = String(body?.display_name || body?.name || '').trim().replace(/\s+/g, ' ');
  const companyName = String(body?.company_name || body?.company || '').trim().replace(/\s+/g, ' ');
  const email = String(body?.email || '').trim();

  if (displayName.length < 2) {
    const err = new Error('Name must be at least 2 characters.');
    err.statusCode = 400;
    throw err;
  }
  if (displayName.length > 80) {
    const err = new Error('Name must be 80 characters or less.');
    err.statusCode = 400;
    throw err;
  }
  if (companyName.length > 120) {
    const err = new Error('Company name must be 120 characters or less.');
    err.statusCode = 400;
    throw err;
  }

  await ensureUserAccount(supabaseUrl, serviceKey, auth, {
    email,
    display_name: displayName,
    company_name: companyName
  });

  const response = await fetch(
    `${supabaseUrl.replace(/\/+$/, '')}/rest/v1/user_accounts?firebase_uid=eq.${encodeURIComponent(auth.uid)}&select=*`,
    {
      method: 'PATCH',
      headers: supabaseHeaders(serviceKey, 'return=representation'),
      body: JSON.stringify({
        display_name: displayName,
        company_name: companyName || null,
        updated_at: new Date().toISOString()
      })
    }
  );
  const payload = await parseJsonSafe(response);
  if (!response.ok) {
    const message = payload?.message || payload?.error || `supabase_account_update_${response.status}`;
    const err = new Error(message);
    err.statusCode = response.status;
    throw err;
  }
  return Array.isArray(payload) ? payload[0] : payload;
}

async function getUserAccount(supabaseUrl, serviceKey, uid) {
  const response = await fetch(
    `${supabaseUrl.replace(/\/+$/, '')}/rest/v1/user_accounts?firebase_uid=eq.${encodeURIComponent(uid)}&select=*`,
    { headers: supabaseHeaders(serviceKey) }
  );
  const payload = await parseJsonSafe(response);
  if (!response.ok) {
    throw new Error(payload?.message || payload?.error || `supabase_account_${response.status}`);
  }
  return Array.isArray(payload) ? payload[0] : null;
}

async function getCreditTransactions(supabaseUrl, serviceKey, uid, limit = 10) {
  const safeLimit = Math.max(1, Math.min(25, Math.floor(Number(limit) || 10)));
  const response = await fetch(
    `${supabaseUrl.replace(/\/+$/, '')}/rest/v1/credit_transactions?firebase_uid=eq.${encodeURIComponent(uid)}&select=*&order=created_at.desc&limit=${safeLimit}`,
    { headers: supabaseHeaders(serviceKey) }
  );
  const payload = await parseJsonSafe(response);
  if (!response.ok) {
    throw new Error(payload?.message || payload?.error || `supabase_transactions_${response.status}`);
  }
  return Array.isArray(payload) ? payload : [];
}

async function claimFreePreview(supabaseUrl, serviceKey, auth, body = {}) {
  await ensureUserAccount(supabaseUrl, serviceKey, auth, body);
  const now = new Date().toISOString();
  const response = await fetch(
    `${supabaseUrl.replace(/\/+$/, '')}/rest/v1/user_accounts?firebase_uid=eq.${encodeURIComponent(auth.uid)}&credits_balance=eq.0&total_credits_purchased=eq.0&total_credits_used=eq.0&free_preview_used_at=is.null&select=*`,
    {
      method: 'PATCH',
      headers: supabaseHeaders(serviceKey, 'return=representation'),
      body: JSON.stringify({
        free_preview_used_at: now,
        updated_at: now
      })
    }
  );
  const payload = await parseJsonSafe(response);
  if (!response.ok) {
    const message = payload?.message || payload?.error || `supabase_preview_${response.status}`;
    const err = new Error(message);
    err.statusCode = response.status;
    throw err;
  }

  const claimed = Array.isArray(payload) ? payload[0] : payload;
  if (claimed) {
    return {
      allowed: true,
      account: claimed,
      credits_balance: Number(claimed?.credits_balance || 0),
      free_preview_used_at: claimed?.free_preview_used_at || now
    };
  }

  const account = await getUserAccount(supabaseUrl, serviceKey, auth.uid);
  return {
    allowed: false,
    account,
    credits_balance: Number(account?.credits_balance || 0),
    free_preview_used_at: account?.free_preview_used_at || null,
    reason: Number(account?.credits_balance || 0) > 0
      ? 'credits_available'
      : Number(account?.total_credits_purchased || 0) > 0 || Number(account?.total_credits_used || 0) > 0
        ? 'not_new_account'
        : 'preview_already_used'
  };
}

async function fetchSupabaseRows(supabaseUrl, serviceKey, table, params) {
  const url = new URL(`${supabaseUrl.replace(/\/+$/, '')}/rest/v1/${table}`);
  Object.entries(params || {}).forEach(([key, value]) => url.searchParams.set(key, value));
  const response = await fetch(url.toString(), { headers: supabaseHeaders(serviceKey) });
  const payload = await parseJsonSafe(response);
  if (!response.ok) {
    throw new Error(payload?.message || payload?.error || `supabase_${table}_${response.status}`);
  }
  return Array.isArray(payload) ? payload : [];
}

async function fetchSupabaseRowsWithFallback(supabaseUrl, serviceKey, table, params, fallbackParams = null) {
  try {
    return await fetchSupabaseRows(supabaseUrl, serviceKey, table, params);
  } catch (err) {
    if (!fallbackParams) throw err;
    logError(`Supabase ${table} primary admin query failed, using fallback:`, err?.message || err);
    return fetchSupabaseRows(supabaseUrl, serviceKey, table, fallbackParams);
  }
}

function parseMetadata(value) {
  if (!value) return {};
  if (typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}


const LEAD_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Owner (staff email) and follow-up date for a lead or contact message, when sent. */
function leadFollowUpPatch(body = {}) {
  const patch = {};
  if (body.assigned_to !== undefined) {
    const owner = String(body.assigned_to || '').trim().toLowerCase();
    patch.assigned_to = owner && LEAD_EMAIL_RE.test(owner) ? owner : null;
  }
  if (body.follow_up_on !== undefined) {
    const day = String(body.follow_up_on || '').trim();
    patch.follow_up_on = /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : null;
  }
  return patch;
}

function dateOnlyIso(value) {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return d.toISOString().slice(0, 10);
}

function bucketByDay(rows, getDateValue) {
  const out = new Map();
  (Array.isArray(rows) ? rows : []).forEach((row) => {
    const day = dateOnlyIso(getDateValue(row));
    if (!day) return;
    out.set(day, (out.get(day) || 0) + 1);
  });
  return [...out.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([date, value]) => ({ date, value }));
}

function buildRecentActivity({ reports = [], credits = [], users = [] }) {
  const events = [];
  reports.forEach((r) => {
    events.push({
      type: 'report',
      title: `Report generated: ${String(r?.idea_name || 'Untitled idea')}`,
      subtitle: String(r?.target_country || ''),
      user_id: String(r?.user_id || ''),
      at: r?.created_at || null
    });
  });
  credits.forEach((t) => {
    const delta = Number(t?.credits_delta || 0);
    events.push({
      type: 'credit',
      title: `Credit ${delta >= 0 ? 'added' : 'deducted'}: ${delta}`,
      subtitle: String(t?.type || 'transaction'),
      user_id: String(t?.firebase_uid || ''),
      at: t?.created_at || null
    });
  });
  users.forEach((u) => {
    events.push({
      type: 'user',
      title: `New user: ${String(u?.display_name || u?.email || 'User')}`,
      subtitle: String(u?.email || ''),
      user_id: String(u?.firebase_uid || ''),
      at: u?.created_at || null
    });
  });
  return events
    .filter((e) => e.at)
    .sort((a, b) => String(b.at).localeCompare(String(a.at)))
    .slice(0, 25);
}

function isPaidCheckout(row) {
  return String(row?.status || '').toLowerCase() === 'paid' ||
    String(row?.payment_status || '').toLowerCase() === 'paid' ||
    Boolean(row?.paid_at || row?.credited_at);
}

function reportStatus(row) {
  return String(row?.status || '').trim() || 'complete';
}

function isPreviewReport(row) {
  return row?.is_preview === true || String(row?.status || '').trim().toLowerCase() === 'preview';
}

function reportCountry(row) {
  return String(
    row?.target_country ||
    row?.input?.target_country ||
    row?.merged_json?.meta?.target_country ||
    row?.merged_json?.market_opportunity_analysis?.trend_search_parameters?.geo ||
    ''
  ).trim() || 'Unknown';
}

function reportUserId(row) {
  return String(row?.user_id || row?.firebase_uid || row?.uid || row?.input?.firebase_uid || '').trim();
}

function checkoutPlanName(row) {
  return String(row?.plan_name || row?.plan_key || row?.last_plan_name || row?.last_plan_key || '').trim() || 'Credit purchase';
}

function checkoutEmailTrackingId(row) {
  const raw = parseMetadata(row?.raw_session);
  return String(
    row?.email_tracking_id ||
    row?.metadata?.email_tracking_id ||
    raw?.metadata?.email_tracking_id ||
    raw?.payment_intent_data?.metadata?.email_tracking_id ||
    ''
  ).trim();
}

function getSerpApiKeys() {
  return [
    ['SERPAPI_KEY', process.env.SERPAPI_KEY],
    ['SERPAPI_KEY_2', process.env.SERPAPI_KEY_2],
    ['SERPAPI_KEY_3', process.env.SERPAPI_KEY_3],
    ['SERPAPI_KEY_4', process.env.SERPAPI_KEY_4]
  ]
    .map(([name, value]) => [name, String(value || '').trim()])
    .filter(([, value]) => Boolean(value));
}

function toNullableNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function sumNullable(values) {
  const nums = values.filter((value) => Number.isFinite(Number(value)));
  if (!nums.length) return null;
  return nums.reduce((sum, value) => sum + Number(value), 0);
}

function maskSecret(value) {
  const key = String(value || '');
  if (key.length <= 8) return key ? 'configured' : '';
  return `${key.slice(0, 4)}...${key.slice(-4)}`;
}

async function fetchSerpApiAccount(envName, apiKey) {
  const url = new URL('https://serpapi.com/account.json');
  url.searchParams.set('api_key', apiKey);
  const response = await fetch(url.toString(), { method: 'GET' });
  const payload = await parseJsonSafe(response);
  if (!response.ok || payload?.error) {
    throw new Error(payload?.error || payload?.message || `serpapi_account_${response.status}`);
  }
  return {
    env_name: envName,
    key_label: `${envName} (${maskSecret(apiKey)})`,
    ok: true,
    plan_name: String(payload?.plan_name || payload?.plan_id || 'SerpAPI account'),
    total_searches_left: toNullableNumber(payload?.total_searches_left),
    plan_searches_left: toNullableNumber(payload?.plan_searches_left),
    extra_credits: toNullableNumber(payload?.extra_credits),
    searches_per_month: toNullableNumber(payload?.searches_per_month),
    this_month_usage: toNullableNumber(payload?.this_month_usage),
    last_hour_searches: toNullableNumber(payload?.last_hour_searches),
    account_rate_limit_per_hour: toNullableNumber(payload?.account_rate_limit_per_hour)
  };
}

async function fetchSerpApiCreditSummary() {
  const keys = getSerpApiKeys();
  if (!keys.length) {
    return {
      configured_keys: 0,
      healthy_keys: 0,
      total_searches_left: null,
      plan_searches_left: null,
      extra_credits: null,
      searches_per_month: null,
      this_month_usage: null,
      last_hour_searches: null,
      account_rate_limit_per_hour: null,
      accounts: [],
      errors: [{ env_name: 'SERPAPI_KEY', message: 'No SerpAPI keys configured' }],
      last_checked_at: new Date().toISOString()
    };
  }

  const settled = await Promise.all(keys.map(async ([envName, apiKey]) => {
    try {
      return await fetchSerpApiAccount(envName, apiKey);
    } catch (err) {
      return {
        env_name: envName,
        key_label: `${envName} (${maskSecret(apiKey)})`,
        ok: false,
        error: err?.message || 'Unable to fetch SerpAPI account'
      };
    }
  }));
  const accounts = settled.filter((item) => item?.ok);
  const errors = settled
    .filter((item) => !item?.ok)
    .map((item) => ({
      env_name: item?.env_name || 'SERPAPI_KEY',
      key_label: item?.key_label || '',
      message: item?.error || 'Unable to fetch SerpAPI account'
    }));

  return {
    configured_keys: keys.length,
    healthy_keys: accounts.length,
    total_searches_left: sumNullable(accounts.map((item) => item.total_searches_left)),
    plan_searches_left: sumNullable(accounts.map((item) => item.plan_searches_left)),
    extra_credits: sumNullable(accounts.map((item) => item.extra_credits)),
    searches_per_month: sumNullable(accounts.map((item) => item.searches_per_month)),
    this_month_usage: sumNullable(accounts.map((item) => item.this_month_usage)),
    last_hour_searches: sumNullable(accounts.map((item) => item.last_hour_searches)),
    account_rate_limit_per_hour: sumNullable(accounts.map((item) => item.account_rate_limit_per_hour)),
    accounts,
    errors,
    last_checked_at: new Date().toISOString()
  };
}

function toTimestamp(value) {
  const n = new Date(value || 0).getTime();
  return Number.isFinite(n) ? n : 0;
}

function bucketByDaySum(rows, getDateValue, getAmountValue) {
  const out = new Map();
  (Array.isArray(rows) ? rows : []).forEach((row) => {
    const day = dateOnlyIso(getDateValue(row));
    if (!day) return;
    out.set(day, (out.get(day) || 0) + Number(getAmountValue(row) || 0));
  });
  return [...out.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([date, value]) => ({ date, value }));
}

function topCounts(rows, getKey, limit = 8) {
  const map = new Map();
  (Array.isArray(rows) ? rows : []).forEach((row) => {
    const key = String(getKey(row) || '').trim() || 'Unknown';
    map.set(key, (map.get(key) || 0) + 1);
  });
  return [...map.entries()]
    .map(([label, value]) => ({ label, value }))
    .sort((a, b) => Number(b.value || 0) - Number(a.value || 0) || String(a.label).localeCompare(String(b.label)))
    .slice(0, limit);
}

function topSums(rows, getKey, getValue, limit = 8) {
  const map = new Map();
  (Array.isArray(rows) ? rows : []).forEach((row) => {
    const key = String(getKey(row) || '').trim() || 'Unknown';
    map.set(key, (map.get(key) || 0) + Number(getValue(row) || 0));
  });
  return [...map.entries()]
    .map(([label, value]) => ({ label, value }))
    .filter((item) => Number(item.value || 0) !== 0)
    .sort((a, b) => Number(b.value || 0) - Number(a.value || 0) || String(a.label).localeCompare(String(b.label)))
    .slice(0, limit);
}

function buildAdminAnalyticsPayload({ users = [], reports = [], credits = [], checkouts = [], contacts = [], webhookEvents = [], emailSends = [], emailEvents = [], serpapi = null }) {
  const now = Date.now();
  const dayAgo = now - (24 * 60 * 60 * 1000);
  const weekAgo = now - (7 * 24 * 60 * 60 * 1000);
  const monthAgo = now - (30 * 24 * 60 * 60 * 1000);
  const paidCheckouts = (checkouts || []).filter(isPaidCheckout);
  const sentEmailRows = (emailSends || []).filter((row) => String(row?.status || '').toLowerCase() === 'sent' || row?.sent_at);
  const emailOpens = (emailEvents || []).filter((row) => String(row?.event_type || '').toLowerCase() === 'open');
  const emailClicks = (emailEvents || []).filter((row) => String(row?.event_type || '').toLowerCase() === 'click');
  const uniqueOpened = new Set(emailOpens.map((row) => String(row?.tracking_id || '')).filter(Boolean));
  const uniqueClicked = new Set(emailClicks.map((row) => String(row?.tracking_id || '')).filter(Boolean));
  const sendByTrackingId = new Map((emailSends || []).map((row) => [String(row?.tracking_id || ''), row]));
  const purchasesFromTrackedEmail = paidCheckouts.filter((checkout) => {
    const directTrackingId = checkoutEmailTrackingId(checkout);
    if (directTrackingId && sendByTrackingId.has(directTrackingId)) return true;
    const uid = String(checkout?.firebase_uid || '').trim();
    const paidAt = toTimestamp(checkout?.paid_at || checkout?.credited_at || checkout?.created_at);
    if (!uid || !paidAt) return false;
    return sentEmailRows.some((send) =>
      String(send?.firebase_uid || '').trim() === uid &&
      toTimestamp(send?.sent_at || send?.created_at) <= paidAt
    );
  });
  const emailRevenueCents = purchasesFromTrackedEmail.reduce((sum, row) => sum + Number(row?.amount_cents || 0), 0);
  const accountPlanRows = paidCheckouts.length ? [] : (users || []).filter((u) => String(u?.last_plan_name || u?.last_plan_key || '').trim());
  const planRows = paidCheckouts.length ? paidCheckouts : accountPlanRows;
  const reportErrors = (reports || []).filter((r) => String(r?.error || '').trim() || reportStatus(r).toLowerCase() === 'failed');
  const webhookErrors = (webhookEvents || []).filter((w) => String(w?.error || '').trim() || String(w?.status || '').toLowerCase() === 'failed');
  const completedReports = (reports || []).filter((r) => reportStatus(r).toLowerCase() === 'complete');
  const creditsUsedRows = (credits || []).filter((t) => Number(t?.credits_delta || 0) < 0);
  const creditsAddedRows = (credits || []).filter((t) => Number(t?.credits_delta || 0) > 0);
  const totalRevenueCents = paidCheckouts.reduce((sum, w) => sum + Number(w?.amount_cents || 0), 0);
  const activeDaily = users.filter((u) => toTimestamp(u?.updated_at || u?.last_sign_in_at) >= dayAgo).length;
  const activeWeekly = users.filter((u) => toTimestamp(u?.updated_at || u?.last_sign_in_at) >= weekAgo).length;
  const activeMonthly = users.filter((u) => toTimestamp(u?.updated_at || u?.last_sign_in_at) >= monthAgo).length;
  const usersWithCredits = users.filter((u) => Number(u?.credits_balance || 0) > 0).length;
  const totalCreditsUsed = creditsUsedRows.reduce((sum, t) => sum + Math.abs(Number(t?.credits_delta || 0)), 0);
  const totalCreditsAdded = creditsAddedRows.reduce((sum, t) => sum + Number(t?.credits_delta || 0), 0);
  const reportCountByUser = new Map();
  reports.forEach((r) => {
    const uid = reportUserId(r);
    if (!uid) return;
    reportCountByUser.set(uid, (reportCountByUser.get(uid) || 0) + 1);
  });
  const userById = new Map(users.map((u) => [String(u?.firebase_uid || ''), u]));
  const topUsersByReports = [...reportCountByUser.entries()]
    .map(([uid, count]) => {
      const user = userById.get(uid) || {};
      return {
        uid,
        name: String(user?.display_name || user?.email || uid),
        email: String(user?.email || ''),
        reports: count,
        credits_balance: Number(user?.credits_balance || 0)
      };
    })
    .sort((a, b) => Number(b.reports || 0) - Number(a.reports || 0))
    .slice(0, 8);
  const recentPurchases = paidCheckouts
    .slice()
    .sort((a, b) => toTimestamp(b?.paid_at || b?.credited_at || b?.created_at) - toTimestamp(a?.paid_at || a?.credited_at || a?.created_at))
    .slice(0, 8)
    .map((row) => ({
      firebase_uid: String(row?.firebase_uid || ''),
      plan_key: String(row?.plan_key || ''),
      plan_name: String(row?.plan_name || 'Credit purchase'),
      credits: Number(row?.credits || 0),
      amount_cents: Number(row?.amount_cents || 0),
      currency: String(row?.currency || 'usd'),
      paid_at: row?.paid_at || row?.credited_at || row?.created_at || null,
      status: row?.status || row?.payment_status || ''
    }));

  return {
    metrics: {
      total_users: users.length,
      active_daily: activeDaily,
      active_weekly: activeWeekly,
      active_monthly: activeMonthly,
      users_with_credits: usersWithCredits,
      users_without_credits: Math.max(0, users.length - usersWithCredits),
      total_reports: reports.length,
      completed_reports: completedReports.length,
      failed_reports: reportErrors.length,
      completion_rate: reports.length ? Math.round((completedReports.length / reports.length) * 1000) / 10 : null,
      total_revenue_cents: totalRevenueCents,
      paid_sessions: paidCheckouts.length,
      reengage_emails_sent: sentEmailRows.length,
      reengage_unique_opens: uniqueOpened.size,
      reengage_unique_clicks: uniqueClicked.size,
      reengage_open_rate: sentEmailRows.length ? Math.round((uniqueOpened.size / sentEmailRows.length) * 1000) / 10 : null,
      reengage_click_rate: sentEmailRows.length ? Math.round((uniqueClicked.size / sentEmailRows.length) * 1000) / 10 : null,
      reengage_purchase_count: purchasesFromTrackedEmail.length,
      reengage_revenue_cents: emailRevenueCents,
      reengage_purchase_rate: sentEmailRows.length ? Math.round((purchasesFromTrackedEmail.length / sentEmailRows.length) * 1000) / 10 : null,
      avg_order_value_cents: paidCheckouts.length ? Math.round(totalRevenueCents / paidCheckouts.length) : null,
      credits_used: totalCreditsUsed,
      credits_added: totalCreditsAdded,
      contact_submissions: contacts.length,
      open_contacts: contacts.filter((c) => !['closed', 'resolved'].includes(String(c?.status || '').toLowerCase())).length,
      unresolved_errors: reportErrors.length + webhookErrors.length,
      report_errors: reportErrors.length,
      webhook_errors: webhookErrors.length,
      reports_per_user: users.length ? Math.round((reports.length / users.length) * 100) / 100 : null,
      paid_conversion_rate: users.length ? Math.round((paidCheckouts.length / users.length) * 1000) / 10 : null,
      serpapi_total_searches_left: serpapi?.total_searches_left ?? null,
      serpapi_configured_keys: serpapi?.configured_keys ?? 0,
      serpapi_healthy_keys: serpapi?.healthy_keys ?? 0
    },
    trends: {
      reports_by_day: bucketByDay(reports, (r) => r?.created_at),
      completed_reports_by_day: bucketByDay(completedReports, (r) => r?.created_at),
      failed_reports_by_day: bucketByDay(reportErrors, (r) => r?.created_at),
      users_by_day: bucketByDay(users, (u) => u?.created_at),
      revenue_by_day: bucketByDaySum(paidCheckouts, (w) => w?.paid_at || w?.credited_at || w?.created_at, (w) => Number(w?.amount_cents || 0) / 100),
      reengage_sent_by_day: bucketByDay(sentEmailRows, (e) => e?.sent_at || e?.created_at),
      reengage_opens_by_day: bucketByDay(emailOpens, (e) => e?.created_at),
      reengage_clicks_by_day: bucketByDay(emailClicks, (e) => e?.created_at),
      reengage_revenue_by_day: bucketByDaySum(purchasesFromTrackedEmail, (w) => w?.paid_at || w?.credited_at || w?.created_at, (w) => Number(w?.amount_cents || 0) / 100),
      credits_used_by_day: bucketByDaySum(creditsUsedRows, (t) => t?.created_at, (t) => Math.abs(Number(t?.credits_delta || 0))),
      credits_added_by_day: bucketByDaySum(creditsAddedRows, (t) => t?.created_at, (t) => Number(t?.credits_delta || 0)),
      contacts_by_day: bucketByDay(contacts, (c) => c?.created_at),
      errors_by_day: bucketByDay([...reportErrors, ...webhookErrors], (e) => e?.created_at)
    },
    breakdowns: {
      report_status: topCounts(reports, reportStatus, 10),
      target_countries: topCounts(reports, reportCountry, 10),
      plan_mix: topCounts(planRows, checkoutPlanName, 10),
      revenue_by_plan: topSums(paidCheckouts, checkoutPlanName, (w) => Number(w?.amount_cents || 0) / 100, 10),
      credit_transaction_types: topCounts(credits, (t) => t?.type || 'transaction', 10),
      contact_status: topCounts(contacts, (c) => c?.status || 'new', 10),
      reengage_email_status: topCounts(emailSends, (e) => e?.status || 'unknown', 10),
      error_sources: topCounts([
        ...reportErrors.map((e) => ({ source: 'reports', ...e })),
        ...webhookErrors.map((e) => ({ source: 'webhooks', ...e }))
      ], (e) => e?.source, 10)
    },
    rankings: {
      top_users_by_reports: topUsersByReports,
      top_users_by_credit_balance: users
        .slice()
        .sort((a, b) => Number(b?.credits_balance || 0) - Number(a?.credits_balance || 0))
        .slice(0, 8)
        .map((u) => ({
          uid: String(u?.firebase_uid || ''),
          name: String(u?.display_name || u?.email || u?.firebase_uid || ''),
          email: String(u?.email || ''),
          credits_balance: Number(u?.credits_balance || 0),
          reports: reportCountByUser.get(String(u?.firebase_uid || '')) || 0
        })),
      recent_purchases: recentPurchases,
      reengage_recent_activity: sentEmailRows
        .slice()
        .sort((a, b) => toTimestamp(b?.sent_at || b?.created_at) - toTimestamp(a?.sent_at || a?.created_at))
        .slice(0, 20)
        .map((send) => {
          const trackingId = String(send?.tracking_id || '');
          const uid = String(send?.firebase_uid || '');
          const sendTime = toTimestamp(send?.sent_at || send?.created_at);
          const directPurchase = paidCheckouts.find((checkout) => checkoutEmailTrackingId(checkout) === trackingId);
          const inferredPurchase = directPurchase || paidCheckouts.find((checkout) =>
            uid &&
            String(checkout?.firebase_uid || '') === uid &&
            toTimestamp(checkout?.paid_at || checkout?.credited_at || checkout?.created_at) >= sendTime
          );
          return {
            tracking_id: trackingId,
            firebase_uid: uid,
            email: String(send?.email || ''),
            idea_name: String(send?.idea_name || ''),
            target_country: String(send?.target_country || ''),
            sent_at: send?.sent_at || send?.created_at || null,
            opened: uniqueOpened.has(trackingId),
            clicked: uniqueClicked.has(trackingId),
            purchased: Boolean(inferredPurchase),
            purchase_amount_cents: inferredPurchase ? Number(inferredPurchase?.amount_cents || 0) : 0,
            purchase_at: inferredPurchase?.paid_at || inferredPurchase?.credited_at || inferredPurchase?.created_at || null
          };
        })
    },
    health: {
      failed_reports: reportErrors.length,
      webhook_errors: webhookErrors.length,
      open_contacts: contacts.filter((c) => !['closed', 'resolved'].includes(String(c?.status || '').toLowerCase())).length,
      users_without_credits: Math.max(0, users.length - usersWithCredits),
      last_report_at: reports[0]?.created_at || null,
      last_purchase_at: recentPurchases[0]?.paid_at || null
    },
    recent_activity: buildRecentActivity({
      reports: reports.slice(0, 30),
      credits: credits.slice(0, 30),
      users: users.slice(0, 30)
    }),
    integrations: {
      serpapi
    }
  };
}

function normalizeCheckoutPurchase(row) {
  if (!row) return null;
  return {
    plan_key: row.plan_key || '',
    plan_name: row.plan_name || '',
    credits: row.credits ?? null,
    amount_cents: row.amount_cents ?? null,
    currency: row.currency || 'usd',
    paid_at: row.paid_at || row.credited_at || row.created_at || null,
    stripe_session_id: row.stripe_session_id || '',
    status: row.status || '',
    payment_status: row.payment_status || ''
  };
}

function normalizeTransactionPurchase(transaction, account) {
  if (!transaction && !account?.last_plan_name) return null;
  const metadata = parseMetadata(transaction?.metadata);
  return {
    plan_key: account?.last_plan_key || metadata.plan_key || '',
    plan_name: account?.last_plan_name || metadata.plan_name || (transaction ? 'Credit purchase' : ''),
    credits: transaction?.credits_delta ?? null,
    amount_cents: metadata.amount_total ?? metadata.amount_cents ?? null,
    currency: metadata.currency || 'usd',
    paid_at: account?.last_purchase_at || transaction?.created_at || null,
    stripe_session_id: account?.last_stripe_session_id || transaction?.stripe_session_id || ''
  };
}

async function getCheckoutBySessionId(supabaseUrl, serviceKey, sessionId) {
  const id = String(sessionId || '').trim();
  if (!id) return null;
  const rows = await fetchSupabaseRows(supabaseUrl, serviceKey, 'stripe_checkout_sessions', {
    stripe_session_id: `eq.${id}`,
    select: 'firebase_uid,plan_key,plan_name,credits,amount_cents,currency,paid_at,credited_at,created_at,stripe_session_id,status,payment_status',
    limit: '1'
  });
  return rows[0] || null;
}

async function getLastCheckout(supabaseUrl, serviceKey, uid) {
  const rows = await fetchSupabaseRows(supabaseUrl, serviceKey, 'stripe_checkout_sessions', {
    firebase_uid: `eq.${uid}`,
    or: '(status.eq.paid,payment_status.eq.paid,paid_at.not.is.null,credited_at.not.is.null)',
    select: 'plan_key,plan_name,credits,amount_cents,currency,paid_at,credited_at,created_at,stripe_session_id',
    order: 'paid_at.desc.nullslast,created_at.desc',
    limit: '1'
  });
  return normalizeCheckoutPurchase(rows[0]);
}

async function getLastPurchase(supabaseUrl, serviceKey, uid, account, transactions) {
  const sessionPurchase = await getCheckoutBySessionId(supabaseUrl, serviceKey, account?.last_stripe_session_id).catch(() => null);
  if (sessionPurchase?.plan_name) return normalizeCheckoutPurchase(sessionPurchase);

  const latestCheckout = await getLastCheckout(supabaseUrl, serviceKey, uid).catch(() => null);
  if (latestCheckout?.plan_name) return latestCheckout;

  const purchaseTransaction = (transactions || []).find((item) => item?.type === 'purchase') || null;
  return normalizeTransactionPurchase(purchaseTransaction, account);
}

async function handler(req, res) {
  const { authorizeRequest, deleteFirebaseAuthUser, setCors } = await import('./_auth-utils.js');

  // Always set CORS headers early. If the function crashes before a response is sent,
  // the platform may return a default 500 without these headers (causing CORS failures).
  setCors(res, 'GET, POST, OPTIONS');

  try {
    if (req.method === 'OPTIONS') {
      return res.status(200).end();
    }

    // Lightweight health check (no auth). Useful for confirming the function is deployed and not crashing.
    if (req.method === 'GET') {
      return res.status(200).json({
        ok: true,
        service: 'supabase-proxy',
        ts: new Date().toISOString()
      });
    }

    const auth = await authorizeRequest(req, res);
    if (!auth || !auth.ok) return;

    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const SUPABASE_URL = getEnv('SUPABASE_URL');
    const SUPABASE_SERVICE_ROLE_KEY = getEnv('SUPABASE_SERVICE_ROLE_KEY');

    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
      return res.status(500).json({
        error: 'Supabase not configured',
        details: 'SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set'
      });
    }

    const { action } = req.body || {};
    if (!action) return res.status(400).json({ error: 'Missing action' });

    if (action === 'create_report') {
      const idea_name = String(req.body?.idea_name || '').trim();
      const product_idea = String(req.body?.product_idea || '').trim();
      const target_country = String(req.body?.target_country || '').trim();
      const status = String(req.body?.status || 'complete').trim() || 'complete';

      if (!idea_name) return res.status(400).json({ error: 'idea_name is required' });
      if (!product_idea) return res.status(400).json({ error: 'product_idea is required' });
      if (!target_country) return res.status(400).json({ error: 'target_country is required' });

      const row = {
        user_id: auth.uid,
        idea_name,
        target_country,
        status,
        error: req.body?.error ? String(req.body.error) : null,
        input: {
            idea_name,
            product_idea,
            target_country
        },
        call1_json: req.body?.call1_json ?? null,
        call2_json: req.body?.call2_json ?? null,
        call3_json: req.body?.call3_json ?? null,
        merged_json: req.body?.merged_json ?? null,
        pdf_report_json: req.body?.pdf_report_json ?? null, // ← ADD THIS LINE
        call1_raw: req.body?.call1_raw ?? null,
        call2_raw: req.body?.call2_raw ?? null,
        call3_raw: req.body?.call3_raw ?? null,
        forum_json: req.body?.forum_json ?? null,
        forum_raw: req.body?.forum_raw ?? null,
        references_json: req.body?.references ?? null
    };
      const insertReport = async (dataRow) => {
        const response = await fetch(`${SUPABASE_URL.replace(/\/+$/, '')}/rest/v1/reports`, {
          method: 'POST',
          headers: {
            ...supabaseHeaders(SUPABASE_SERVICE_ROLE_KEY),
            Prefer: 'return=representation'
          },
          body: JSON.stringify(dataRow)
        });
        const payload = await parseJsonSafe(response);
        return { response, payload };
      };

      let { response, payload } = await insertReport(row);
      if (!response.ok) {
        const message = String(payload?.message || payload?.error || '').toLowerCase();
        const missingCall3Columns = message.includes('call3_json') || message.includes('call3_raw');
        const missingForumColumns = message.includes('forum_json') || message.includes('forum_raw');
        if (missingCall3Columns || missingForumColumns) {
          const fallbackRow = { ...row };
          if (missingCall3Columns) {
            delete fallbackRow.call3_json;
            delete fallbackRow.call3_raw;
          }
          if (missingForumColumns) {
            delete fallbackRow.forum_json;
            delete fallbackRow.forum_raw;
          }
          ({ response, payload } = await insertReport(fallbackRow));
        }
      }
      if (!response.ok) {
        logError('Supabase create_report failed:', response.status, payload);
        return res.status(500).json({
          error: 'Failed to create report',
          details: payload?.message || payload?.error || `supabase_${response.status}`
        });
      }

      const created = Array.isArray(payload) ? payload[0] : payload;
      const report_id = created?.id || '';
      if (!report_id) {
        return res.status(500).json({ error: 'Report created but id missing' });
      }
      return res.status(200).json({ report_id });
    }

    if (action === 'get_account') {
      const account = await ensureUserAccount(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, auth, req.body || {});
      const [freshAccount, credit_transactions] = await Promise.all([
        getUserAccount(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, auth.uid),
        getCreditTransactions(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, auth.uid, req.body?.limit || 8).catch(() => [])
      ]);
      const responseAccount = freshAccount || account;
      const last_purchase = await getLastPurchase(
        SUPABASE_URL,
        SUPABASE_SERVICE_ROLE_KEY,
        auth.uid,
        responseAccount,
        credit_transactions
      );

      return res.status(200).json({
        account: responseAccount,
        last_purchase,
        credit_transactions
      });
    }

    if (action === 'get_checkout_confirmation') {
      const sessionId = String(req.body?.session_id || '').trim();
      if (!sessionId) return res.status(400).json({ error: 'session_id is required' });

      const row = await getCheckoutBySessionId(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, sessionId);
      if (!row) return res.status(404).json({ error: 'Checkout session not found' });
      if (String(row.firebase_uid || '') !== String(auth.uid || '')) {
        return res.status(403).json({ error: 'Forbidden' });
      }
      return res.status(200).json({ purchase: normalizeCheckoutPurchase(row) });
    }

    if (action === 'create_preview_report') {
      const idea_name = String(req.body?.idea_name || '').trim();
      const product_idea = String(req.body?.product_idea || '').trim();
      const target_country = String(req.body?.target_country || '').trim();

      if (!idea_name) return res.status(400).json({ error: 'idea_name is required' });
      if (!product_idea) return res.status(400).json({ error: 'product_idea is required' });
      if (!target_country) return res.status(400).json({ error: 'target_country is required' });

      const row = {
        user_id: auth.uid,
        idea_name,
        target_country,
        status: 'preview',
        is_preview: true,
        error: null,
        input: {
          idea_name,
          product_idea,
          target_country
        },
        call1_json: req.body?.call1_json ?? null,
        call1_raw: req.body?.call1_raw ?? null,
        call1_text: req.body?.call1_text ?? null,
        merged_json: req.body?.merged_json ?? null,
        pdf_report_json: null,
        references_json: []
      };

      const response = await fetch(`${SUPABASE_URL.replace(/\/+$/, '')}/rest/v1/reports`, {
        method: 'POST',
        headers: {
          ...supabaseHeaders(SUPABASE_SERVICE_ROLE_KEY),
          Prefer: 'return=representation'
        },
        body: JSON.stringify(row)
      });
      const payload = await parseJsonSafe(response);
      if (!response.ok) {
        logError('Supabase create_preview_report failed:', response.status, payload);
        return res.status(500).json({
          error: 'Failed to create preview report',
          details: payload?.message || payload?.error || `supabase_${response.status}`
        });
      }

      const created = Array.isArray(payload) ? payload[0] : payload;
      const report_id = created?.id || '';
      if (!report_id) {
        return res.status(500).json({ error: 'Preview report created but id missing' });
      }
      return res.status(200).json({ report_id, report: created });
    }

    if (action === 'claim_free_preview') {
      try {
        const preview = await claimFreePreview(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, auth, req.body || {});
        const status = preview.allowed ? 200 : 409;
        return res.status(status).json({ preview });
      } catch (err) {
        return res.status(err?.statusCode || 500).json({
          error: err?.message || 'Unable to claim free preview'
        });
      }
    }

    if (action === 'update_account_profile') {
      try {
        const account = await updateUserAccountProfile(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, auth, req.body || {});
        return res.status(200).json({ account });
      } catch (err) {
        return res.status(err?.statusCode || 500).json({
          error: err?.message || 'Unable to update profile'
        });
      }
    }

    if (action === 'consume_simulation_credit') {
      await ensureUserAccount(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, auth, req.body || {});
      let result;
      try {
        result = await rpc(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, 'spend_report_credit', {
          p_firebase_uid: auth.uid,
          p_reason: 'simulation_run',
          p_metadata: {
            idea_name: String(req.body?.idea_name || '').trim().slice(0, 120),
            target_country: String(req.body?.target_country || '').trim().slice(0, 120),
            report_id: String(req.body?.report_id || '').trim().slice(0, 120)
          }
        });
      } catch (err) {
        const errMsg = String(err?.message || '');
        let errorDetails;
        try {
          errorDetails = JSON.parse(errMsg);
        } catch {
          errorDetails = { message: errMsg };
        }
        
        logError('RPC spend_report_credit error:', errorDetails);
        
        // Only allow dev mode for "function not found" errors
        const isFunctionNotFound = errMsg.includes('function') && (errMsg.includes('does not exist') || errMsg.includes('not found'));
        
        if (isFunctionNotFound) {
          logError('Credit function not set up yet, allowing simulation to proceed in dev mode');
          return res.status(200).json({
            ok: true,
            credits_balance: 0,
            transaction_id: null,
            _warning: 'Credit RPC function not deployed yet'
          });
        }
        
        // For all other errors, return the actual error so user can see what's wrong
        return res.status(503).json({
          error: 'Credit system error',
          details: errorDetails?.message || err?.message || 'Failed to process credit transaction',
          _fullError: errorDetails
        });
      }
      const outcome = Array.isArray(result) ? result[0] : result;
      if (!outcome?.ok) {
        return res.status(402).json({
          error: 'No credits available',
          credits_balance: Number(outcome?.credits_balance || 0)
        });
      }
      return res.status(200).json({
        ok: true,
        credits_balance: Number(outcome?.credits_balance || 0),
        transaction_id: outcome?.transaction_id || null
      });
    }

    if (action === 'get_report') {
      const reportId = String(req.body?.report_id || '').trim();
      if (!reportId) return res.status(400).json({ error: 'report_id is required' });

      const url = `${SUPABASE_URL.replace(/\/+$/, '')}/rest/v1/reports?id=eq.${encodeURIComponent(
        reportId
      )}&select=*`;

      const response = await fetch(url, {
        method: 'GET',
        headers: supabaseHeaders(SUPABASE_SERVICE_ROLE_KEY)
      });

      const payload = await parseJsonSafe(response);
      if (!response.ok) {
        logError('Supabase get_report failed:', response.status, payload);
        return res.status(500).json({
          error: 'Failed to fetch report',
          details: payload?.message || payload?.error || `supabase_${response.status}`
        });
      }

      const report = Array.isArray(payload) ? payload[0] : null;
      if (!report) return res.status(404).json({ error: 'Report not found' });
      if (String(report.user_id || '') !== String(auth.uid || '')) {
        return res.status(403).json({ error: 'Forbidden' });
      }
      if (req.body?.include_preview !== true && (isPreviewReport(report) || reportStatus(report).toLowerCase() !== 'complete')) {
        return res.status(404).json({ error: 'Report not found' });
      }

      return res.status(200).json({ report });
    }

    if (action === 'list_reports') {
      const limitRaw = Number(req.body?.limit ?? 20);
      const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(50, Math.floor(limitRaw))) : 20;
      const cursor = String(req.body?.cursor || '').trim(); // cursor is ISO date string for created_at

      const base = `${SUPABASE_URL.replace(/\/+$/, '')}/rest/v1/reports?select=id,idea_name,target_country,created_at,status,is_preview&user_id=eq.${encodeURIComponent(
        auth.uid
      )}&status=eq.complete&order=created_at.desc&limit=${limit}`;
      const withCursor = cursor ? `${base}&created_at=lt.${encodeURIComponent(cursor)}` : base;

      const response = await fetch(withCursor, {
        method: 'GET',
        headers: supabaseHeaders(SUPABASE_SERVICE_ROLE_KEY)
      });

      const payload = await parseJsonSafe(response);
      if (!response.ok) {
        logError('Supabase list_reports failed:', response.status, payload);
        return res.status(500).json({
          error: 'Failed to list reports',
          details: payload?.message || payload?.error || `supabase_${response.status}`
        });
      }

      const docs = (Array.isArray(payload) ? payload : []).filter((row) => !isPreviewReport(row));
      const next_cursor = docs.length ? String(docs[docs.length - 1]?.created_at || '') : '';
      return res.status(200).json({ reports: docs, next_cursor });
    }

    if (action === 'list_preview_reports') {
      const limitRaw = Number(req.body?.limit ?? 5);
      const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(10, Math.floor(limitRaw))) : 5;
      const url = `${SUPABASE_URL.replace(/\/+$/, '')}/rest/v1/reports?select=id,idea_name,target_country,created_at,status,is_preview,input&user_id=eq.${encodeURIComponent(
        auth.uid
      )}&order=created_at.desc&limit=50`;

      const response = await fetch(url, {
        method: 'GET',
        headers: supabaseHeaders(SUPABASE_SERVICE_ROLE_KEY)
      });

      const payload = await parseJsonSafe(response);
      if (!response.ok) {
        logError('Supabase list_preview_reports failed:', response.status, payload);
        return res.status(500).json({
          error: 'Failed to list preview reports',
          details: payload?.message || payload?.error || `supabase_${response.status}`
        });
      }

      const docs = (Array.isArray(payload) ? payload : [])
        .filter((row) => isPreviewReport(row))
        .slice(0, limit);
      return res.status(200).json({ reports: docs });
    }

    if (action === 'delete_preview_report') {
      const reportId = String(req.body?.report_id || '').trim();
      if (!reportId) return res.status(400).json({ error: 'report_id is required' });

      const lookupUrl = `${SUPABASE_URL.replace(/\/+$/, '')}/rest/v1/reports?id=eq.${encodeURIComponent(
        reportId
      )}&select=id,user_id,status,is_preview&limit=1`;
      const lookupResp = await fetch(lookupUrl, {
        method: 'GET',
        headers: supabaseHeaders(SUPABASE_SERVICE_ROLE_KEY)
      });
      const lookupPayload = await parseJsonSafe(lookupResp);
      if (!lookupResp.ok) {
        return res.status(500).json({
          error: 'Failed to fetch preview report',
          details: lookupPayload?.message || lookupPayload?.error || `supabase_${lookupResp.status}`
        });
      }
      const report = Array.isArray(lookupPayload) ? lookupPayload[0] : null;
      if (!report || String(report.user_id || '') !== String(auth.uid || '') || !isPreviewReport(report)) {
        return res.status(404).json({ error: 'Preview report not found' });
      }

      const deleteResp = await fetch(`${SUPABASE_URL.replace(/\/+$/, '')}/rest/v1/reports?id=eq.${encodeURIComponent(reportId)}`, {
        method: 'DELETE',
        headers: supabaseHeaders(SUPABASE_SERVICE_ROLE_KEY)
      });
      const deletePayload = await parseJsonSafe(deleteResp);
      if (!deleteResp.ok) {
        return res.status(500).json({
          error: 'Failed to delete preview report',
          details: deletePayload?.message || deletePayload?.error || `supabase_${deleteResp.status}`
        });
      }
      return res.status(200).json({ ok: true, deleted_preview_id: reportId });
    }

    if (action === 'get_report_chat') {
      const reportId = String(req.body?.report_id || '').trim();
      if (!reportId) return res.status(400).json({ error: 'report_id is required' });

      const base = SUPABASE_URL.replace(/\/+$/, '');
      const own = await assertReportOwned(base, SUPABASE_SERVICE_ROLE_KEY, auth.uid, reportId);
      if (!own.ok) {
        return res.status(own.payload?.error === 'not_found' ? 404 : 500).json({
          error: 'Report not found',
          details: own.payload?.message || own.payload?.error
        });
      }

      const url = `${base}/rest/v1/report_chat_messages?report_id=eq.${encodeURIComponent(
        reportId
      )}&user_id=eq.${encodeURIComponent(auth.uid)}&order=created_at.asc&select=role,content,created_at,id`;
      const response = await fetch(url, {
        method: 'GET',
        headers: supabaseHeaders(SUPABASE_SERVICE_ROLE_KEY)
      });
      const payload = await parseJsonSafe(response);
      if (!response.ok) {
        const msg = String(payload?.message || payload?.error || '').toLowerCase();
        if (msg.includes('relation') && msg.includes('does not exist')) {
          return res.status(503).json({
            error: 'Chat storage not ready',
            details: 'Create table report_chat_messages (see sql/report_chat_messages.sql).'
          });
        }
        logError('Supabase get_report_chat failed:', response.status, payload);
        return res.status(500).json({
          error: 'Failed to load report chat',
          details: payload?.message || payload?.error || `supabase_${response.status}`
        });
      }
      const messages = Array.isArray(payload) ? payload : [];
      const user_message_count = messages.filter((m) => String(m?.role) === 'user').length;
      return res.status(200).json({ messages, user_message_count });
    }

    if (action === 'save_report_chat_turn') {
      const reportId = String(req.body?.report_id || '').trim();
      const user_message = String(req.body?.user_message || '').trim();
      const assistant_message = String(req.body?.assistant_message || '').trim();
      if (!reportId) return res.status(400).json({ error: 'report_id is required' });
      if (!user_message) return res.status(400).json({ error: 'user_message is required' });
      if (!assistant_message) return res.status(400).json({ error: 'assistant_message is required' });
      if (user_message.length > REPORT_CHAT_MAX_CONTENT_CHARS) {
        return res.status(400).json({ error: 'user_message too long' });
      }
      if (assistant_message.length > REPORT_CHAT_MAX_CONTENT_CHARS) {
        return res.status(400).json({ error: 'assistant_message too long' });
      }

      const base = SUPABASE_URL.replace(/\/+$/, '');
      const own = await assertReportOwned(base, SUPABASE_SERVICE_ROLE_KEY, auth.uid, reportId);
      if (!own.ok) {
        return res.status(own.payload?.error === 'not_found' ? 404 : 500).json({
          error: 'Report not found',
          details: own.payload?.message || own.payload?.error
        });
      }

      const countUrl = `${base}/rest/v1/report_chat_messages?report_id=eq.${encodeURIComponent(
        reportId
      )}&user_id=eq.${encodeURIComponent(auth.uid)}&role=eq.user&select=id`;
      const countRes = await fetch(countUrl, {
        method: 'GET',
        headers: supabaseHeaders(SUPABASE_SERVICE_ROLE_KEY)
      });
      const countPayload = await parseJsonSafe(countRes);
      if (!countRes.ok) {
        logError('Supabase save_report_chat_turn count failed:', countRes.status, countPayload);
        return res.status(500).json({
          error: 'Failed to verify chat limit',
          details: countPayload?.message || countPayload?.error
        });
      }
      const existingUsers = Array.isArray(countPayload) ? countPayload.length : 0;
      if (existingUsers >= REPORT_CHAT_MAX_USER_MESSAGES) {
        return res.status(403).json({ error: 'Message limit reached for this report' });
      }

      const insertUrl = `${base}/rest/v1/report_chat_messages`;
      const insertBody = [
        {
          report_id: reportId,
          user_id: auth.uid,
          role: 'user',
          content: user_message
        },
        {
          report_id: reportId,
          user_id: auth.uid,
          role: 'assistant',
          content: assistant_message
        }
      ];
      const insertRes = await fetch(insertUrl, {
        method: 'POST',
        headers: {
          ...supabaseHeaders(SUPABASE_SERVICE_ROLE_KEY),
          Prefer: 'return=minimal'
        },
        body: JSON.stringify(insertBody)
      });
      const insertPayload = await parseJsonSafe(insertRes);
      if (!insertRes.ok) {
        const msg = String(insertPayload?.message || insertPayload?.error || '').toLowerCase();
        if (msg.includes('relation') && msg.includes('does not exist')) {
          return res.status(503).json({
            error: 'Chat storage not ready',
            details: 'Create table report_chat_messages (see sql/report_chat_messages.sql).'
          });
        }
        logError('Supabase save_report_chat_turn insert failed:', insertRes.status, insertPayload);
        return res.status(500).json({
          error: 'Failed to save chat',
          details: insertPayload?.message || insertPayload?.error || `supabase_${insertRes.status}`
        });
      }

      const user_message_count = existingUsers + 1;
      return res.status(200).json({ ok: true, user_message_count });
    }

    if (String(action || '').startsWith('admin_')) {
      // Staff list + role permissions (api/_staff.js). Actions without a mapped permission are owner-only.
      let staffCtx;
      try {
        staffCtx = await getStaffContext(auth);
      } catch (err) {
        logError('Staff check failed:', err?.message || err);
        return res.status(500).json({ error: 'Could not check staff access' });
      }
      const needed = permissionForAdminAction(action);
      const allowed = staffCtx.isStaff && (needed ? can(staffCtx, needed) : staffCtx.isOwner);
      if (!allowed) {
        return res.status(403).json({ error: 'Forbidden' });
      }

      if (action === 'admin_overview') {
        const [users, reports, credits, checkouts, contacts, webhookEvents, emailSends, emailEvents, serpapi] = await Promise.all([
          fetchSupabaseRowsWithFallback(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, 'user_accounts', {
            select: 'firebase_uid,email,display_name,created_at,updated_at,credits_balance,total_credits_purchased,total_credits_used,last_plan_key,last_plan_name,last_purchase_at',
            order: 'created_at.desc',
            limit: '5000'
          }, {
            select: '*',
            order: 'created_at.desc',
            limit: '5000'
          }),
          fetchSupabaseRowsWithFallback(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, 'reports', {
            select: 'id,user_id,idea_name,target_country,status,error,created_at,input,merged_json',
            order: 'created_at.desc',
            limit: '5000'
          }, {
            select: '*',
            order: 'created_at.desc',
            limit: '5000'
          }),
          fetchSupabaseRowsWithFallback(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, 'credit_transactions', {
            select: 'id,firebase_uid,type,credits_delta,balance_after,source,stripe_session_id,report_id,metadata,created_at',
            order: 'created_at.desc',
            limit: '5000'
          }, {
            select: '*',
            order: 'created_at.desc',
            limit: '5000'
          }).catch(() => []),
          fetchSupabaseRowsWithFallback(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, 'stripe_checkout_sessions', {
            select: 'id,plan_key,plan_name,amount_cents,credits,currency,paid_at,credited_at,created_at,status,payment_status,firebase_uid,raw_session',
            order: 'created_at.desc',
            limit: '2000'
          }, {
            select: '*',
            order: 'created_at.desc',
            limit: '2000'
          }).catch(() => []),
          fetchSupabaseRowsWithFallback(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, 'contact_submissions', {
            select: 'id,full_name,email,company,message,status,page_url,user_agent,created_at',
            order: 'created_at.desc',
            limit: '5000'
          }, {
            select: '*',
            order: 'created_at.desc',
            limit: '5000'
          }).catch(() => []),
          fetchSupabaseRowsWithFallback(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, 'stripe_webhook_events', {
            select: 'id,error,event_type,created_at,status',
            order: 'created_at.desc',
            limit: '2000'
          }, {
            select: '*',
            order: 'created_at.desc',
            limit: '2000'
          }).catch(() => []),
          fetchSupabaseRowsWithFallback(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, 'reengagement_email_sends', {
            select: '*',
            order: 'created_at.desc',
            limit: '5000'
          }).catch(() => []),
          fetchSupabaseRowsWithFallback(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, 'reengagement_email_events', {
            select: '*',
            order: 'created_at.desc',
            limit: '10000'
          }).catch(() => []),
          fetchSerpApiCreditSummary().catch((err) => ({
            configured_keys: getSerpApiKeys().length,
            healthy_keys: 0,
            total_searches_left: null,
            plan_searches_left: null,
            extra_credits: null,
            searches_per_month: null,
            this_month_usage: null,
            accounts: [],
            errors: [{ env_name: 'SERPAPI_KEY', message: err?.message || 'Unable to fetch SerpAPI credits' }],
            last_checked_at: new Date().toISOString()
          }))
        ]);

        return res.status(200).json(buildAdminAnalyticsPayload({ users, reports, credits, checkouts, contacts, webhookEvents, emailSends, emailEvents, serpapi }));
      }

      if (action === 'admin_list_users') {
        const q = String(req.body?.query || '').trim().toLowerCase();
        const limitRaw = Number(req.body?.limit ?? 25);
        const offsetRaw = Number(req.body?.offset ?? 0);
        const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(100, Math.floor(limitRaw))) : 25;
        const offset = Number.isFinite(offsetRaw) ? Math.max(0, Math.floor(offsetRaw)) : 0;
        const rows = await fetchSupabaseRows(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, 'user_accounts', {
          select: 'firebase_uid,email,display_name,company_name,created_at,updated_at,credits_balance,total_credits_purchased,total_credits_used',
          order: 'created_at.desc',
          limit: '5000'
        });
        const filtered = q
          ? rows.filter((u) => [u?.email, u?.display_name, u?.company_name, u?.firebase_uid].some((v) => String(v || '').toLowerCase().includes(q)))
          : rows;
        const paged = filtered.slice(offset, offset + limit);
        return res.status(200).json({
          users: paged,
          total: filtered.length,
          limit,
          offset
        });
      }

      if (action === 'admin_get_user_detail') {
        const uid = String(req.body?.uid || '').trim();
        if (!uid) return res.status(400).json({ error: 'uid is required' });
        const [users, reports, credits] = await Promise.all([
          fetchSupabaseRows(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, 'user_accounts', {
            firebase_uid: `eq.${uid}`,
            select: '*',
            limit: '1'
          }),
          fetchSupabaseRows(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, 'reports', {
            user_id: `eq.${uid}`,
            select: 'id,idea_name,target_country,status,error,created_at',
            order: 'created_at.desc',
            limit: '100'
          }),
          fetchSupabaseRows(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, 'credit_transactions', {
            firebase_uid: `eq.${uid}`,
            select: '*',
            order: 'created_at.desc',
            limit: '100'
          }).catch(() => [])
        ]);
        const user = users[0] || null;
        if (!user) return res.status(404).json({ error: 'User not found' });
        return res.status(200).json({ user, reports, credit_transactions: credits });
      }

      if (action === 'admin_update_user_credits') {
        const uid = String(req.body?.uid || '').trim();
        const delta = Number(req.body?.delta || 0);
        const reason = String(req.body?.reason || 'admin_adjustment').trim().slice(0, 200);
        if (!uid) return res.status(400).json({ error: 'uid is required' });
        if (!Number.isFinite(delta) || delta === 0) return res.status(400).json({ error: 'delta must be a non-zero number' });

        const users = await fetchSupabaseRows(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, 'user_accounts', {
          firebase_uid: `eq.${uid}`,
          select: '*',
          limit: '1'
        });
        const user = users[0];
        if (!user) return res.status(404).json({ error: 'User not found' });
        const nextBalance = Math.max(0, Number(user?.credits_balance || 0) + delta);

        const updateResp = await fetch(`${SUPABASE_URL.replace(/\/+$/, '')}/rest/v1/user_accounts?firebase_uid=eq.${encodeURIComponent(uid)}&select=*`, {
          method: 'PATCH',
          headers: {
            ...supabaseHeaders(SUPABASE_SERVICE_ROLE_KEY, 'return=representation')
          },
          body: JSON.stringify({
            credits_balance: nextBalance,
            updated_at: new Date().toISOString()
          })
        });
        const updatePayload = await parseJsonSafe(updateResp);
        if (!updateResp.ok) {
          return res.status(500).json({ error: updatePayload?.message || updatePayload?.error || 'Failed to update credits' });
        }

        await fetch(`${SUPABASE_URL.replace(/\/+$/, '')}/rest/v1/credit_transactions`, {
          method: 'POST',
          headers: {
            ...supabaseHeaders(SUPABASE_SERVICE_ROLE_KEY)
          },
          body: JSON.stringify({
            firebase_uid: uid,
            type: 'admin_adjustment',
            credits_delta: delta,
            metadata: {
              reason,
              admin_email: auth?.email || '',
              previous_balance: Number(user?.credits_balance || 0),
              next_balance: nextBalance
            }
          })
        }).catch(() => null);

        return res.status(200).json({
          ok: true,
          user: Array.isArray(updatePayload) ? updatePayload[0] : updatePayload
        });
      }

      if (action === 'admin_delete_user') {
        const uid = String(req.body?.uid || '').trim();
        if (!uid) return res.status(400).json({ error: 'uid is required' });

        // Verify user exists
        const users = await fetchSupabaseRows(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, 'user_accounts', {
          firebase_uid: `eq.${uid}`,
          select: 'firebase_uid,email,display_name',
          limit: '1'
        });
        const user = users[0];
        if (!user) return res.status(404).json({ error: 'User not found' });

        try {
          await deleteFirebaseAuthUser(uid);
        } catch (err) {
          return res.status(500).json({
            error: 'Failed to delete Firebase auth user',
            details: err?.message || err?.code || 'Unknown Firebase Auth error'
          });
        }

        // Delete user's reports
        await fetch(`${SUPABASE_URL.replace(/\/+$/, '')}/rest/v1/reports?user_id=eq.${encodeURIComponent(uid)}`, {
          method: 'DELETE',
          headers: supabaseHeaders(SUPABASE_SERVICE_ROLE_KEY)
        }).catch(() => null);

        // Delete user's credit transactions
        await fetch(`${SUPABASE_URL.replace(/\/+$/, '')}/rest/v1/credit_transactions?firebase_uid=eq.${encodeURIComponent(uid)}`, {
          method: 'DELETE',
          headers: supabaseHeaders(SUPABASE_SERVICE_ROLE_KEY)
        }).catch(() => null);

        // Delete user's chat messages
        await fetch(`${SUPABASE_URL.replace(/\/+$/, '')}/rest/v1/report_chat_messages?user_id=eq.${encodeURIComponent(uid)}`, {
          method: 'DELETE',
          headers: supabaseHeaders(SUPABASE_SERVICE_ROLE_KEY)
        }).catch(() => null);

        // Delete user's checkout sessions
        await fetch(`${SUPABASE_URL.replace(/\/+$/, '')}/rest/v1/stripe_checkout_sessions?firebase_uid=eq.${encodeURIComponent(uid)}`, {
          method: 'DELETE',
          headers: supabaseHeaders(SUPABASE_SERVICE_ROLE_KEY)
        }).catch(() => null);

        // Finally delete the user account itself
        const deleteResp = await fetch(`${SUPABASE_URL.replace(/\/+$/, '')}/rest/v1/user_accounts?firebase_uid=eq.${encodeURIComponent(uid)}`, {
          method: 'DELETE',
          headers: supabaseHeaders(SUPABASE_SERVICE_ROLE_KEY)
        });
        const deletePayload = await parseJsonSafe(deleteResp);
        if (!deleteResp.ok) {
          return res.status(500).json({
            error: 'Failed to delete user',
            details: deletePayload?.message || deletePayload?.error || `supabase_${deleteResp.status}`
          });
        }

        return res.status(200).json({
          ok: true,
          deleted_user: {
            firebase_uid: user.firebase_uid,
            email: user.email,
            display_name: user.display_name
          }
        });
      }

      if (action === 'admin_list_preview_users') {
        const q = String(req.body?.query || '').trim().toLowerCase();
        const from = String(req.body?.from || '').trim();
        const to = String(req.body?.to || '').trim();
        const limitRaw = Number(req.body?.limit ?? 100);
        const offsetRaw = Number(req.body?.offset ?? 0);
        const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(200, Math.floor(limitRaw))) : 100;
        const offset = Number.isFinite(offsetRaw) ? Math.max(0, Math.floor(offsetRaw)) : 0;

        const [reports, users] = await Promise.all([
          fetchSupabaseRows(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, 'reports', {
            select: 'id,user_id,idea_name,target_country,status,error,created_at,input,merged_json',
            order: 'created_at.desc',
            limit: '5000'
          }),
          fetchSupabaseRows(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, 'user_accounts', {
            select: 'firebase_uid,email,display_name,credits_balance,total_credits_purchased,total_credits_used,onboarding_credits_granted,onboarding_credits_remaining,created_at',
            limit: '5000'
          })
        ]);

        const userById = new Map(users.map((u) => [String(u?.firebase_uid || ''), u]));

        // A user is eligible while at least one specifically granted onboarding
        // credit remains. This avoids treating purchased credits as free credits.
        const reportsByUser = new Map();
        reports
          .forEach((r) => {
            const uid = String(r?.user_id || '').trim();
            if (!uid) return;
            if (!reportsByUser.has(uid)) reportsByUser.set(uid, []);
            reportsByUser.get(uid).push(r);
          });

        let rows = [];
        for (const user of users) {
          const uid = String(user?.firebase_uid || '').trim();
          if (!uid || Number(user?.onboarding_credits_remaining || 0) <= 0) continue;
          if (!user?.email) continue;
          const userReports = reportsByUser.get(uid) || [];

          const latestReport = [...userReports].sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))[0];
          const input = latestReport?.input || {};
          
          rows.push({
            firebase_uid: uid,
            email: user.email,
            display_name: user.display_name || '',
            created_at: user.created_at || '',
            onboarding_credits_remaining: Number(user.onboarding_credits_remaining || 0),
            preview_count: userReports.length,
            latest_preview_at: latestReport?.created_at || user.created_at || '',
            latest_idea_name: latestReport?.idea_name || input?.idea_name || '',
            latest_product_idea: input?.product_idea || '',
            latest_target_country: latestReport?.target_country || input?.target_country || '',
            latest_preview_id: latestReport?.id || ''
          });
        }

        if (q) {
          rows = rows.filter((r) =>
            [r?.email, r?.display_name, r?.latest_idea_name, r?.latest_target_country].some((v) =>
              String(v || '').toLowerCase().includes(q)
            )
          );
        }
        if (from) rows = rows.filter((r) => new Date(r?.latest_preview_at || 0).getTime() >= new Date(from).getTime());
        if (to) rows = rows.filter((r) => new Date(r?.latest_preview_at || 0).getTime() <= new Date(to).getTime());

        // Surface users with the most free credits, then the most recent activity.
        rows.sort((a, b) => String(b.latest_preview_at || '').localeCompare(String(a.latest_preview_at || '')));

        const paged = rows.slice(offset, offset + limit);
        return res.status(200).json({ users: paged, total: rows.length, limit, offset });
      }

      if (action === 'admin_list_previews') {
        const q = String(req.body?.query || '').trim().toLowerCase();
        const from = String(req.body?.from || '').trim();
        const to = String(req.body?.to || '').trim();
        const limitRaw = Number(req.body?.limit ?? 50);
        const offsetRaw = Number(req.body?.offset ?? 0);
        const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(200, Math.floor(limitRaw))) : 50;
        const offset = Number.isFinite(offsetRaw) ? Math.max(0, Math.floor(offsetRaw)) : 0;

        const [reports, users] = await Promise.all([
          fetchSupabaseRows(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, 'reports', {
            select: 'id,user_id,idea_name,target_country,status,error,created_at,input,merged_json',
            order: 'created_at.desc',
            limit: '5000'
          }),
          fetchSupabaseRows(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, 'user_accounts', {
            select: 'firebase_uid,email,display_name',
            limit: '5000'
          })
        ]);
        const userById = new Map(users.map((u) => [String(u?.firebase_uid || ''), u]));
        let rows = reports
          .filter((r) => r?.is_preview === true || String(r?.status || '').toLowerCase() === 'preview')
          .map((r) => ({
            ...r,
            user_email: userById.get(String(r?.user_id || ''))?.email || '',
            user_name: userById.get(String(r?.user_id || ''))?.display_name || ''
          }));
        if (q) {
          rows = rows.filter((r) =>
            [r?.idea_name, r?.target_country, r?.user_email, r?.user_name, r?.status].some((v) =>
              String(v || '').toLowerCase().includes(q)
            )
          );
        }
        if (from) rows = rows.filter((r) => new Date(r?.created_at || 0).getTime() >= new Date(from).getTime());
        if (to) rows = rows.filter((r) => new Date(r?.created_at || 0).getTime() <= new Date(to).getTime());
        const paged = rows.slice(offset, offset + limit);
        return res.status(200).json({ reports: paged, total: rows.length, limit, offset });
      }

      if (action === 'admin_list_reports') {
        const q = String(req.body?.query || '').trim().toLowerCase();
        const statusFilter = String(req.body?.status || '').trim().toLowerCase();
        const from = String(req.body?.from || '').trim();
        const to = String(req.body?.to || '').trim();
        const limitRaw = Number(req.body?.limit ?? 50);
        const offsetRaw = Number(req.body?.offset ?? 0);
        const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(200, Math.floor(limitRaw))) : 50;
        const offset = Number.isFinite(offsetRaw) ? Math.max(0, Math.floor(offsetRaw)) : 0;

        const [reports, users] = await Promise.all([
          fetchSupabaseRows(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, 'reports', {
            select: 'id,user_id,idea_name,target_country,status,error,created_at,input,merged_json',
            order: 'created_at.desc',
            limit: '5000'
          }),
          fetchSupabaseRows(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, 'user_accounts', {
            select: 'firebase_uid,email,display_name',
            limit: '5000'
          })
        ]);
        const userById = new Map(users.map((u) => [String(u?.firebase_uid || ''), u]));
        let rows = reports.map((r) => ({
          ...r,
          user_email: userById.get(String(r?.user_id || ''))?.email || '',
          user_name: userById.get(String(r?.user_id || ''))?.display_name || ''
        }));
        if (q) {
          rows = rows.filter((r) =>
            [r?.idea_name, r?.target_country, r?.user_email, r?.user_name, r?.status].some((v) =>
              String(v || '').toLowerCase().includes(q)
            )
          );
        }
        if (statusFilter) rows = rows.filter((r) => String(r?.status || '').toLowerCase() === statusFilter);
        if (from) rows = rows.filter((r) => new Date(r?.created_at || 0).getTime() >= new Date(from).getTime());
        if (to) rows = rows.filter((r) => new Date(r?.created_at || 0).getTime() <= new Date(to).getTime());
        const paged = rows.slice(offset, offset + limit);
        return res.status(200).json({ reports: paged, total: rows.length, limit, offset });
      }

      if (action === 'admin_list_contact_submissions') {
        const q = String(req.body?.query || '').trim().toLowerCase();
        const limitRaw = Number(req.body?.limit ?? 50);
        const offsetRaw = Number(req.body?.offset ?? 0);
        const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(200, Math.floor(limitRaw))) : 50;
        const offset = Number.isFinite(offsetRaw) ? Math.max(0, Math.floor(offsetRaw)) : 0;

        const contactSelect = 'id,full_name,email,company,message,status,page_url,user_agent,created_at';
        const submissions = await fetchSupabaseRowsWithFallback(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, 'contact_submissions', {
          select: `${contactSelect},internal_notes,assigned_to,follow_up_on`,
          order: 'created_at.desc',
          limit: '5000'
        }, {
          select: contactSelect,
          order: 'created_at.desc',
          limit: '5000'
        });
        const rows = q
          ? submissions.filter((item) =>
            [item?.full_name, item?.email, item?.company, item?.message, item?.status].some((value) =>
              String(value || '').toLowerCase().includes(q)
            )
          )
          : submissions;
        const paged = rows.slice(offset, offset + limit);
        return res.status(200).json({ submissions: paged, total: rows.length, limit, offset });
      }

      if (action === 'admin_get_report_detail') {
        const reportId = String(req.body?.report_id || '').trim();
        if (!reportId) return res.status(400).json({ error: 'report_id is required' });
        const rows = await fetchSupabaseRows(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, 'reports', {
          id: `eq.${reportId}`,
          select: '*',
          limit: '1'
        });
        const report = rows[0] || null;
        if (!report) return res.status(404).json({ error: 'Report not found' });
        return res.status(200).json({ report });
      }

      if (action === 'admin_analytics') {
        const [reports, users, credits, checkouts, contacts, webhookEvents, emailSends, emailEvents] = await Promise.all([
          fetchSupabaseRowsWithFallback(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, 'reports', {
            select: 'id,user_id,idea_name,target_country,created_at,status,error,input,merged_json',
            order: 'created_at.desc',
            limit: '5000'
          }, {
            select: '*',
            order: 'created_at.desc',
            limit: '5000'
          }),
          fetchSupabaseRowsWithFallback(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, 'user_accounts', {
            select: 'firebase_uid,email,display_name,created_at,updated_at,credits_balance,total_credits_purchased,total_credits_used,last_plan_key,last_plan_name,last_purchase_at',
            order: 'created_at.desc',
            limit: '5000'
          }, {
            select: '*',
            order: 'created_at.desc',
            limit: '5000'
          }),
          fetchSupabaseRowsWithFallback(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, 'credit_transactions', {
            select: 'id,firebase_uid,type,credits_delta,balance_after,source,stripe_session_id,report_id,metadata,created_at',
            order: 'created_at.desc',
            limit: '5000'
          }, {
            select: '*',
            order: 'created_at.desc',
            limit: '5000'
          }).catch(() => []),
          fetchSupabaseRowsWithFallback(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, 'stripe_checkout_sessions', {
            select: 'id,plan_key,plan_name,amount_cents,credits,currency,paid_at,credited_at,created_at,status,payment_status,firebase_uid,raw_session',
            order: 'created_at.desc',
            limit: '2000'
          }, {
            select: '*',
            order: 'created_at.desc',
            limit: '2000'
          }).catch(() => []),
          fetchSupabaseRowsWithFallback(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, 'contact_submissions', {
            select: 'id,full_name,email,company,message,status,page_url,user_agent,created_at',
            order: 'created_at.desc',
            limit: '5000'
          }, {
            select: '*',
            order: 'created_at.desc',
            limit: '5000'
          }).catch(() => []),
          fetchSupabaseRowsWithFallback(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, 'stripe_webhook_events', {
            select: 'id,error,event_type,created_at,status',
            order: 'created_at.desc',
            limit: '2000'
          }, {
            select: '*',
            order: 'created_at.desc',
            limit: '2000'
          }).catch(() => []),
          fetchSupabaseRowsWithFallback(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, 'reengagement_email_sends', {
            select: '*',
            order: 'created_at.desc',
            limit: '5000'
          }).catch(() => []),
          fetchSupabaseRowsWithFallback(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, 'reengagement_email_events', {
            select: '*',
            order: 'created_at.desc',
            limit: '10000'
          }).catch(() => [])
        ]);
        const payload = buildAdminAnalyticsPayload({ users, reports, credits, checkouts, contacts, webhookEvents, emailSends, emailEvents });
        return res.status(200).json({
          ...payload,
          summary: {
            daily_reports: payload.trends.reports_by_day.length ? Number(payload.trends.reports_by_day[payload.trends.reports_by_day.length - 1].value || 0) : 0,
            weekly_reports: payload.trends.reports_by_day.slice(-7).reduce((sum, d) => sum + Number(d.value || 0), 0),
            monthly_reports: payload.trends.reports_by_day.slice(-30).reduce((sum, d) => sum + Number(d.value || 0), 0),
            total_reports: payload.metrics.total_reports,
            total_users: payload.metrics.total_users,
            total_revenue_cents: payload.metrics.total_revenue_cents
          },
          charts: {
            usage_by_day: payload.trends.reports_by_day,
            users_by_day: payload.trends.users_by_day,
            revenue_by_day: payload.trends.revenue_by_day,
            credits_used_by_day: payload.trends.credits_used_by_day,
            contacts_by_day: payload.trends.contacts_by_day,
            errors_by_day: payload.trends.errors_by_day
          }
        });
      }

      if (action === 'admin_list_errors') {
        const [reports, webhooks] = await Promise.all([
          fetchSupabaseRows(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, 'reports', {
            select: 'id,user_id,error,status,created_at',
            order: 'created_at.desc',
            limit: '1000'
          }),
          fetchSupabaseRows(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, 'stripe_webhook_events', {
            select: 'id,error,event_type,created_at,status',
            order: 'created_at.desc',
            limit: '1000'
          }).catch(() => [])
        ]);
        const reportErrors = reports
          .filter((r) => String(r?.error || '').trim() || reportStatus(r).toLowerCase() === 'failed')
          .map((r) => ({
            source: 'report',
            id: String(r?.id || ''),
            message: String(r?.error || '') || 'Report marked as failed',
            severity: String(r?.status || '').toLowerCase() === 'failed' ? 'critical' : 'warning',
            user_id: String(r?.user_id || ''),
            route: '/simulation',
            created_at: r?.created_at || null,
            resolved: false
          }));
        const webhookErrors = webhooks
          .filter((w) => String(w?.error || '').trim() || String(w?.status || '').toLowerCase() === 'failed')
          .map((w) => ({
            source: 'webhook',
            id: String(w?.id || ''),
            message: String(w?.error || '') || 'Webhook marked as failed',
            severity: 'warning',
            user_id: '',
            route: '/api/stripe-webhook',
            created_at: w?.created_at || null,
            resolved: false
          }));
        const errors = [...reportErrors, ...webhookErrors]
          .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
        return res.status(200).json({ errors });
      }

      // ---- AI agent quote requests (table: agent_requests, see sql/agent_requests.sql) ----
      if (action === 'admin_list_agent_requests') {
        const q = String(req.body?.query || '').trim().toLowerCase();
        const statusFilter = String(req.body?.status || '').trim().toLowerCase();
        const limitRaw = Number(req.body?.limit ?? 50);
        const offsetRaw = Number(req.body?.offset ?? 0);
        const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(200, Math.floor(limitRaw))) : 50;
        const offset = Number.isFinite(offsetRaw) ? Math.max(0, Math.floor(offsetRaw)) : 0;

        const leadSelect = 'id,full_name,email,company,website,phone,industry,agents,tools_used,needs,timeline,budget_range,source_agent,page_url,status,internal_notes,created_at,updated_at';
        const all = await fetchSupabaseRowsWithFallback(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, 'agent_requests', {
          select: `${leadSelect},assigned_to,follow_up_on`,
          order: 'created_at.desc',
          limit: '5000'
        }, {
          select: leadSelect,
          order: 'created_at.desc',
          limit: '5000'
        });
        const counts = all.reduce((acc, item) => {
          const key = String(item?.status || 'new');
          acc[key] = (acc[key] || 0) + 1;
          return acc;
        }, {});
        const rows = all.filter((item) => {
          if (statusFilter && String(item?.status || '').toLowerCase() !== statusFilter) return false;
          if (req.body?.mine && String(item?.assigned_to || '').toLowerCase() !== String(auth?.email || '').toLowerCase()) return false;
          if (!q) return true;
          return [item?.full_name, item?.email, item?.company, item?.industry, item?.needs, item?.tools_used, item?.assigned_to, ...(Array.isArray(item?.agents) ? item.agents : [])]
            .some((value) => String(value || '').toLowerCase().includes(q));
        });
        const paged = rows.slice(offset, offset + limit);
        return res.status(200).json({ requests: paged, total: rows.length, all_total: all.length, counts, limit, offset });
      }

      if (action === 'admin_update_agent_request') {
        const id = String(req.body?.id || '').trim();
        if (!id) return res.status(400).json({ error: 'id is required' });
        const allowed = ['new', 'contacted', 'call_booked', 'quoted', 'won', 'lost', 'archived'];
        const patch = { updated_at: new Date().toISOString() };
        if (req.body?.status !== undefined) {
          const status = String(req.body.status || '').trim();
          if (!allowed.includes(status)) return res.status(400).json({ error: `status must be one of: ${allowed.join(', ')}` });
          patch.status = status;
        }
        if (req.body?.internal_notes !== undefined) {
          patch.internal_notes = String(req.body.internal_notes || '').slice(0, 5000) || null;
        }
        Object.assign(patch, leadFollowUpPatch(req.body));
        const resp = await fetch(`${SUPABASE_URL.replace(/\/+$/, '')}/rest/v1/agent_requests?id=eq.${encodeURIComponent(id)}`, {
          method: 'PATCH',
          headers: { ...supabaseHeaders(SUPABASE_SERVICE_ROLE_KEY, 'return=representation') },
          body: JSON.stringify(patch)
        });
        const payload = await parseJsonSafe(resp);
        if (!resp.ok) return res.status(500).json({ error: payload?.message || payload?.error || 'Failed to update agent request' });
        return res.status(200).json({ ok: true, request: Array.isArray(payload) ? payload[0] : payload });
      }

      // ---- Contact message status (new / replied / archived) ----
      if (action === 'admin_update_contact_status') {
        const id = String(req.body?.id || '').trim();
        const status = String(req.body?.status || '').trim();
        const allowed = ['new', 'replied', 'archived'];
        if (!id) return res.status(400).json({ error: 'id is required' });
        if (!allowed.includes(status)) return res.status(400).json({ error: `status must be one of: ${allowed.join(', ')}` });
        const resp = await fetch(`${SUPABASE_URL.replace(/\/+$/, '')}/rest/v1/contact_submissions?id=eq.${encodeURIComponent(id)}`, {
          method: 'PATCH',
          headers: { ...supabaseHeaders(SUPABASE_SERVICE_ROLE_KEY, 'return=representation') },
          body: JSON.stringify({ status })
        });
        const payload = await parseJsonSafe(resp);
        if (!resp.ok) return res.status(500).json({ error: payload?.message || payload?.error || 'Failed to update contact status' });
        return res.status(200).json({ ok: true, submission: Array.isArray(payload) ? payload[0] : payload });
      }

      // ---- Contact message: status, notes, owner and follow-up date ----
      if (action === 'admin_update_contact') {
        const id = String(req.body?.id || '').trim();
        if (!id) return res.status(400).json({ error: 'id is required' });
        const patch = {};
        if (req.body?.status !== undefined) {
          const status = String(req.body.status || '').trim();
          if (!['new', 'replied', 'archived'].includes(status)) return res.status(400).json({ error: 'status must be one of: new, replied, archived' });
          patch.status = status;
        }
        if (req.body?.internal_notes !== undefined) patch.internal_notes = String(req.body.internal_notes || '').slice(0, 5000) || null;
        Object.assign(patch, leadFollowUpPatch(req.body));
        if (!Object.keys(patch).length) return res.status(400).json({ error: 'Nothing to change' });
        const resp = await fetch(`${SUPABASE_URL.replace(/\/+$/, '')}/rest/v1/contact_submissions?id=eq.${encodeURIComponent(id)}`, {
          method: 'PATCH',
          headers: { ...supabaseHeaders(SUPABASE_SERVICE_ROLE_KEY, 'return=representation') },
          body: JSON.stringify(patch)
        });
        const payload = await parseJsonSafe(resp);
        if (!resp.ok) return res.status(500).json({ error: payload?.message || payload?.error || 'Failed to update message' });
        return res.status(200).json({ ok: true, submission: Array.isArray(payload) ? payload[0] : payload });
      }

      // ---- Follow-ups due today or earlier (agent requests + contact messages) ----
      if (action === 'admin_followups_due') {
        const today = new Date().toISOString().slice(0, 10);
        const mine = Boolean(req.body?.mine);
        const me = String(auth?.email || '').toLowerCase();
        try {
          const [leadRows, contactRows] = await Promise.all([
            fetchSupabaseRows(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, 'agent_requests', {
              select: 'id,full_name,email,company,status,assigned_to,follow_up_on',
              follow_up_on: `lte.${today}`,
              status: 'not.in.(won,lost,archived)',
              order: 'follow_up_on.asc',
              limit: '200'
            }),
            fetchSupabaseRows(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, 'contact_submissions', {
              select: 'id,full_name,email,company,status,assigned_to,follow_up_on',
              follow_up_on: `lte.${today}`,
              status: 'neq.archived',
              order: 'follow_up_on.asc',
              limit: '200'
            })
          ]);
          const items = [
            ...leadRows.map((r) => ({ ...r, kind: 'agent_request' })),
            ...contactRows.map((r) => ({ ...r, kind: 'contact' }))
          ].filter((r) => !mine || String(r.assigned_to || '').toLowerCase() === me)
            .sort((a, b) => String(a.follow_up_on).localeCompare(String(b.follow_up_on)));
          return res.status(200).json({ followups: items, today });
        } catch (err) {
          return res.status(200).json({ followups: [], today, unavailable: true, details: err?.message || '' });
        }
      }

      if (action === 'admin_resolve_error') {
        const source = String(req.body?.source || '').trim();
        const id = String(req.body?.id || '').trim();
        if (!source || !id) return res.status(400).json({ error: 'source and id are required' });

        if (source === 'report') {
          const resp = await fetch(`${SUPABASE_URL.replace(/\/+$/, '')}/rest/v1/reports?id=eq.${encodeURIComponent(id)}&select=id,error,status`, {
            method: 'PATCH',
            headers: {
              ...supabaseHeaders(SUPABASE_SERVICE_ROLE_KEY, 'return=representation')
            },
            body: JSON.stringify({
              error: null,
              updated_at: new Date().toISOString()
            })
          });
          const payload = await parseJsonSafe(resp);
          if (!resp.ok) return res.status(500).json({ error: payload?.message || payload?.error || 'Failed to resolve report error' });
          return res.status(200).json({ ok: true, row: Array.isArray(payload) ? payload[0] : payload });
        }

        return res.status(400).json({ error: 'Unsupported error source' });
      }
    }

    return res.status(400).json({ error: `Unknown action: ${String(action).slice(0, 80)}` });
  } catch (err) {
    // Ensure CORS headers are present even in unexpected error paths.
    setCors(res, 'GET, POST, OPTIONS');
    logError('Supabase proxy error:', err);
    return res.status(500).json({ error: 'Supabase proxy error', details: err?.message || 'Unknown error' });
  }
}

module.exports = handler;
module.exports.config = { runtime: 'nodejs' };
