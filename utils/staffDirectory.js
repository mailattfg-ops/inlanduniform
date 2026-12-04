const supabase = require('../config/supabase');

const EXTERNAL_ROLES = new Set(['entity', 'student', 'member', 'customer', 'school']);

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
  const [profilesRes, employeesRes, branchUsersRes, branchesRes, rolesRes] = await Promise.all([
    supabase
      .from('user_profiles')
      .select('id, email, full_name, role_id, user_types(name, permissions)')
      .order('id'),
    supabase
      .from('employees')
      .select('id, user_id, email, full_name, designation, department, branch_id, temp_branch_id, status')
      .order('id'),
    supabase
      .from('branch_users')
      .select('id, name, email, role, branch_id, is_active')
      .order('id'),
    supabase
      .from('branches')
      .select('id, name, code, tier'),
    supabase
      .from('user_types')
      .select('name, permissions'),
  ]);

  const profiles = profilesRes.data || [];
  const employees = employeesRes.data || [];
  const branchUsers = branchUsersRes.data || [];
  const branches = branchesRes.data || [];
  const roles = rolesRes.data || [];

  const branchMap = new Map(branches.map((b) => [String(b.id), b]));
  const permsByRole = new Map(
    roles.map((r) => [String(r.name || '').toLowerCase(), Array.isArray(r.permissions) ? r.permissions : []])
  );

  const staff = [];
  const seenIds = new Set();

  for (const p of profiles) {
    const roleName = p.user_types?.name || 'User';
    if (EXTERNAL_ROLES.has(roleName.toLowerCase())) continue;

    const emp = employees.find(
      (e) =>
        (e.user_id && String(e.user_id) === String(p.id)) ||
        (e.email && p.email && e.email.toLowerCase() === p.email.toLowerCase())
    );
    if (emp && String(emp.status || '').toLowerCase() === 'inactive') continue;

    const id = String(p.id);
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
  const callerTier = resolveHierarchyTier(
    callerUser?.role,
    callerUser?.designation,
    callerUser?.permissions
  );
  if (callerTier <= 1) return [];

  const callerBranchId = callerUser?.branchId ?? callerUser?.branch_id ?? null;
  const directory = await getInternalStaffDirectory(callerUser);

  return directory.filter((member) => {
    if (member.tier >= callerTier) return false;
    // Branch/Floor management (tier 2) can assign only to staff in their own branch
    if (callerTier === 2 && callerBranchId) {
      return String(member.branch_id || '') === String(callerBranchId);
    }
    return true;
  });
}

module.exports = {
  resolveHierarchyTier,
  getInternalStaffDirectory,
  getAssignableSubordinates,
};
