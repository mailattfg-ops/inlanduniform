const supabase = require('../config/supabase');

const EXTERNAL_ROLES = new Set([
  'entity',
  'student',
  'member',
  'customer',
  'school',
  'organisation',
  'organization',
  'client',
  'parent',
  'vendor',
  'supplier',
  'guest',
]);

function resolveHierarchyTier(role, designation, permissions = []) {
  const perms = Array.isArray(permissions) ? permissions : [];
  const text = `${role || ''} ${designation || ''}`.toLowerCase();

  if (
    perms.includes('all') ||
    perms.includes('manage_system') ||
    /\b(super\s*admin|superadmin|admin|administrator|ceo|director|managing\s*director)\b/.test(text)
  ) {
    return 4;
  }

  if (
    perms.includes('corporate_approver') ||
    perms.includes('submit_quotations_ops') ||
    /\b(operation|ops|general\s*manager|dept\s*head|department\s*head|head|corporate)\b/.test(text)
  ) {
    return 3;
  }

  if (
    perms.includes('branch_manager') ||
    perms.includes('manage_employees') ||
    /\b(branch\s*manager|manager|in-charge|incharge|supervisor|team\s*lead|coordinator|po\s*handler)\b/.test(text)
  ) {
    return 2;
  }

  return 1;
}

async function fetchStaffRecords() {
  let [profilesRes, employeesRes, branchUsersRes, branchesRes, rolesRes, orgUsersRes, memberUsersRes] = await Promise.all([
    supabase
      .from('user_profiles')
      .select('id, email, full_name, user_type_id, user_types(name, permissions)')
      .order('id'),
    supabase
      .from('employees')
      .select('id, user_id, email, full_name, designation, department, branch_id, temp_branch_id, status, reports_to_id, messaging_scope, messaging_allowed_roles, messaging_allowed_branches, messaging_allowed_users')
      .order('id'),
    supabase
      .from('branch_users')
      .select('id, name, email, role, branch_id, is_active, reports_to_id, messaging_scope, messaging_allowed_roles, messaging_allowed_branches, messaging_allowed_users')
      .order('id'),
    supabase
      .from('branches')
      .select('id, name, code, tier'),
    supabase
      .from('user_types')
      .select('name, permissions'),
    supabase
      .from('organizations')
      .select('user_id')
      .not('user_id', 'is', null),
    supabase
      .from('registry_members')
      .select('user_id')
      .not('user_id', 'is', null),
  ]);

  if (employeesRes.error && (String(employeesRes.error.message || '').includes('messaging_scope') || String(employeesRes.error.message || '').includes('reports_to_id'))) {
    employeesRes = await supabase
      .from('employees')
      .select('id, user_id, email, full_name, designation, department, branch_id, temp_branch_id, status')
      .order('id');
  }
  if (branchUsersRes.error && (String(branchUsersRes.error.message || '').includes('messaging_scope') || String(branchUsersRes.error.message || '').includes('reports_to_id'))) {
    branchUsersRes = await supabase
      .from('branch_users')
      .select('id, name, email, role, branch_id, is_active')
      .order('id');
  }

  if (profilesRes.error) console.error('[staffDirectory] user_profiles error:', profilesRes.error.message);
  if (employeesRes.error) console.error('[staffDirectory] employees error:', employeesRes.error.message);
  if (branchUsersRes.error) console.error('[staffDirectory] branch_users error:', branchUsersRes.error.message);

  const profiles = profilesRes.data || [];
  const employees = employeesRes.data || [];
  const branchUsers = branchUsersRes.data || [];
  const branches = branchesRes.data || [];
  const roles = rolesRes.data || [];

  const externalUserIds = new Set([
    ...(orgUsersRes.data || []).map((o) => String(o.user_id)),
    ...(memberUsersRes.data || []).map((m) => String(m.user_id)),
  ]);

  const branchMap = new Map(branches.map((b) => [String(b.id), b]));
  const permsByRole = new Map(
    roles.map((r) => [String(r.name || '').toLowerCase(), Array.isArray(r.permissions) ? r.permissions : []])
  );

  const staff = [];
  const seenIds = new Set();

  for (const p of profiles) {
    const id = String(p.id);
    if (externalUserIds.has(id)) continue;

    const roleName = p.user_types?.name || '';
    if (!roleName || EXTERNAL_ROLES.has(roleName.toLowerCase())) continue;

    const emp = employees.find(
      (e) =>
        (e.user_id && String(e.user_id) === id) ||
        (e.email && p.email && e.email.toLowerCase() === p.email.toLowerCase())
    );
    if (emp && String(emp.status || '').toLowerCase() === 'inactive') continue;
    // Generic 'User' accounts without an employee record are not internal staff
    if (roleName.toLowerCase() === 'user' && !emp) continue;

    if (seenIds.has(id)) continue;
    seenIds.add(id);

    const branchId = emp?.temp_branch_id || emp?.branch_id || null;
    const branch = branchId ? branchMap.get(String(branchId)) : null;
    const perms = Array.isArray(p.user_types?.permissions) ? p.user_types.permissions : [];
    const designation = emp?.designation || roleName || 'Staff';
    const name = emp?.full_name || p.full_name || p.email || 'Staff';

    staff.push({
      id,
      name,
      designation,
      department: emp?.department || null,
      role: roleName,
      branch_id: branchId,
      branch_name: branch?.name || null,
      tier: resolveHierarchyTier(roleName, designation, perms),
      reports_to_id: emp?.reports_to_id ? String(emp.reports_to_id) : null,
      messaging_scope: emp?.messaging_scope || 'all',
      messaging_allowed_roles: Array.isArray(emp?.messaging_allowed_roles) ? emp.messaging_allowed_roles : [],
      messaging_allowed_branches: Array.isArray(emp?.messaging_allowed_branches) ? emp.messaging_allowed_branches : [],
      messaging_allowed_users: Array.isArray(emp?.messaging_allowed_users) ? emp.messaging_allowed_users : [],
    });
  }

  for (const b of branchUsers) {
    if (b.is_active === false) continue;
    const roleName = String(b.role || 'Branch Manager');
    if (EXTERNAL_ROLES.has(roleName.toLowerCase())) continue;

    const id = `branch_user_${b.id}`;
    if (seenIds.has(id)) continue;
    seenIds.add(id);

    const branch = b.branch_id ? branchMap.get(String(b.branch_id)) : null;
    const perms = permsByRole.get(roleName.toLowerCase()) || [];

    staff.push({
      id,
      name: b.name || b.email || roleName,
      designation: roleName,
      department: branch?.name ? `${branch.name} Branch` : 'Branch Operations',
      role: roleName,
      branch_id: b.branch_id || null,
      branch_name: branch?.name || null,
      tier: resolveHierarchyTier(roleName, roleName, perms),
      reports_to_id: b.reports_to_id ? String(b.reports_to_id) : null,
      messaging_scope: b.messaging_scope || 'all',
      messaging_allowed_roles: Array.isArray(b.messaging_allowed_roles) ? b.messaging_allowed_roles : [],
      messaging_allowed_branches: Array.isArray(b.messaging_allowed_branches) ? b.messaging_allowed_branches : [],
      messaging_allowed_users: Array.isArray(b.messaging_allowed_users) ? b.messaging_allowed_users : [],
    });
  }

  return staff.sort((a, b) => a.name.localeCompare(b.name));
}

