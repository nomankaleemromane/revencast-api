'use strict';

/*
 * Staff, roles and permissions for the admin dashboard.
 * Every admin action (supabase-proxy admin_*, welcome-email tools, team inbox) asks getStaffContext()
 * who the caller is and checks one permission. Tables: sql/staff_and_mail.sql in the website repo.
 */

const { db, DbError, isUuid } = require('./_email-db.js');

// The owner can never be locked out, even if the staff table is edited by mistake.
const OWNER_EMAILS = new Set(['nomanromane@gmail.com']);
// Used only until sql/staff_and_mail.sql has been run, so the admin keeps working during the switch.
const LEGACY_ADMIN_EMAILS = new Set(['nomanromane@gmail.com', 'armaan2004ahmed@gmail.com']);

const PERMISSIONS = [
  { id: 'overview', label: 'Overview and analytics' },
  { id: 'leads', label: 'Leads and messages' },
  { id: 'customers_view', label: 'See customers and credits' },
  { id: 'customers_edit', label: 'Change credits and delete customers' },
  { id: 'reports', label: 'Reports and previews' },
  { id: 'email_marketing', label: 'Email marketing (templates, campaigns, contacts)' },
  { id: 'inbox_own', label: 'Inbox: own addresses' },
  { id: 'inbox_all', label: 'Inbox: every address' },
  { id: 'mail_addresses', label: 'Create and edit email addresses' },
  { id: 'staff_manage', label: 'Manage staff and roles' },
  { id: 'issues', label: 'Issues' },
];
const PERMISSION_IDS = new Set(PERMISSIONS.map((p) => p.id));
const ALL_PERMISSIONS = PERMISSIONS.map((p) => p.id);

// supabase-proxy admin_* actions -> permission. Anything not listed is owner-only.
const ADMIN_ACTION_PERMISSIONS = {
  admin_overview: 'overview',
  admin_analytics: 'overview',
  admin_list_agent_requests: 'leads',
  admin_update_agent_request: 'leads',
  admin_list_contact_submissions: 'leads',
  admin_update_contact_status: 'leads',
  admin_update_contact: 'leads',
  admin_followups_due: 'leads',
  admin_list_users: 'customers_view',
  admin_get_user_detail: 'customers_view',
  admin_list_preview_users: 'customers_view',
  admin_update_user_credits: 'customers_edit',
  admin_delete_user: 'customers_edit',
  admin_list_reports: 'reports',
  admin_list_previews: 'reports',
  admin_get_report_detail: 'reports',
  admin_list_errors: 'issues',
  admin_resolve_error: 'issues',
};

const isMissingTable = (err) => {
  const code = String(err?.code || '');
  return code === '42P01' || code === 'PGRST205' || /does not exist|could not find the table/i.test(String(err?.message || ''));
};

const normEmail = (value) => String(value || '').trim().toLowerCase();
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LOCAL_RE = /^([a-z0-9]|[a-z0-9][a-z0-9._-]{0,62}[a-z0-9])$/;

function fail(message, status = 400) {
  return new DbError(message, status);
}

function emailVerified(auth) {
  const decoded = auth?.decoded || {};
  if (decoded.email_verified === true) return true;
  // Google sign-ins always carry a checked address.
  return String(decoded.firebase?.sign_in_provider || '') === 'google.com';
}

function ownerContext(email, extra = {}) {
  return { isStaff: true, email, role: { id: 'owner', name: 'Owner' }, permissions: ALL_PERMISSIONS.slice(), addresses: [], isOwner: true, ...extra };
}

/** Who is calling, and what may they do. Never throws for "not staff": returns { isStaff: false }. */
async function getStaffContext(auth) {
  const email = normEmail(auth?.email);
  if (!email || auth?.mode !== 'bearer' || !emailVerified(auth)) return { isStaff: false, email, permissions: [] };

  let member = null;
  let role = null;
  try {
    const { data } = await db('GET', 'staff_members', { query: { select: '*', email: `eq.${email}`, limit: 1 } });
    member = Array.isArray(data) ? data[0] || null : null;
    if (member) {
      const roles = await db('GET', 'staff_roles', { query: { select: '*', id: `eq.${member.role_id}`, limit: 1 } });
      role = Array.isArray(roles.data) ? roles.data[0] || null : null;
    }
  } catch (err) {
    if (isMissingTable(err)) {
      return LEGACY_ADMIN_EMAILS.has(email) ? ownerContext(email, { setupNeeded: true }) : { isStaff: false, email, permissions: [] };
    }
    throw err;
  }

  if (OWNER_EMAILS.has(email)) {
    return ownerContext(email, { member, addresses: Array.isArray(member?.addresses) ? member.addresses : [] });
  }
  if (!member || !member.is_active || !role) return { isStaff: false, email, permissions: [] };

  return {
    isStaff: true,
    email,
    member,
    role: { id: role.id, name: role.name },
    permissions: (Array.isArray(role.permissions) ? role.permissions : []).filter((p) => PERMISSION_IDS.has(p)),
    addresses: Array.isArray(member.addresses) ? member.addresses : [],
    isOwner: false,
  };
}

