const supabase = require("../config/supabase");

// --- Departments Management ---

exports.getDepartments = async (req, res) => {
  const { orgId } = req.query;
  const user = req.user;

  try {
    const buildBaseQuery = (withSortOrder) => {
      let q = supabase.from("departments").select("*, organizations(name)");
      if (withSortOrder) q = q.order("sort_order", { ascending: true });
      q = q.order("created_at", { ascending: true });

      const role = (user.role || "").toLowerCase();
      const userOrgId = user.organizationId || user.schoolId;
      if (
        role === "school" ||
        role === "organization" ||
        role === "organisation" ||
        role === "entity" ||
        role === "student" ||
        role === "member" ||
        userOrgId
      ) {
        if (!userOrgId) return { forbidden: true };
        q = q.eq("organization_id", userOrgId);
      } else if (orgId) {
        q = q.eq("organization_id", orgId);
      }
      return { query: q, userOrgId };
    };

    const firstAttempt = buildBaseQuery(true);
    if (firstAttempt.forbidden) {
      return res.status(403).json({
        error: "Your account is not correctly linked to an organization record.",
      });
    }
    const userOrgId = firstAttempt.userOrgId;

    let { data, error } = await firstAttempt.query;
    if (error && (error.code === '42703' || String(error.message || '').includes('sort_order'))) {
      const fallbackAttempt = buildBaseQuery(false);
      const retry = await fallbackAttempt.query;
      data = retry.data;
      error = retry.error;
    }
    if (error) {
      console.error('❌ [DATABASE ERROR] Table "departments" query failed:');
      console.error('  Code:', error.code, '| Message:', error.message);
      if (error.code === '42P01') {
        console.error('  Hint: Table public.departments does not exist in database.');
      } else if (error.code === '42703') {
        console.error('  Hint: A referenced column does not exist on departments or joined organizations.');
      }
      return res.status(500).json({ error: error.message, code: error.code });
    }

    // Auto-create default 'Main' department if target organization has no departments
    const targetOrgId = userOrgId || orgId;
    if (targetOrgId && (!data || data.length === 0)) {
      try {
        const { data: defaultDept } = await supabase
          .from("departments")
          .insert([
            {
              organization_id: targetOrgId,
              name: "Main",
              section: "Main",
            },
          ])
          .select("*, organizations(name)")
          .single();

        if (defaultDept) {
          data = [defaultDept];
          await supabase
            .from("registry_members")
            .update({ department_id: defaultDept.id })
            .eq("organization_id", targetOrgId)
            .is("department_id", null);
        }
      } catch (deptErr) {
        console.warn("[getDepartments] Could not auto-create default Main department:", deptErr.message);
      }
    } else if (targetOrgId && data && data.length > 0) {
      const mainDept = data.find(
        (d) => (d.name || "").trim().toLowerCase() === "main"
      );
      if (mainDept) {
        await supabase
          .from("registry_members")
          .update({ department_id: mainDept.id })
          .eq("organization_id", targetOrgId)
          .is("department_id", null);
      }
    }

    // Map 'section' column to 'division' for frontend consistency
    const enriched = (data || []).map((d) => ({
      ...d,
      division: d.section,
    }));

    // Live data directly from database! If table is blank, returns []
    res.json(enriched);
  } catch (err) {
    console.error('❌ [DATABASE ERROR] getDepartments exception:', err.message);
    res.status(500).json({ error: err.message });
  }
};

function sanitizeExpectedCounts(rawCount, rawGenderCounts) {
  const genderMap = {};
  let genderSum = 0;
  if (rawGenderCounts && typeof rawGenderCounts === "object" && !Array.isArray(rawGenderCounts)) {
    for (const [k, v] of Object.entries(rawGenderCounts)) {
      const key = String(k || "").trim();
      const num = Math.max(0, parseInt(v, 10) || 0);
      if (key) {
        genderMap[key] = num;
        genderSum += num;
      }
    }
  }
  const explicitCount = Math.max(0, parseInt(rawCount, 10) || 0);
  const expected_count = Object.keys(genderMap).length > 0 ? genderSum : explicitCount;
  return { expected_count, expected_gender_counts: genderMap };
}