async function getInternalStaffDirectory(callerUser) {
  const callerId = callerUser?.id != null ? String(callerUser.id) : null;
  const callerBranchId = callerUser?.branchId ?? callerUser?.branch_id ?? null;
  const all = await fetchStaffRecords();

  return all
    .filter((s) => s.id !== callerId)
    .map((s) => ({
      ...s,
      is_other_branch: Boolean(
        s.branch_name &&
          (!callerBranchId || String(s.branch_id || '') !== String(callerBranchId))
      ),
    }));
}

async function getAssignableSubordinates(callerUser) {
  const callerId = callerUser?.id != null ? String(callerUser.id) : null;
  const callerTier = resolveHierarchyTier(
    callerUser?.role,
    callerUser?.designation,
    callerUser?.permissions
  );
  const callerBranchId = callerUser?.branchId ?? callerUser?.branch_id ?? null;
  const all = await fetchStaffRecords();
  const directory = all
    .filter((s) => s.id !== callerId)
    .map((s) => ({
      ...s,
      is_other_branch: Boolean(
        s.branch_name &&
          (!callerBranchId || String(s.branch_id || '') !== String(callerBranchId))
      ),
    }));

  // Admins / Super Admins can assign to any active internal staff member
  if (callerTier >= 4) return directory;

  // 1. Build explicit reporting tree (caller -> direct & indirect reports, cycle-safe)
  const childrenByManager = new Map();
  const byId = new Map();
  for (const s of all) {
    byId.set(s.id, s);
    if (s.reports_to_id) {
      const mgr = String(s.reports_to_id);
      if (!childrenByManager.has(mgr)) childrenByManager.set(mgr, []);
      childrenByManager.get(mgr).push(s.id);
    }
  }

  const explicitSubordinateIds = new Set();
  if (callerId) {
    const queue = [...(childrenByManager.get(callerId) || [])];
    while (queue.length > 0) {
      const nextId = queue.shift();
      if (!nextId || nextId === callerId || explicitSubordinateIds.has(nextId)) continue;
      explicitSubordinateIds.add(nextId);
      const nested = childrenByManager.get(nextId) || [];
      for (const childId of nested) {
        if (!explicitSubordinateIds.has(childId)) queue.push(childId);
      }
    }
  }

  // 2. Collect caller's own ancestors so a subordinate never assigns upward
  const ancestorIds = new Set();
  let cur = callerId ? byId.get(callerId) : null;
  while (cur && cur.reports_to_id && !ancestorIds.has(String(cur.reports_to_id))) {
    const mgrId = String(cur.reports_to_id);
    if (mgrId === callerId) break;
    ancestorIds.add(mgrId);
    cur = byId.get(mgrId);
  }

  return directory.filter((member) => {
    if (ancestorIds.has(member.id)) return false;
    if (explicitSubordinateIds.has(member.id)) return true;

    // Fallback when member has no explicit reports_to_id: role-tier & branch hierarchy
    if (!member.reports_to_id && callerTier > 1) {
      if (member.tier >= callerTier) return false;
      if (callerTier === 2 && callerBranchId) {
        return String(member.branch_id || '') === String(callerBranchId);
      }
      return true;
    }

    return false;
  });
}