const can = (ctx, permission) => Boolean(ctx?.isStaff && ctx.permissions.includes(permission));

function requirePermission(ctx, permission) {
  if (!ctx?.isStaff) throw fail('Forbidden', 403);
  if (permission && !can(ctx, permission)) throw fail('You do not have access to this', 403);
}

/** Permission needed for a supabase-proxy admin_* action; null means owner only. */
const permissionForAdminAction = (action) => ADMIN_ACTION_PERMISSIONS[action] || null;

async function audit(ctx, action, target, details) {
  try {
    await db('POST', 'staff_audit_log', {
      body: { actor_email: ctx.email, action, target: target ? String(target).slice(0, 200) : null, details: details || null },
      prefer: 'return=minimal',
    });
  } catch { /* the log never blocks the change itself */ }
}

/* ---------- Actions ---------- */

function cleanPermissions(list) {
  return [...new Set((Array.isArray(list) ? list : []).map(String).filter((p) => PERMISSION_IDS.has(p)))];
}

function cleanAddresses(list) {
  return [...new Set((Array.isArray(list) ? list : []).map((a) => String(a || '').trim().toLowerCase().split('@')[0]).filter((a) => LOCAL_RE.test(a)))].slice(0, 50);
}

function publicMe(ctx) {
  return {
    email: ctx.email,
    display_name: ctx.member?.display_name || '',
    role: ctx.role,
    permissions: ctx.permissions,
    addresses: ctx.addresses,
    is_owner: Boolean(ctx.isOwner),
    setup_needed: Boolean(ctx.setupNeeded),
  };
}

async function listAll() {
  const [members, roles] = await Promise.all([
    db('GET', 'staff_members', { query: { select: 'id,email,display_name,role_id,addresses,is_active,firebase_uid,created_at,updated_at', order: 'created_at.asc' } }),
    db('GET', 'staff_roles', { query: { select: '*', order: 'created_at.asc' } }),
  ]);
  return { staff: members.data || [], roles: roles.data || [] };
}

async function setFirebasePassword(firebase, email, password, displayName, existingUid) {
  if (!password) return existingUid || null;
  if (String(password).length < 8) throw fail('Password must be at least 8 characters');
  const auth = firebase.getFirebaseAuthClient();
  let uid = existingUid || null;
  if (!uid) {
    try { uid = (await auth.getUserByEmail(email)).uid; } catch (err) { if (err?.code !== 'auth/user-not-found') throw err; }
  }
  if (uid) {
    await auth.updateUser(uid, { password: String(password), emailVerified: true });
  } else {
    uid = (await auth.createUser({ email, password: String(password), displayName: displayName || undefined, emailVerified: true })).uid;
  }
  return uid;
}

