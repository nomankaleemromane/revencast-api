// Server-side credit check for the paid AI and search endpoints.
//
// A report run gets a "run pass" from supabase-proxy (start_report_run uses one credit;
// claim_free_preview gives a small pass for the free preview). The browser sends the
// pass id in the X-Run-Id header, and each paid call uses one call from it. Report chat
// is allowed only on a full report the user owns, with a fixed number of calls per report.
// Trusted server-to-server calls (internal secret) skip the check.
//
// Database objects: sql/report_run_passes.sql in the website repo.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const REPORT_CHAT_CALL_LIMIT = 14;

function supabaseConfig() {
  const url = String(process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const key = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  return url && key ? { url, key } : null;
}

function headers(key) {
  return { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
}

async function callRpc(config, name, body) {
  const response = await fetch(`${config.url}/rest/v1/rpc/${name}`, {
    method: 'POST',
    headers: headers(config.key),
    body: JSON.stringify(body)
  });
  const text = await response.text().catch(() => '');
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = null;
  }
  if (!response.ok) {
    throw new Error(`rpc_${name}_${response.status}`);
  }
  return Array.isArray(payload) ? payload[0] : payload;
}

export function getRunId(req) {
  const raw = req.headers['x-run-id'] || req.headers['X-Run-Id'] || '';
  const value = String(Array.isArray(raw) ? raw[0] : raw).trim();
  return UUID_RE.test(value) ? value : '';
}

function deny(res, status, error, details) {
  res.status(status).json({ error, details });
  return false;
}

// Uses one call ('ai' or 'search') from the request's run pass.
// Returns true when the call may go ahead; otherwise it has already sent the response.
export async function useRunPassCall(req, res, auth, callKind) {
  if (auth?.mode === 'internal') return true;
  const uid = String(auth?.uid || '').trim();
  if (!uid) return deny(res, 401, 'Unauthorized');

  const runId = getRunId(req);
  if (!runId) {
    return deny(res, 402, 'run_required', 'Start a report run first. Each report run uses one credit.');
  }

  const config = supabaseConfig();
  if (!config) return deny(res, 500, 'credit_check_unavailable', 'The credit check is not configured on the server.');

  try {
    const outcome = await callRpc(config, 'use_run_pass_call', {
      p_run_id: runId,
      p_firebase_uid: uid,
      p_call_kind: callKind
    });
    if (!outcome?.ok) {
      return deny(res, 402, 'run_not_valid', 'This report run has ended or has no calls left. Please start a new run.');
    }
    return true;
  } catch (err) {
    console.error('Run pass check failed:', err?.message || err);
    return deny(res, 503, 'credit_check_unavailable', 'The credit check is not available right now. Please try again shortly.');
  }
}

// Allows one report chat call on a full report the user owns.
export async function useReportChatCall(auth, res, reportId) {
  if (auth?.mode === 'internal') return true;
  const uid = String(auth?.uid || '').trim();
  if (!uid) return deny(res, 401, 'Unauthorized');

  const rid = String(reportId || '').trim();
  if (!rid || rid.length > 120) {
    return deny(res, 400, 'report_required', 'The report chat needs the report it is about.');
  }

  const config = supabaseConfig();
  if (!config) return deny(res, 500, 'credit_check_unavailable', 'The credit check is not configured on the server.');

  try {
    const response = await fetch(
      `${config.url}/rest/v1/reports?id=eq.${encodeURIComponent(rid)}&select=id,user_id,is_preview,status`,
      { headers: headers(config.key) }
    );
    const rows = await response.json().catch(() => null);
    if (!response.ok) throw new Error(`report_lookup_${response.status}`);
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row || String(row.user_id || '') !== uid) {
      return deny(res, 404, 'report_not_found', 'Report not found.');
    }
    if (row.is_preview || String(row.status || '').toLowerCase() === 'preview') {
      return deny(res, 402, 'chat_not_available', 'The report chat is available on full reports.');
    }

    const outcome = await callRpc(config, 'use_report_chat_call', {
      p_firebase_uid: uid,
      p_report_id: rid,
      p_limit: REPORT_CHAT_CALL_LIMIT
    });
    if (!outcome?.ok) {
      return deny(res, 403, 'chat_limit_reached', 'Message limit reached for this report.');
    }
    return true;
  } catch (err) {
    console.error('Report chat check failed:', err?.message || err);
    return deny(res, 503, 'credit_check_unavailable', 'The credit check is not available right now. Please try again shortly.');
  }
}