async function getAllowedMessageRecipients(callerUser) {
  const callerId = callerUser?.id != null ? String(callerUser.id) : null;
  const callerBranchId = callerUser?.branchId ?? callerUser?.branch_id ?? null;
  const all = await fetchStaffRecords();
  const callerRecord = all.find((s) => s.id === callerId) || null;
  const others = all
    .filter((s) => s.id !== callerId)
    .map((s) => ({
      ...s,
      is_other_branch: Boolean(
        s.branch_name &&
          (!callerBranchId || String(s.branch_id || '') !== String(callerBranchId))
      ),
    }));

  const callerTier = resolveHierarchyTier(
    callerUser?.role,
    callerUser?.designation,
    callerUser?.permissions
  );
  if (callerTier >= 4) {
    return { recipients: others, messaging_scope: 'all' };
  }

  const scope = callerRecord?.messaging_scope || 'all';
  const effectiveBranchId = callerBranchId ?? callerRecord?.branch_id ?? null;

  let filtered = others;
  if (scope === 'none') {
    filtered = [];
  } else if (scope === 'own_branch') {
    filtered = effectiveBranchId
      ? others.filter((s) => String(s.branch_id || '') === String(effectiveBranchId))
      : [];
  } else if (scope === 'own_branch_and_admins') {
    filtered = others.filter(
      (s) =>
        s.tier >= 4 ||
        (effectiveBranchId && String(s.branch_id || '') === String(effectiveBranchId))
    );
  } else if (scope === 'own_branch_and_seniors') {
    filtered = others.filter(
      (s) =>
        s.tier >= 3 ||
        (effectiveBranchId && String(s.branch_id || '') === String(effectiveBranchId))
    );
  } else if (scope === 'seniors_and_admins') {
    filtered = others.filter((s) => s.tier >= 3);
  } else if (scope === 'custom') {
    const allowedRoles = new Set(
      (callerRecord?.messaging_allowed_roles || []).map((r) => String(r).toLowerCase())
    );
    const allowedBranches = new Set(
      (callerRecord?.messaging_allowed_branches || []).map((b) => String(b))
    );
    const allowedUsers = new Set(
      (callerRecord?.messaging_allowed_users || []).map((u) => String(u))
    );
    filtered = others.filter(
      (s) =>
        allowedUsers.has(String(s.id)) ||
        (s.branch_id != null && allowedBranches.has(String(s.branch_id))) ||
        allowedRoles.has(String(s.role || '').toLowerCase()) ||
        allowedRoles.has(String(s.designation || '').toLowerCase())
    );
  }

  return { recipients: filtered, messaging_scope: scope };
}

module.exports = {
  resolveHierarchyTier,
  getInternalStaffDirectory,
  getAllowedMessageRecipients,
  getAssignableSubordinates,
};