const ACTIONS = {
  // Anyone signed in may ask; non-staff get { staff: null }.
  staff_me: { permission: null, open: true, run: async (body, ctx) => ({ staff: ctx.isStaff ? publicMe(ctx) : null, permissions_catalog: PERMISSIONS }) },

  // Names and emails of active staff, for picking a lead owner. Any staff member may ask.
  staff_directory: {
    permission: null,
    run: async () => {
      const { data } = await db('GET', 'staff_members', { query: { select: 'email,display_name', is_active: 'eq.true', order: 'display_name.asc' } }).catch((err) => {
        if (isMissingTable(err)) return { data: [] };
        throw err;
      });
      return { people: data || [] };
    },
  },

  staff_list: {
    permission: 'staff_manage',
    run: async () => ({ ...(await listAll()), permissions_catalog: PERMISSIONS }),
  },

  staff_save: {
    permission: 'staff_manage',
    run: async (body, ctx, deps) => {
      const id = String(body.id || '').trim();
      const email = normEmail(body.email);
      const roleId = String(body.role_id || '').trim();
      if (!id && !EMAIL_RE.test(email)) throw fail('A valid email is required');
      if (!roleId) throw fail('Pick a role');
      const roles = await db('GET', 'staff_roles', { query: { select: 'id', id: `eq.${roleId}` } });
      if (!roles.data?.length) throw fail('That role does not exist');

      let existing = null;
      if (id) {
        if (!isUuid(id)) throw fail('Invalid staff id');
        const found = await db('GET', 'staff_members', { query: { select: '*', id: `eq.${id}` } });
        existing = found.data?.[0] || null;
        if (!existing) throw fail('Staff member not found', 404);
      } else {
        const found = await db('GET', 'staff_members', { query: { select: '*', email: `eq.${email}` } });
        if (found.data?.length) throw fail('This email is already on the staff list');
      }
      const targetEmail = existing ? existing.email : email;
      if (OWNER_EMAILS.has(targetEmail) && roleId !== 'owner') throw fail('The owner keeps the Owner role');
      if (roleId === 'owner' && !ctx.isOwner) throw fail('Only the owner can give the Owner role', 403);
      if (existing?.role_id === 'owner' && !ctx.isOwner) throw fail('Only the owner can change another owner', 403);

      const displayName = String(body.display_name ?? existing?.display_name ?? '').trim().slice(0, 120) || null;
      const uid = await setFirebasePassword(deps.firebase, targetEmail, body.password, displayName, existing?.firebase_uid);
      const row = {
        display_name: displayName,
        role_id: roleId,
        addresses: body.addresses !== undefined ? cleanAddresses(body.addresses) : (existing?.addresses || []),
        is_active: body.is_active !== undefined ? Boolean(body.is_active) : (existing ? existing.is_active : true),
        firebase_uid: uid || existing?.firebase_uid || null,
        updated_at: new Date().toISOString(),
      };
      if (OWNER_EMAILS.has(targetEmail)) row.is_active = true;

      let saved;
      if (existing) {
        saved = await db('PATCH', 'staff_members', { query: { id: `eq.${existing.id}` }, body: row, prefer: 'return=representation' });
      } else {
        saved = await db('POST', 'staff_members', { body: { ...row, email, created_by: ctx.email }, prefer: 'return=representation' });
      }
      const member = Array.isArray(saved.data) ? saved.data[0] : saved.data;
      await audit(ctx, existing ? 'staff_updated' : 'staff_added', targetEmail, { role_id: roleId, addresses: row.addresses, is_active: row.is_active, password_set: Boolean(body.password) });

      // Switching someone off signs them out everywhere.
      if (existing && existing.is_active && !row.is_active && row.firebase_uid) {
        try { await deps.firebase.getFirebaseAuthClient().revokeRefreshTokens(row.firebase_uid); } catch { /* best effort */ }
      }
      return { member };
    },
  },

  staff_remove: {
    permission: 'staff_manage',
    run: async (body, ctx) => {
      const id = String(body.id || '').trim();
      if (!isUuid(id)) throw fail('Invalid staff id');
      const found = await db('GET', 'staff_members', { query: { select: '*', id: `eq.${id}` } });
      const member = found.data?.[0];
      if (!member) throw fail('Staff member not found', 404);
      if (OWNER_EMAILS.has(member.email)) throw fail('The owner cannot be removed');
      if (member.role_id === 'owner' && !ctx.isOwner) throw fail('Only the owner can remove another owner', 403);
      await db('DELETE', 'staff_members', { query: { id: `eq.${id}` } });
      await audit(ctx, 'staff_removed', member.email, { role_id: member.role_id });
      return { removed: true };
    },
  },

  role_save: {
    permission: 'staff_manage',
    run: async (body, ctx) => {
      const name = String(body.name || '').trim().slice(0, 60);
      if (!name) throw fail('Give the role a name');
      let id = String(body.id || '').trim();
      const permissions = cleanPermissions(body.permissions);
      if (id === 'owner') throw fail('The Owner role always has every permission');
      if (!id) {
        id = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || `role_${Date.now()}`;
        if (id.length < 2) id = `${id}_role`;
        const exists = await db('GET', 'staff_roles', { query: { select: 'id', id: `eq.${id}` } });
        if (exists.data?.length) throw fail('A role with this name already exists');
        const saved = await db('POST', 'staff_roles', { body: { id, name, permissions }, prefer: 'return=representation' });
        await audit(ctx, 'role_added', id, { name, permissions });
        return { role: saved.data?.[0] };
      }
      const saved = await db('PATCH', 'staff_roles', { query: { id: `eq.${id}` }, body: { name, permissions, updated_at: new Date().toISOString() }, prefer: 'return=representation' });
      if (!saved.data?.length) throw fail('Role not found', 404);
      await audit(ctx, 'role_updated', id, { name, permissions });
      return { role: saved.data[0] };
    },
  },

  role_delete: {
    permission: 'staff_manage',
    run: async (body, ctx) => {
      const id = String(body.id || '').trim();
      if (!id || id === 'owner') throw fail('This role cannot be deleted');
      const used = await db('GET', 'staff_members', { query: { select: 'id', role_id: `eq.${id}`, limit: 1 } });
      if (used.data?.length) throw fail('Move the people in this role to another role first');
      await db('DELETE', 'staff_roles', { query: { id: `eq.${id}` } });
      await audit(ctx, 'role_deleted', id);
      return { removed: true };
    },
  },

  staff_audit: {
    permission: 'staff_manage',
    run: async (body) => {
      const limit = Math.max(1, Math.min(200, Number(body.limit) || 100));
      const { data } = await db('GET', 'staff_audit_log', { query: { select: '*', order: 'created_at.desc', limit } });
      return { entries: data || [] };
    },
  },
};

module.exports = {
  PERMISSIONS,
  ALL_PERMISSIONS,
  ACTIONS,
  STAFF_ACTIONS: new Set(Object.keys(ACTIONS)),
  getStaffContext,
  can,
  requirePermission,
  permissionForAdminAction,
  audit,
  isMissingTable,
  cleanAddresses,
};