exports.createDepartment = async (req, res) => {
  const { orgId, name, division, grade, department_group, migration, expected_count, expected_gender_counts } = req.body;
  const counts = sanitizeExpectedCounts(expected_count, expected_gender_counts);
  const cleanGroup = department_group && String(department_group).trim() ? String(department_group).trim() : null;
  try {
    let { data, error } = await supabase
      .from("departments")
      .insert([
        {
          organization_id: orgId,
          name,
          section: division,
          grade: grade || null,
          department_group: cleanGroup,
          expected_count: counts.expected_count,
          expected_gender_counts: counts.expected_gender_counts,
        },
      ])
      .select()
      .single();

    if (error && (error.code === "42703" || String(error.message || "").includes("expected_") || String(error.message || "").includes("department_group"))) {
      const fallback = await supabase
        .from("departments")
        .insert([
          {
            organization_id: orgId,
            name,
            section: division,
            grade: grade || null,
          },
        ])
        .select()
        .single();
      data = fallback.data;
      error = fallback.error;
    }

    if (error) throw error;

    let migratedMembersCount = 0;
    let mainDeptDeleted = false;

    // Handle migration from default Main department if requested
    if (migration && migration.mainDeptId) {
      const { replaceMainDept, migrateMembersFromMain, mainDeptId } = migration;

      if (migrateMembersFromMain) {
        // Move members assigned to mainDeptId to the new department
        const { data: m1 } = await supabase
          .from("registry_members")
          .update({ department_id: data.id })
          .eq("organization_id", orgId)
          .eq("department_id", mainDeptId)
          .select("id");

        // Also assign any unassigned members of this customer to new department
        const { data: m2 } = await supabase
          .from("registry_members")
          .update({ department_id: data.id })
          .eq("organization_id", orgId)
          .is("department_id", null)
          .select("id");

        migratedMembersCount = (m1?.length || 0) + (m2?.length || 0);
      }

      if (replaceMainDept) {
        // If members weren't moved to new department, clear foreign keys so delete succeeds
        if (!migrateMembersFromMain) {
          await supabase
            .from("registry_members")
            .update({ department_id: null })
            .eq("organization_id", orgId)
            .eq("department_id", mainDeptId);
        }

        const { error: delErr } = await supabase
          .from("departments")
          .delete()
          .eq("id", mainDeptId);

        if (!delErr) {
          mainDeptDeleted = true;
        } else {
          console.warn("[createDepartment] Could not delete main department:", delErr.message);
        }
      }
    }

    res.json({
      success: true,
      data: { ...data, division: data.section },
      migratedMembersCount,
      mainDeptDeleted,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.updateDepartment = async (req, res) => {
  const { id } = req.params;
  const { orgId, name, division, grade, department_group, expected_count, expected_gender_counts } = req.body;
  const hasCountFields = expected_count !== undefined || expected_gender_counts !== undefined;
  const counts = sanitizeExpectedCounts(expected_count, expected_gender_counts);
  const cleanGroup = department_group !== undefined
    ? (department_group && String(department_group).trim() ? String(department_group).trim() : null)
    : undefined;
  try {
    const updatePayload = {
      ...(orgId !== undefined ? { organization_id: orgId } : {}),
      ...(name !== undefined ? { name } : {}),
      ...(division !== undefined ? { section: division } : {}),
      ...(grade !== undefined ? { grade: grade || null } : {}),
      ...(cleanGroup !== undefined ? { department_group: cleanGroup } : {}),
      ...(hasCountFields
        ? {
            expected_count: counts.expected_count,
            expected_gender_counts: counts.expected_gender_counts,
          }
        : {}),
    };
    let { data, error } = await supabase
      .from("departments")
      .update(updatePayload)
      .eq("id", id)
      .select()
      .single();

    if (error && (error.code === "42703" || String(error.message || "").includes("expected_") || String(error.message || "").includes("department_group"))) {
      const fallbackPayload = {
        ...(orgId !== undefined ? { organization_id: orgId } : {}),
        ...(name !== undefined ? { name } : {}),
        ...(division !== undefined ? { section: division } : {}),
        ...(grade !== undefined ? { grade: grade || null } : {}),
      };
      const fallback = await supabase
        .from("departments")
        .update(fallbackPayload)
        .eq("id", id)
        .select()
        .single();
      data = fallback.data;
      error = fallback.error;
    }

    if (error) throw error;
    res.json({
      success: true,
      data: { ...data, division: data.section },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.deleteDepartment = async (req, res) => {
  const { id } = req.params;
  try {
    const { error } = await supabase.from("departments").delete().eq("id", id);

    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.assignDepartmentGroup = async (req, res) => {
  try {
    const { organization_id, department_ids, department_group } = req.body || {};
    if (!Array.isArray(department_ids) || department_ids.length === 0) {
      return res.status(400).json({ error: "Select at least one department." });
    }
    const cleanGroup = department_group && String(department_group).trim()
      ? String(department_group).trim()
      : null;

    let q = supabase
      .from("departments")
      .update({ department_group: cleanGroup })
      .in("id", department_ids);
    if (organization_id) q = q.eq("organization_id", organization_id);
    const { data, error } = await q.select();
    if (error) throw error;

    res.json({ success: true, data: data || [] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.reorderDepartments = async (req, res) => {
  try {
    const { organization_id, ordered_ids } = req.body || {};
    if (!Array.isArray(ordered_ids) || ordered_ids.length === 0) {
      return res.status(400).json({ error: "ordered_ids array is required." });
    }
    for (let idx = 0; idx < ordered_ids.length; idx++) {
      const deptId = ordered_ids[idx];
      let q = supabase.from("departments").update({ sort_order: idx }).eq("id", deptId);
      if (organization_id) q = q.eq("organization_id", organization_id);
      const { error } = await q;
      if (error) throw error;
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.assignDepartmentGroup = async (req, res) => {
  try {
    const { organization_id, department_ids, department_group } = req.body || {};
    if (!Array.isArray(department_ids) || department_ids.length === 0) {
      return res.status(400).json({ error: "Select at least one department." });
    }
    const cleanGroup = department_group && String(department_group).trim()
      ? String(department_group).trim()
      : null;

    let q = supabase
      .from("departments")
      .update({ department_group: cleanGroup })
      .in("id", department_ids);
    if (organization_id) q = q.eq("organization_id", organization_id);
    const { data, error } = await q.select();
    if (error) throw error;

    res.json({ success: true, data: data || [] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};
