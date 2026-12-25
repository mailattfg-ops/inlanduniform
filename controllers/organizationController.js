const supabase = require("../config/supabase");
const { generateNextDocumentNumber } = require("../utils/documentNumberGenerator");
const crypto = require("crypto");
const { logAction } = require("../utils/logger");
const { customerActivity, computeMonthGap, getLastInvoiceDates } = require("../utils/customerActivity");
const { getOwnScope, ids: ownIds, canSeeOrganization } = require("../utils/ownScope");

const generatePassword = () =>
  crypto.randomBytes(4).toString("hex").toUpperCase();

// Helper to generate next customer code (CN001, CN002, etc.)
async function generateNextCustomerCodeLocal() {
  try {
    const { data, error } = await supabase
      .from("organizations")
      .select("customer_code")
      .ilike("customer_code", "CN%")
      .order("customer_code", { ascending: false })
      .limit(20);

    if (error) {
      console.error("Error fetching customer codes:", error.message);
      return "CN001";
    }

    let maxNum = 0;
    if (data && data.length > 0) {
      data.forEach((item) => {
        const c = item.customer_code;
        if (c && c.toUpperCase().startsWith("CN")) {
          const numPart = c.substring(2);
          const num = parseInt(numPart, 10);
          if (!isNaN(num) && num > maxNum) {
            maxNum = num;
          }
        }
      });
    }

    const nextNum = maxNum + 1;
    const padded = String(nextNum).padStart(3, "0");
    return `CN${padded}`;
  } catch (err) {
    console.error("Exception in generateNextCustomerCodeLocal:", err.message);
    return "CN001";
  }
}

// --- Organizations Management ---

exports.getOrganizations = async (req, res) => {
  try {
    const { industryId } = req.query;
    const userRole = req.user?.role || "";
    const userBranchId = req.user?.branchId;
    const isAdmin =
      userRole === "Admin" ||
      userRole === "Super Admin" ||
      userRole === "SuperAdmin" ||
      userRole === "System Administrator" ||
      userRole === "System Admin" ||
      (userRole || "").toLowerCase() === "corporate" ||
      (req.user?.permissions || []).includes("all");

    let query = supabase
      .from("organizations")
      .select("*, industries(name), zones(id, name, code)")
      .order("created_at", { ascending: false });

    const roleLower = (userRole || "").toLowerCase();
    const userOrgId = req.user?.organizationId;

    if (
      roleLower === "organisation" ||
      roleLower === "organization" ||
      roleLower === "school" ||
      roleLower === "entity" ||
      roleLower === "student" ||
      roleLower === "member" ||
      userOrgId
    ) {
      if (userOrgId) {
        query = query.eq("id", userOrgId);
      } else {
        return res.json([]);
      }
    } else if (!isAdmin && userBranchId) {
      query = query.eq("branch_id", userBranchId);
    }

    // Salespeople (Marketing / Sales Executive): only customers they are relationship manager of
    const own = await getOwnScope(req);
    if (own && own.orgIds.size === 0) return res.json([]);
    if (own) query = query.in("id", ownIds(own.orgIds));

    if (industryId) {
      query = query.eq("industry_id", industryId);
    }

    let { data, error } = await query;

    if (error && (error.message?.toLowerCase().includes("zone") || error.code === "PGRST200")) {
      let fallbackQuery = supabase
        .from("organizations")
        .select("*, industries(name)")
        .order("created_at", { ascending: false });

      if (
        roleLower === "organisation" ||
        roleLower === "organization" ||
        roleLower === "school" ||
        roleLower === "entity" ||
        roleLower === "student" ||
        roleLower === "member" ||
        userOrgId
      ) {
        if (userOrgId) fallbackQuery = fallbackQuery.eq("id", userOrgId);
      } else if (!isAdmin && userBranchId) {
        fallbackQuery = fallbackQuery.eq("branch_id", userBranchId);
      }
      if (own) fallbackQuery = fallbackQuery.in("id", ownIds(own.orgIds));
      if (industryId) fallbackQuery = fallbackQuery.eq("industry_id", industryId);

      const fallbackRes = await fallbackQuery;
      data = fallbackRes.data;
      error = fallbackRes.error;
    }

    if (error) {
      console.error('❌ [DATABASE ERROR] Table "organizations" query failed:');
      console.error("  Code:", error.code, "| Message:", error.message);
      if (error.code === "42P01") {
        console.error(
          "  Hint: Table public.organizations does not exist in database.",
        );
      } else if (error.code === "42703") {
        console.error(
          "  Hint: A referenced column does not exist on organizations or joined tables.",
        );
      }
      return res.status(500).json({ error: error.message, code: error.code });
    }

    // Safely attach relationship_manager from employees table if relationship_manager_id is present
    let enriched = data || [];
    const rmIds = enriched
      .map((o) => o.relationship_manager_id)
      .filter(Boolean);
    if (rmIds.length > 0) {
      try {
        const { data: emps } = await supabase
          .from("employees")
          .select("id, full_name, employee_id")
          .in("id", rmIds);
        if (emps && emps.length > 0) {
          const empMap = new Map(emps.map((e) => [e.id, e]));
          enriched = enriched.map((o) => ({
            ...o,
            relationship_manager: o.relationship_manager_id
              ? empMap.get(o.relationship_manager_id) || null
              : null,
          }));
        }
      } catch (empErr) {
        console.warn("[getOrganizations] Could not enrich RM:", empErr.message);
      }
    }

    // Calculate real-time financial receivables and credits strictly from generated invoices (NOT quotations)
    try {
      const orgIds = enriched.map((o) => o.id).filter(Boolean);
      if (orgIds.length > 0) {
        // Parallelize financial metrics queries and scope to active organizations using index
        const [
          { data: invoicesData, error: invFetchErr },
          { data: quotesData }
        ] = await Promise.all([
          supabase
            .from("invoices")
            .select("id, organization_id, total_amount, status")
            .in("organization_id", orgIds),
          supabase
            .from("quotations")
            .select("id, organization_id, paid_amount")
            .in("organization_id", orgIds)
        ]);

        if (invFetchErr) {
          console.warn("[getOrganizations] Could not fetch invoices:", invFetchErr.message);
        }

        const dueByOrg = {};
        const creditByOrg = {};
        const totalInvoicedByOrg = {};
        const totalPaidByOrg = {};
        const orgsWithInvoices = new Set();

        if (invoicesData && invoicesData.length > 0) {
          invoicesData.forEach((inv) => {
            const matchedOrgId = inv.organization_id;

            if (matchedOrgId && orgIds.includes(matchedOrgId)) {
              orgsWithInvoices.add(matchedOrgId);
              const total = parseFloat(inv.total_amount || 0);
              const isPaid = inv.status === "Paid" || inv.status === "Fully Paid";
              const paid = isPaid ? total : 0;
              
              // Receivables: (invoice - amount paid) when unpaid
              const balance = isPaid ? 0 : total;
              dueByOrg[matchedOrgId] = (dueByOrg[matchedOrgId] || 0) + balance;

              // Track organization totals
              totalInvoicedByOrg[matchedOrgId] = (totalInvoicedByOrg[matchedOrgId] || 0) + total;
              totalPaidByOrg[matchedOrgId] = (totalPaidByOrg[matchedOrgId] || 0) + paid;

              // Credit per invoice: (amount paid - invoice) when paid > total
              const invoiceCredit = Math.max(0, paid - total);
              creditByOrg[matchedOrgId] = (creditByOrg[matchedOrgId] || 0) + invoiceCredit;
            }
          });
        }

        // Check any advance payments recorded for these organizations
        (quotesData || []).forEach((q) => {
          if (q.organization_id) {
            const qPaid = parseFloat(q.paid_amount || 0);
            if (qPaid > 0 && !orgsWithInvoices.has(q.organization_id)) {
              // Advance payments received before invoice generation: credit = (amount paid - 0 invoice)
              totalPaidByOrg[q.organization_id] = (totalPaidByOrg[q.organization_id] || 0) + qPaid;
              creditByOrg[q.organization_id] = (creditByOrg[q.organization_id] || 0) + qPaid;
            }
          }
        });

        enriched = enriched.map((o) => {
          // Receivables are calculated strictly against generated invoices, NEVER quotations
          const invoiceDue = dueByOrg[o.id] || 0;
          const finalReceivables = orgsWithInvoices.has(o.id) ? invoiceDue : 0;

          // Credit is calculated strictly by (amount paid - invoice)
          const totalInvoiced = totalInvoicedByOrg[o.id] || 0;
          const totalPaid = totalPaidByOrg[o.id] || 0;
          const netCredit = Math.max(0, totalPaid - totalInvoiced);
          const invExcessCredit = creditByOrg[o.id] || 0;
          const calculatedCredits = Math.max(netCredit, invExcessCredit);

          return {
            ...o,
            receivables: Math.round(finalReceivables * 100) / 100,
            credits: Math.round(calculatedCredits * 100) / 100,
          };
        });
      }
    } catch (finErr) {
      console.warn("[getOrganizations] Could not enrich financial dues:", finErr.message);
      enriched = enriched.map((o) => ({
        ...o,
        receivables: 0,
        credits: 0,
      }));
    }

    const lastInvoiceDates = await getLastInvoiceDates().catch((err) => {
      console.warn("[getOrganizations] Last invoice lookup failed:", err.message);
      return {};
    });

    // Hydrate missing alt_contact_* and google_maps_link from linked leads (if converted before those fields were copied)
    const leadFallbackByOrg = {};
    try {
      const orgIds = enriched.map((o) => o.id).filter(Boolean);
      if (orgIds.length > 0) {
        const { data: linkedLeads } = await supabase
          .from("leads")
          .select("id, organization_id, alt_contact_title, alt_contact_person, alt_contact_designation, alt_contact_number, alt_phone, google_maps_link, remarks")
          .in("organization_id", orgIds);

        (linkedLeads || []).forEach((l) => {
          if (!l.organization_id) return;
          const altRemark = Array.isArray(l.remarks)
            ? l.remarks.find((r) => r && r.type === "alt_contact")
            : null;
          const altPhone =
            l.alt_contact_number ||
            l.alt_phone ||
            altRemark?.alt_contact_number ||
            altRemark?.alt_phone ||
            null;
          leadFallbackByOrg[l.organization_id] = {
            alt_contact_title: l.alt_contact_title || altRemark?.alt_contact_title || null,
            alt_contact_person: l.alt_contact_person || altRemark?.alt_contact_person || null,
            alt_contact_designation: l.alt_contact_designation || altRemark?.alt_contact_designation || null,
            alt_contact_number: altPhone,
            google_maps_link: l.google_maps_link || null,
          };
        });
      }
    } catch (leadHydrateErr) {
      console.warn("[getOrganizations] Lead fallback hydration warning:", leadHydrateErr.message);
    }

    enriched = enriched.map((o) => {
      const resolvedNum = o.contact_number || o.contact_phone || o.phone || null;
      const resolvedEmail = o.contact_email || o.email || null;
      const lf = leadFallbackByOrg[o.id] || {};
      const resolvedAltNum = o.alt_contact_number || o.alt_phone || lf.alt_contact_number || null;
      return {
        ...o,
        contact_number: resolvedNum,
        contact_phone: resolvedNum,
        phone: resolvedNum,
        contact_email: resolvedEmail,
        email: resolvedEmail,
        alt_contact_title: o.alt_contact_title || lf.alt_contact_title || null,
        alt_contact_person: o.alt_contact_person || lf.alt_contact_person || null,
        alt_contact_designation: o.alt_contact_designation || lf.alt_contact_designation || null,
        alt_contact_number: resolvedAltNum,
        alt_phone: resolvedAltNum,
        google_maps_link: o.google_maps_link || lf.google_maps_link || null,
        is_b2b: Boolean(o.is_b2b || (o.gst_number && String(o.gst_number).trim() !== '')),
        last_proforma_date: lastInvoiceDates[o.id] || null,
        last_invoice_date: lastInvoiceDates[o.id] || null,
        proforma_gap_months: computeMonthGap(lastInvoiceDates[o.id]).months,
        proforma_gap_label: computeMonthGap(lastInvoiceDates[o.id]).label,
        customer_activity: customerActivity(lastInvoiceDates[o.id]),
      };
    });

    console.log(`[DB] Fetched ${enriched.length} organizations`);
    res.json(enriched);
  } catch (err) {
    console.error("[getOrganizations] Exception:", err);
    res.status(500).json({ error: err.message });
  }
};

exports.createOrganization = async (req, res) => {
  const {
    name,
    address,
    city,
    state,
    pincode,
    country,
    phone,
    email,
    contact_email,
    contact_title,
    contact_person,
    contact_designation,
    alt_contact_title,
    alt_contact_person,
    alt_contact_designation,
    alt_contact_number,
    alt_phone,
    branch_id,
    origin,
    username,
    password,
    industry_id,
    relationship_manager_id,
    customer_code,
    receivables,
    credits,
    gst_number,
    pan_number,
    legal_name,
    delivery_address,
    delivery_city,
    delivery_state,
    delivery_pincode,
    delivery_country,
    is_b2b,
    credit_period_days,
    client_tag,
    is_special,
    is_risk,
  } = req.body;

  let createdUserId = null;

  try {
    // 1. Resolve Customer ID (customer_code e.g. CN001) which also serves as portal login ID
    let finalCustomerCode = customer_code;
    if (!finalCustomerCode || finalCustomerCode.trim() === "") {
      finalCustomerCode = await generateNextCustomerCodeLocal();
    }
    let portalLoginId = (finalCustomerCode || username || "").trim().toUpperCase();
    const resolvedPassword = password && String(password).trim() !== "" ? String(password).trim() : generatePassword();

    // 2. Validate phone
    if (!phone || String(phone).trim() === "") {
      return res.status(400).json({
        error: "Phone number is required for customer registration.",
      });
    }

    const cleanEmail =
      email && String(email).trim() !== ""
        ? String(email).trim().toLowerCase()
        : null;
    const profileEmail = cleanEmail || `${portalLoginId.toLowerCase()}@portal.local`;

    // Check if username/email already taken in user_profiles
    let userCollisionQuery = supabase.from("user_profiles").select("id");
    if (cleanEmail) {
      userCollisionQuery = userCollisionQuery.or(
        `email.eq.${cleanEmail},username.eq.${portalLoginId}`,
      );
    } else {
      userCollisionQuery = userCollisionQuery.eq("username", portalLoginId);
    }
    const { data: existingUser } = await userCollisionQuery.maybeSingle();

    if (existingUser) {
      // If customer_code collision in user_profiles, make portal login ID unique
      let counter = 1;
      while (true) {
        const testCode = `${portalLoginId}_${counter}`;
        const { data: collision } = await supabase.from("user_profiles").select("id").eq("username", testCode).maybeSingle();
        if (!collision) {
          portalLoginId = testCode;
          break;
        }
        counter++;
      }
    }

    // 3. Create User Profile first - dynamically resolve valid user_type_id from user_types table
    let orgRoleId = null;
    const { data: roleRecords } = await supabase
      .from("user_types")
      .select("id, name")
      .or("name.ilike.%organis%,name.ilike.%customer%,name.ilike.%school%")
      .limit(1);

    if (roleRecords && roleRecords.length > 0) {
      orgRoleId = roleRecords[0].id;
    } else {
      const { data: anyRole } = await supabase
        .from("user_types")
        .select("id")
        .limit(1);
      if (anyRole && anyRole.length > 0) {
        orgRoleId = anyRole[0].id;
      } else {
        const { data: newRole } = await supabase
          .from("user_types")
          .insert([
            {
              name: "Organisation",
              permissions: [
                "view_schools",
                "view_own_students",
                "manage_classes",
                "view_own_measurements",
              ],
            },
          ])
          .select("id")
          .single();
        if (newRole) orgRoleId = newRole.id;
      }
    }

    const { data: userData, error: userError } = await supabase
      .from("user_profiles")
      .insert([
        {
          full_name: name,
          username: portalLoginId,
          email: profileEmail,
          password: resolvedPassword,
          user_type_id: orgRoleId,
        },
      ])
      .select()
      .single();

    if (userError) throw userError;
    createdUserId = userData?.id || null;

    // 3. Create Organization and link to user
    const resolvedPincode = pincode ? String(pincode).trim() : null;
    const rawPhone = phone !== undefined ? phone : (req.body.contact_number !== undefined ? req.body.contact_number : req.body.contact_phone);
    const cleanPhone = rawPhone ? String(rawPhone).trim() : null;
    const rawAltPhone = alt_contact_number !== undefined ? alt_contact_number : (alt_phone !== undefined ? alt_phone : (req.body.alt_contact_number || req.body.alt_phone));
    const cleanAltPhone = rawAltPhone ? String(rawAltPhone).trim() : null;
    const resolvedContactEmail = contact_email || email || cleanEmail || null;

    // Automatically resolve relationship manager (sales person) from logged-in user
    let resolvedRmId = relationship_manager_id ? parseInt(relationship_manager_id, 10) : null;
    if (!resolvedRmId && req.user) {
      if (req.user.employeeRecordId) {
        resolvedRmId = req.user.employeeRecordId;
      } else {
        try {
          let empQuery = supabase.from("employees").select("id");
          if (req.user.employeeId) {
            empQuery = empQuery.eq("employee_id", req.user.employeeId);
          } else if (req.user.id && !String(req.user.id).startsWith("branch_user_")) {
            empQuery = empQuery.eq("user_id", req.user.id);
          } else if (req.user.email) {
            empQuery = empQuery.eq("email", String(req.user.email).trim().toLowerCase());
          }
          const { data: userEmp } = await empQuery.maybeSingle();
          if (userEmp) {
            resolvedRmId = userEmp.id;
          }
        } catch (eErr) {
          console.warn("[createOrganization] Could not auto-resolve employee ID for RM:", eErr.message);
        }
      }
    }

    // Auto-resolve branch and intake origin from authenticated user session
    const userBranchId = req.user?.branchId;
    const targetBranchId = branch_id || userBranchId || null;
    const targetOrigin = origin || (targetBranchId ? 'BRANCH' : 'HQ');

    const orgPayload = {
      name,
      contact_title: contact_title ? String(contact_title).trim() : 'Mr.',
      contact_person: contact_person ? String(contact_person).trim() : null,
      contact_designation: contact_designation ? String(contact_designation).trim() : null,
      alt_contact_title: alt_contact_title ? String(alt_contact_title).trim() : (alt_contact_person ? 'Mr.' : null),
      alt_contact_person: alt_contact_person ? String(alt_contact_person).trim() : null,
      alt_contact_designation: alt_contact_designation ? String(alt_contact_designation).trim() : null,
      alt_contact_number: cleanAltPhone,
      alt_phone: cleanAltPhone,
      contact_email: resolvedContactEmail ? String(resolvedContactEmail).trim().toLowerCase() : null,
      address: address ? String(address).trim() : null,
      city: city ? String(city).trim() : null,
      state: state ? String(state).trim() : null,
      pincode: resolvedPincode,
      country: country ? String(country).trim() : 'India',
      ...(req.body.google_maps_link ? { google_maps_link: String(req.body.google_maps_link).trim() } : {}),
      contact_number: cleanPhone,
      user_id: userData.id,
      industry_id: industry_id || 1, // Default to 1 (School) for backward compatibility
      customer_code: finalCustomerCode,
      relationship_manager_id: resolvedRmId,
      branch_id: targetBranchId,
      zone_id: req.body.zone_id ? parseInt(req.body.zone_id, 10) : null,
      origin: targetOrigin,
      receivables: receivables !== undefined && receivables !== null && !isNaN(parseFloat(receivables)) ? parseFloat(receivables) : 0,
      credits: credits !== undefined && credits !== null && !isNaN(parseFloat(credits)) ? parseFloat(credits) : 0,
      gst_number: gst_number ? String(gst_number).trim().toUpperCase() : null,
      pan_number: pan_number ? String(pan_number).trim().toUpperCase() : (gst_number && String(gst_number).trim().length >= 12 ? String(gst_number).trim().substring(2, 12).toUpperCase() : null),
      legal_name: legal_name ? String(legal_name).trim() : null,
      delivery_address: delivery_address ? String(delivery_address).trim() : null,
      delivery_city: delivery_city ? String(delivery_city).trim() : null,
      delivery_state: delivery_state ? String(delivery_state).trim() : null,
      delivery_pincode: delivery_pincode ? String(delivery_pincode).trim() : null,
      delivery_country: delivery_country ? String(delivery_country).trim() : 'India',
      is_b2b: Boolean(gst_number && String(gst_number).trim() !== '') || Boolean(is_b2b),
      credit_period_days: credit_period_days !== undefined && credit_period_days !== null && !isNaN(parseInt(credit_period_days, 10)) ? parseInt(credit_period_days, 10) : 30,
      is_special: client_tag === 'special' || Boolean(is_special),
      is_risk: client_tag === 'risk' || Boolean(is_risk),
      client_tag: client_tag || (is_special ? 'special' : is_risk ? 'risk' : 'standard'),
    };

    let currentInsert = { ...orgPayload };
    let insertResult = null;
    let insertError = null;

    for (let attempt = 0; attempt <= 12; attempt++) {
      const { data: resData, error: resErr } = await supabase
        .from("organizations")
        .insert([currentInsert])
        .select()
        .maybeSingle();

      if (!resErr) {
        insertResult = resData;
        insertError = null;
        break;
      }

      insertError = resErr;
      const errLower = (resErr.message || "").toLowerCase();
      let pruned = false;

      // Fallback hierarchy: contact_number -> contact_phone -> phone
      if (errLower.includes("contact_number") && currentInsert.contact_number !== undefined) {
        delete currentInsert.contact_number;
        if (cleanPhone) currentInsert.contact_phone = cleanPhone;
        pruned = true;
      } else if (errLower.includes("contact_phone") && currentInsert.contact_phone !== undefined) {
        delete currentInsert.contact_phone;
        if (cleanPhone) currentInsert.phone = cleanPhone;
        pruned = true;
      } else if (errLower.includes("phone") && currentInsert.phone !== undefined) {
        delete currentInsert.phone;
        pruned = true;
      }

      for (const col of Object.keys(currentInsert)) {
        if (errLower.includes(col.toLowerCase())) {
          delete currentInsert[col];
          pruned = true;
          break;
        }
      }

      if (!pruned) break;
    }

    let data = insertResult;
    let error = insertError;

    if (error) {
      await supabase.from("user_profiles").delete().eq("id", userData.id);
      throw error;
    }

    if (data) {
      const savedNum = data.contact_number || data.contact_phone || data.phone || cleanPhone || null;
      data.phone = savedNum;
      data.contact_number = savedNum;
      data.contact_phone = savedNum;
    }

    // 4. Auto-create default 'Main' department for new customer
    try {
      await supabase
        .from("departments")
        .insert([
          {
            organization_id: data.id,
            name: "Main",
            section: "Main",
          },
        ]);
    } catch (dErr) {
      console.warn("[createOrganization] Could not auto-create default Main department:", dErr.message);
    }

    // 5. Log the action
    await logAction(req.user.id, "CREATE", "organization", data.id, {
      name: data.name,
    });

    // 6. Email the portal login to the customer (never blocks creation)
    let credentialEmail = { emailed: false, email_error: "No email address entered, so the login was not emailed." };
    if (cleanEmail) {
      const { sendPortalCredentials } = require("../utils/mailer");
      const sent = await sendPortalCredentials({
        req, to: cleanEmail, customerName: data.name, username: portalLoginId, password: resolvedPassword,
      });
      credentialEmail = { emailed: sent.ok, email_error: sent.ok ? null : sent.error };
      if (!sent.ok) console.warn(`[createOrganization] login email not sent to ${cleanEmail}:`, sent.error);
    }

    res.json({
      success: true,
      data,
      credentials: {
        username: portalLoginId,
        password: resolvedPassword,
        customer_code: finalCustomerCode,
        email: cleanEmail,
        ...credentialEmail,
      },
    });
  } catch (err) {
    if (createdUserId) {
      try {
        await supabase.from("user_profiles").delete().eq("id", createdUserId);
      } catch (_) {}
    }
    res.status(500).json({ error: err.message });
  }
};

exports.updateOrganization = async (req, res) => {
  const { id } = req.params;
  const {
    name,
    address,
    city,
    state,
    pincode,
    country,
    phone,
    email,
    contact_email,
    contact_title,
    contact_person,
    contact_designation,
    alt_contact_title,
    alt_contact_person,
    alt_contact_designation,
    alt_contact_number,
    alt_phone,
    industry_id,
    relationship_manager_id,
    customer_code,
    is_active,
    is_special,
    is_risk,
    client_tag,
    receivables,
    credits,
    gst_number,
    pan_number,
    legal_name,
    delivery_address,
    delivery_city,
    delivery_state,
    delivery_pincode,
    delivery_country,
    is_b2b,
    credit_period_days,
  } = req.body;

  try {
    const updatePayload = {};
    if (name !== undefined) updatePayload.name = name;
    if (contact_title !== undefined) updatePayload.contact_title = contact_title ? String(contact_title).trim() : 'Mr.';
    if (contact_person !== undefined) updatePayload.contact_person = contact_person ? String(contact_person).trim() : null;
    if (contact_designation !== undefined) updatePayload.contact_designation = contact_designation ? String(contact_designation).trim() : null;
    if (alt_contact_title !== undefined) updatePayload.alt_contact_title = alt_contact_title ? String(alt_contact_title).trim() : 'Mr.';
    if (alt_contact_person !== undefined) updatePayload.alt_contact_person = alt_contact_person ? String(alt_contact_person).trim() : null;
    if (alt_contact_designation !== undefined) updatePayload.alt_contact_designation = alt_contact_designation ? String(alt_contact_designation).trim() : null;
    const rawAltPhone = alt_contact_number !== undefined ? alt_contact_number : (alt_phone !== undefined ? alt_phone : (req.body.alt_contact_number || req.body.alt_phone));
    if (rawAltPhone !== undefined) {
      const cleanAltPhone = rawAltPhone ? String(rawAltPhone).trim() : null;
      updatePayload.alt_contact_number = cleanAltPhone;
      updatePayload.alt_phone = cleanAltPhone;
    }
    if (contact_email !== undefined || email !== undefined) {
      const em = contact_email || email;
      updatePayload.contact_email = em ? String(em).trim().toLowerCase() : null;
    }
    if (address !== undefined) updatePayload.address = address ? String(address).trim() : null;
    if (city !== undefined) updatePayload.city = city ? String(city).trim() : null;
    if (state !== undefined) updatePayload.state = state ? String(state).trim() : null;
    if (req.body.google_maps_link !== undefined) {
      updatePayload.google_maps_link = req.body.google_maps_link ? String(req.body.google_maps_link).trim() : null;
    }
    if (pincode !== undefined) {
      const p = pincode ? String(pincode).trim() : null;
      updatePayload.pincode = p;
    }
    if (country !== undefined) updatePayload.country = country ? String(country).trim() : 'India';
    const rawPhone = phone !== undefined ? phone : (req.body.contact_number !== undefined ? req.body.contact_number : req.body.contact_phone);
    if (rawPhone !== undefined) {
      const cleanPhone = rawPhone ? String(rawPhone).trim() : null;
      updatePayload.contact_number = cleanPhone;
    }
    if (industry_id !== undefined) updatePayload.industry_id = industry_id;
    if (relationship_manager_id !== undefined)
      updatePayload.relationship_manager_id = relationship_manager_id;
    if (customer_code !== undefined)
      updatePayload.customer_code = customer_code;

    // Active / Inactive
    if (is_active !== undefined) {
      updatePayload.is_active = Boolean(is_active);
    }

    // Mutually Exclusive Special vs Risk rule
    if (
      is_special !== undefined ||
      is_risk !== undefined ||
      client_tag !== undefined
    ) {
      if (client_tag === "special" || is_special === true) {
        updatePayload.is_special = true;
        updatePayload.is_risk = false;
        updatePayload.client_tag = "special";
      } else if (client_tag === "risk" || is_risk === true) {
        updatePayload.is_special = false;
        updatePayload.is_risk = true;
        updatePayload.client_tag = "risk";
      } else if (
        client_tag === "standard" ||
        (is_special === false && is_risk === false)
      ) {
        updatePayload.is_special = false;
        updatePayload.is_risk = false;
        updatePayload.client_tag = "standard";
      }
    }

    if (receivables !== undefined) {
      updatePayload.receivables =
        receivables !== null && !isNaN(parseFloat(receivables))
          ? parseFloat(receivables)
          : 0;
    }
    if (credits !== undefined) {
      updatePayload.credits =
        credits !== null && !isNaN(parseFloat(credits))
          ? parseFloat(credits)
          : 0;
    }

    if (gst_number !== undefined) {
      const cleanGst = gst_number ? String(gst_number).trim().toUpperCase() : null;
      updatePayload.gst_number = cleanGst;
      updatePayload.is_b2b = Boolean(cleanGst && cleanGst !== '');
      if (cleanGst && cleanGst.length >= 12 && (!pan_number || String(pan_number).trim() === '')) {
        updatePayload.pan_number = cleanGst.substring(2, 12).toUpperCase();
      }
    }
    if (pan_number !== undefined) updatePayload.pan_number = pan_number ? String(pan_number).trim().toUpperCase() : null;
    if (legal_name !== undefined) updatePayload.legal_name = legal_name ? String(legal_name).trim() : null;
    if (delivery_address !== undefined) updatePayload.delivery_address = delivery_address ? String(delivery_address).trim() : null;
    if (delivery_city !== undefined) updatePayload.delivery_city = delivery_city ? String(delivery_city).trim() : null;
    if (delivery_state !== undefined) updatePayload.delivery_state = delivery_state ? String(delivery_state).trim() : null;
    if (delivery_pincode !== undefined) updatePayload.delivery_pincode = delivery_pincode ? String(delivery_pincode).trim() : null;
    if (delivery_country !== undefined) updatePayload.delivery_country = delivery_country ? String(delivery_country).trim() : 'India';
    if (is_b2b !== undefined) updatePayload.is_b2b = Boolean(is_b2b);
    if (credit_period_days !== undefined) {
      updatePayload.credit_period_days = credit_period_days !== null && !isNaN(parseInt(credit_period_days, 10))
        ? parseInt(credit_period_days, 10)
        : 30;
    }
    if (req.body.branch_id !== undefined) {
      updatePayload.branch_id = req.body.branch_id ? parseInt(req.body.branch_id, 10) : null;
    }
    if (req.body.zone_id !== undefined) {
      updatePayload.zone_id = req.body.zone_id ? parseInt(req.body.zone_id, 10) : null;
    }

    // Robust execution loop: iteratively prune any columns that PostgREST schema does not have
    let currentUpdate = { ...updatePayload };
    let updateResult = null;
    let updateError = null;

    for (let attempt = 0; attempt <= 12; attempt++) {
      const { data: resData, error: resErr } = await supabase
        .from("organizations")
        .update(currentUpdate)
        .eq("id", id)
        .select()
        .maybeSingle();

      if (!resErr) {
        updateResult = resData;
        updateError = null;
        break;
      }

      updateError = resErr;
      const errLower = (resErr.message || "").toLowerCase();
      let pruned = false;

      // Handle contact_number -> contact_phone -> phone fallback
      if (errLower.includes("contact_number") && currentUpdate.contact_number !== undefined) {
        delete currentUpdate.contact_number;
        if (rawPhone !== undefined) {
          currentUpdate.contact_phone = rawPhone ? String(rawPhone).trim() : null;
        }
        pruned = true;
      } else if (errLower.includes("contact_phone") && currentUpdate.contact_phone !== undefined) {
        delete currentUpdate.contact_phone;
        if (rawPhone !== undefined) {
          currentUpdate.phone = rawPhone ? String(rawPhone).trim() : null;
        }
        pruned = true;
      } else if (errLower.includes("phone") && currentUpdate.phone !== undefined) {
        delete currentUpdate.phone;
        pruned = true;
      }

      // Handle special / risk / client_tag
      if ((errLower.includes("is_special") || errLower.includes("is_risk") || errLower.includes("client_tag")) && (currentUpdate.is_special !== undefined || currentUpdate.is_risk !== undefined || currentUpdate.client_tag !== undefined)) {
        delete currentUpdate.is_special;
        delete currentUpdate.is_risk;
        delete currentUpdate.client_tag;
        pruned = true;
      }

      // Check any other key in currentUpdate mentioned in error
      for (const col of Object.keys(currentUpdate)) {
        if (errLower.includes(col.toLowerCase())) {
          delete currentUpdate[col];
          pruned = true;
          break;
        }
      }

      if (!pruned) break;
    }

    if (updateError) throw updateError;
    const data = updateResult;

    if (data) {
      const savedNum = data.contact_number || data.contact_phone || data.phone || (rawPhone ? String(rawPhone).trim() : null);
      data.phone = savedNum;
      data.contact_number = savedNum;
      data.contact_phone = savedNum;
    }

    // 2. Synchronize linked lead record if exists
    try {
      const leadSync = {};
      if (name !== undefined) leadSync.name = name;
      if (contact_title !== undefined) leadSync.contact_title = contact_title ? String(contact_title).trim() : 'Mr.';
      if (contact_person !== undefined) leadSync.contact_person = contact_person ? String(contact_person).trim() : null;
      if (contact_designation !== undefined) leadSync.contact_designation = contact_designation ? String(contact_designation).trim() : null;
      if (rawPhone !== undefined) {
        const cleanP = rawPhone ? String(rawPhone).trim() : null;
        leadSync.phone = cleanP;
        leadSync.contact_number = cleanP;
      }
      if (contact_email !== undefined || email !== undefined) {
        const em = contact_email || email;
        leadSync.email = em ? String(em).trim().toLowerCase() : null;
      }
      if (address !== undefined) leadSync.address = address ? String(address).trim() : null;
      if (city !== undefined) leadSync.city = city ? String(city).trim() : null;
      if (state !== undefined) leadSync.state = state ? String(state).trim() : null;
      if (pincode !== undefined) leadSync.pincode = pincode ? String(pincode).trim() : null;
      if (country !== undefined) leadSync.country = country ? String(country).trim() : 'India';
      if (industry_id !== undefined) leadSync.industry_id = industry_id;
      if (req.body.branch_id !== undefined) leadSync.branch_id = req.body.branch_id ? parseInt(req.body.branch_id, 10) : null;
      if (req.body.zone_id !== undefined) leadSync.zone_id = req.body.zone_id ? parseInt(req.body.zone_id, 10) : null;

      if (Object.keys(leadSync).length > 0) {
        await supabase.from('leads').update(leadSync).eq('organization_id', id);
      }
    } catch (leadSyncErr) {
      console.warn('[updateOrganization] Lead sync notice:', leadSyncErr.message);
    }

    // 3. Log the action
    if (req.user?.id) {
      await logAction(req.user.id, "UPDATE", "organization", id, {
        updated_fields: Object.keys(updatePayload),
      });
    }

    res.json({ success: true, data });
  } catch (err) {
    if (createdUserId) {
      try {
        await supabase.from("user_profiles").delete().eq("id", createdUserId);
      } catch (_) {}
    }
    res.status(500).json({ error: err.message });
  }
};

exports.getOrganizationDetails = async (req, res) => {
  const { id } = req.params;
  const userOrgId = req.user?.organizationId;
  if (userOrgId && String(userOrgId) !== String(id)) {
    return res.status(403).json({
      error: "Access Denied: You cannot view another organization's details",
    });
  }
  if (!(await canSeeOrganization(req, id))) {
    return res.status(403).json({ error: "Access Denied: this customer is not assigned to you" });
  }
  try {
    // 1. Get Departments
    let { data: departments } = await supabase
      .from("departments")
      .select("*")
      .eq("organization_id", id);

    // If customer has no departments, auto-create default 'Main' department
    if (!departments || departments.length === 0) {
      try {
        const { data: defaultDept } = await supabase
          .from("departments")
          .insert([
            {
              organization_id: id,
              name: "Main",
              section: "Main",
            },
          ])
          .select("*")
          .single();

        if (defaultDept) {
          departments = [defaultDept];
          // Assign any unassigned members of this customer to the default Main department
          await supabase
            .from("registry_members")
            .update({ department_id: defaultDept.id })
            .eq("organization_id", id)
            .is("department_id", null);
        }
      } catch (deptErr) {
        console.warn("[getOrganizationDetails] Could not create default Main department:", deptErr.message);
      }
    } else {
      // If customer has departments, make sure any unassigned members are assigned to 'Main' if Main exists
      const mainDept = (departments || []).find(
        (d) => (d.name || "").trim().toLowerCase() === "main"
      );
      if (mainDept) {
        await supabase
          .from("registry_members")
          .update({ department_id: mainDept.id })
          .eq("organization_id", id)
          .is("department_id", null);
      }
    }

    const enrichedDepartments = (departments || [])
      .map((d) => ({
        ...d,
        division: d.section,
      }))
      .sort((a, b) => {
        const sa = Number(a.sort_order ?? 0);
        const sb = Number(b.sort_order ?? 0);
        if (sa !== sb) return sa - sb;
        return new Date(a.created_at || 0).getTime() - new Date(b.created_at || 0).getTime();
      });

    // 2. Get Members and Measurement Status
    const { data: members } = await supabase
      .from("registry_members")
      .select("id")
      .eq("organization_id", id);

    let completed = 0;
    let pending = 0;

    if (members && members.length > 0) {
      const memberIds = members.map((m) => m.id);
      const { data: measurements } = await supabase
        .from("measurements")
        .select("member_id, status")
        .in("member_id", memberIds);

      const measuredMemberIds = new Set();
      if (measurements) {
        measurements.forEach((m) => {
          if (m.member_id) {
            measuredMemberIds.add(String(m.member_id));
          }
        });
      }

      completed = measuredMemberIds.size;
      pending = Math.max(0, members.length - completed);
    }

    // 3. Get Orders
    const { data: orders } = await supabase
      .from("orders")
      .select(
        "*, quotations!inner(id, quotation_no, title, final_quote_value, organization_id)",
      )
      .eq("quotations.organization_id", id);

    // 4. Get Organization Details
    let orgData = null;
    try {
      const { data: oRow } = await supabase
        .from("organizations")
        .select("*, industries(name)")
        .eq("id", id)
        .maybeSingle();
      if (oRow) {
        const resolvedNum = oRow.contact_number || oRow.contact_phone || oRow.phone || null;
        const resolvedEmail = oRow.contact_email || oRow.email || null;
        orgData = {
          ...oRow,
          phone: resolvedNum,
          contact_number: resolvedNum,
          contact_phone: resolvedNum,
          email: resolvedEmail,
          contact_email: resolvedEmail,
          is_b2b: Boolean(oRow.is_b2b || (oRow.gst_number && String(oRow.gst_number).trim() !== '')),
          credit_period_days: oRow.credit_period_days !== undefined && oRow.credit_period_days !== null ? oRow.credit_period_days : 30
        };
      }
    } catch (oErr) {
      console.warn("[getOrganizationDetails] Could not fetch org header:", oErr.message);
    }

    res.json({
      success: true,
      organization: orgData,
      departments: enrichedDepartments,
      entities: members || [],
      measurements: {
        total: members ? members.length : 0,
        completed,
        pending,
      },
      orders: orders || [],
    });
  } catch (err) {
    if (createdUserId) {
      try {
        await supabase.from("user_profiles").delete().eq("id", createdUserId);
      } catch (_) {}
    }
    res.status(500).json({ error: err.message });
  }
};

exports.getAssignedStaff = async (req, res) => {
  const { id } = req.params;
  const userOrgId = req.user?.organizationId;
  if (userOrgId && String(userOrgId) !== String(id)) {
    return res.status(403).json({
      error:
        "Access Denied: You cannot view another organization's assigned staff",
    });
  }
  try {
    const { data, error } = await supabase
      .from("organization_staff")
      .select(
        `
        id,
        employee_id,
        assigned_at,
        employees (
          full_name,
          employee_id,
          department
        )
      `,
      )
      .eq("organization_id", id);

    if (error) throw error;
    res.json({ success: true, data });
  } catch (err) {
    if (createdUserId) {
      try {
        await supabase.from("user_profiles").delete().eq("id", createdUserId);
      } catch (_) {}
    }
    res.status(500).json({ error: err.message });
  }
};

exports.assignStaff = async (req, res) => {
  const { id } = req.params;
  const { employee_ids } = req.body; // Array of employee IDs

  try {
    if (!Array.isArray(employee_ids)) {
      return res.status(400).json({ error: "employee_ids must be an array" });
    }

    // Prepare inserts
    const inserts = employee_ids.map((empId) => ({
      organization_id: id,
      employee_id: empId,
    }));

    // First delete existing assignments for these employees in this org to avoid unique constraint errors?
    // Actually, it's better to just delete all current assignments and re-insert, or handle it properly.
    // We will do a full sync: delete all existing, insert new ones.
    const { error: deleteError } = await supabase
      .from("organization_staff")
      .delete()
      .eq("organization_id", id);

    if (deleteError) throw deleteError;

    if (inserts.length > 0) {
      const { data, error } = await supabase
        .from("organization_staff")
        .insert(inserts)
        .select();
      if (error) throw error;
    }

    res.json({ success: true, message: "Staff assignments updated" });
  } catch (err) {
    if (createdUserId) {
      try {
        await supabase.from("user_profiles").delete().eq("id", createdUserId);
      } catch (_) {}
    }
    res.status(500).json({ error: err.message });
  }
};

exports.deleteOrganization = async (req, res) => {
  const { id } = req.params;
  try {
    const { data: org } = await supabase
      .from("organizations")
      .select("user_id")
      .eq("id", id)
      .single();

    const { error } = await supabase
      .from("organizations")
      .delete()
      .eq("id", id);

    if (error) throw error;

    if (org?.user_id) {
      await supabase.from("user_profiles").delete().eq("id", org.user_id);
    }

    // 4. Log the action
    await logAction(req.user.id, "DELETE", "organization", id, { org_id: id });

    res.json({ success: true });
  } catch (err) {
    if (createdUserId) {
      try {
        await supabase.from("user_profiles").delete().eq("id", createdUserId);
      } catch (_) {}
    }
    res.status(500).json({ error: err.message });
  }
};

exports.resetPassword = async (req, res) => {
  const { id } = req.params;
  try {
    const { data: org } = await supabase
      .from("organizations")
      .select("user_id, user_profiles(username, email)")
      .eq("id", id)
      .single();

    if (!org?.user_id) throw new Error("Organization has no login account");

    const newPassword = generatePassword();
    await supabase
      .from("user_profiles")
      .update({ password: newPassword })
      .eq("id", org.user_id);

    res.json({
      success: true,
      newPassword,
      username: org.user_profiles?.username || org.user_profiles?.email,
    });
  } catch (err) {
    if (createdUserId) {
      try {
        await supabase.from("user_profiles").delete().eq("id", createdUserId);
      } catch (_) {}
    }
    res.status(500).json({ error: err.message });
  }
};

// Safe date parsing helper to avoid timezone offset shifts
function parseLedgerDateToMidnight(dateInput) {
  if (!dateInput) return null;
  if (dateInput instanceof Date) {
    if (isNaN(dateInput.getTime())) return null;
    return new Date(dateInput.getFullYear(), dateInput.getMonth(), dateInput.getDate());
  }
  if (typeof dateInput === 'string') {
    const datePart = dateInput.split('T')[0].trim();
    const match = datePart.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (match) {
      const year = parseInt(match[1], 10);
      const month = parseInt(match[2], 10) - 1;
      const day = parseInt(match[3], 10);
      return new Date(year, month, day);
    }
    const parsed = new Date(dateInput);
    if (!isNaN(parsed.getTime())) {
      return new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate());
    }
  }
  return null;
}

function formatLedgerDateOnly(d) {
  if (!d || isNaN(d.getTime())) return '';
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function calculateLedgerDueInfo(invoiceDate, creditPeriodDays, paymentStatus, balanceAmount, explicitDueDate) {
  if (paymentStatus === "Paid" || paymentStatus === "Fully Paid" || Number(balanceAmount) <= 0) {
    return {
      due_status: "Paid",
      due_label: "Paid in Full",
      diff_days: 0,
      days_overdue: 0,
      days_remaining: 0,
      is_due_today: false,
      is_overdue: false,
    };
  }

  const period = parseInt(creditPeriodDays, 10) || 30;

  // Primary: calculate directly against the explicit invoice due date
  let dueMidnight = parseLedgerDateToMidnight(explicitDueDate);

  // Fallback if due_date is not explicitly present: calculate from invoiceDate + creditPeriodDays
  if (!dueMidnight) {
    const invMidnight = parseLedgerDateToMidnight(invoiceDate) || parseLedgerDateToMidnight(new Date());
    dueMidnight = new Date(invMidnight.getTime() + period * 24 * 60 * 60 * 1000);
  }

  const today = new Date();
  const todayMidnight = new Date(today.getFullYear(), today.getMonth(), today.getDate());

  const msPerDay = 24 * 60 * 60 * 1000;
  const diffDays = Math.round((todayMidnight.getTime() - dueMidnight.getTime()) / msPerDay);

  let due_status = "Active";
  let due_label = `${Math.abs(diffDays)} days remaining`;

  if (diffDays === 0) {
    due_status = "Due";
    due_label = "Due Today";
  } else if (diffDays > 0) {
    due_status = "Overdue";
    due_label = `Overdue by ${diffDays} day${diffDays === 1 ? "" : "s"}`;
  }

  return {
    due_status,
    due_label,
    diff_days: diffDays,
    days_overdue: diffDays > 0 ? diffDays : 0,
    days_remaining: diffDays < 0 ? Math.abs(diffDays) : 0,
    due_date: formatLedgerDateOnly(dueMidnight),
    is_due_today: diffDays === 0,
    is_overdue: diffDays > 0,
  };
}

// Phase 1 Option B: Customer Account Ledger Statement
exports.getOrganizationLedger = async (req, res) => {
  const { id } = req.params;
  const userOrgId = req.user?.organizationId;
  const userRole = (req.user?.role || "").toLowerCase();

  if (
    req.user?.memberId ||
    ["entity", "student", "member"].includes(userRole)
  ) {
    return res.status(403).json({
      error:
        "Access Denied: Individual members cannot view organization financial ledgers",
    });
  }

  if (userOrgId && String(userOrgId) !== String(id)) {
    return res.status(403).json({
      error: "Access Denied: You cannot view another organization's ledger",
    });
  }
  try {
    // 1. Fetch organization master details
    let org = null;
    try {
      const { data: orgWithCredit } = await supabase
        .from("organizations")
        .select("id, name, customer_code, address, credit_period_days, created_at, industries(name)")
        .eq("id", id)
        .single();
      org = orgWithCredit;
    } catch (e) {
      // Fallback if credit_period_days not yet in schema cache
      const { data: orgBasic } = await supabase
        .from("organizations")
        .select("id, name, customer_code, address, created_at, industries(name)")
        .eq("id", id)
        .single();
      org = orgBasic;
    }

    if (!org) {
      return res.status(404).json({ error: "Organization not found" });
    }

    // 2. Fetch all quotations for this organization
    const { data: quotations } = await supabase
      .from("quotations")
      .select(
        "id, quotation_no, title, final_quote_value, paid_amount, status, created_at",
      )
      .eq("organization_id", id);

    const quotationIds = (quotations || []).map((q) => q.id);

    // 3. Fetch all orders for this organization
    let orders = [];
    if (quotationIds.length > 0) {
      const { data: ordersData } = await supabase
        .from("orders")
        .select("id, quotation_id, order_no, status, created_at")
        .in("quotation_id", quotationIds);
      orders = ordersData || [];
    }
    const orderIds = orders.map((o) => o.id);

    // 4. Fetch all invoices for these orders or quotations or matching customer name or organization_id
    const invMap = new Map();
    try {
      const { data: directOrgInvoices } = await supabase
        .from("invoices")
        .select("*, invoice_items(*)")
        .eq("organization_id", id);
      (directOrgInvoices || []).forEach((i) => invMap.set(i.id, i));
    } catch (e) {
      // organization_id may not exist yet in postgrest cache
    }

    if (quotationIds.length > 0) {
      const { data: qInvoices } = await supabase
        .from("invoices")
        .select("*, invoice_items(*)")
        .in("quotation_id", quotationIds);
      (qInvoices || []).forEach((i) => invMap.set(i.id, i));
    }
    if (orderIds.length > 0) {
      const { data: oInvoices } = await supabase
        .from("invoices")
        .select("*, invoice_items(*)")
        .in("order_id", orderIds);
      (oInvoices || []).forEach((i) => invMap.set(i.id, i));
    }
    const { data: nameInvoices } = await supabase
      .from("invoices")
      .select("*, invoice_items(*)")
      .ilike("customer_name", org.name);
    (nameInvoices || []).forEach((i) => invMap.set(i.id, i));

    const invoices = Array.from(invMap.values());

    // 5. Fetch all payments for these quotations or orders
    const payMap = new Map();
    if (quotationIds.length > 0) {
      const { data: payData } = await supabase
        .from("payments")
        .select(
          "id, quotation_id, order_id, amount, payment_method, reference_no, notes, paid_at, created_at",
        )
        .in("quotation_id", quotationIds);
      (payData || []).forEach(p => payMap.set(p.id, p));
    }
    if (orderIds.length > 0) {
      const { data: orderPayData } = await supabase
        .from("payments")
        .select(
          "id, quotation_id, order_id, amount, payment_method, reference_no, notes, paid_at, created_at",
        )
        .in("order_id", orderIds);
      (orderPayData || []).forEach(p => payMap.set(p.id, p));
    }
    const payments = Array.from(payMap.values());

    // 6. Build combined chronological ledger transactions
    const rawTransactions = [];

    // Map Invoices as Debits (commercial credit billings)
    invoices.forEach((inv) => {
      const amount = parseFloat(inv.total_amount || 0);
      const linkedOrder = orders.find((o) => o.id === inv.order_id);
      const linkedQuote = (quotations || []).find(
        (q) => q.id === inv.quotation_id || (linkedOrder && q.id === linkedOrder.quotation_id),
      );
      const orderRef =
        linkedOrder?.order_no || linkedQuote?.quotation_no || (inv.sale_type === 'retail' ? "Retail Direct" : "Direct");

      // Calculate payments and credits matching this invoice or its order/quotation
      const matchingPayments = payments.filter(p => 
        (inv.order_id && p.order_id === inv.order_id) ||
        (linkedQuote && p.quotation_id === linkedQuote.id) ||
        (inv.invoice_number && p.reference_no === inv.invoice_number)
      );
      const paymentsSum = matchingPayments.reduce((s, p) => s + parseFloat(p.amount || 0), 0);
      const quotePaid = parseFloat(linkedQuote?.paid_amount || 0);
      const totalCredits = Math.max(paymentsSum, quotePaid, parseFloat(inv.paid_amount || 0));
      const paid = Math.min(amount, totalCredits > 0 ? totalCredits : ((inv.status === 'Fully Paid' || inv.status === 'Paid') ? amount : 0));
      const remainingDue = Math.max(0, amount - paid);

      const effectiveStatus = remainingDue <= 0 && amount > 0
        ? 'Fully Paid'
        : (paid > 0 ? 'Partially Paid' : (inv.payment_status || inv.status || 'Unpaid'));

      inv.paid_amount = paid;
      inv.existing_credits = paid;
      inv.due_amount = remainingDue;
      inv.remaining_amount = remainingDue;
      inv.payment_status = effectiveStatus;
      inv.status = effectiveStatus;

      const orgCreditPeriod = org.credit_period_days || 30;
      const invCreditPeriod = inv.credit_period_days || orgCreditPeriod;
      const invDate = inv.invoice_date || inv.created_at;
      const dueInfo = calculateLedgerDueInfo(
        invDate,
        invCreditPeriod,
        effectiveStatus,
        remainingDue,
        inv.due_date
      );

      rawTransactions.push({
        id: `INV-${inv.id}`,
        raw_id: inv.id,
        date: invDate,
        type: "INVOICE",
        reference_no: inv.invoice_number || inv.invoice_no,
        description: inv.sale_type === "retail" ? `Retail Tax Invoice (Manual)` : `Bulk Order Invoice for ${orderRef}`,
        order_ref: orderRef,
        sale_type: inv.sale_type || (linkedOrder ? "bulk" : "retail"),
        credit_period_days: invCreditPeriod,
        due_date: inv.due_date || dueInfo.due_date,
        due_status: dueInfo.due_status,
        due_label: dueInfo.due_label,
        days_overdue: dueInfo.days_overdue,
        days_remaining: dueInfo.days_remaining,
        is_due_today: dueInfo.is_due_today,
        is_overdue: dueInfo.is_overdue,
        debit: amount,
        credit: 0,
        status: inv.payment_status || inv.status || "Unpaid",
        payment_mode: null,
        notes: inv.notes,
      });
    });

    // Debits to the customer account ledger are strictly from generated invoices, NOT un-invoiced orders or quotations.

    // Map Payments as Credits (amount received)
    payments.forEach((pay) => {
      const amount = parseFloat(pay.amount || 0);
      const linkedQuote = (quotations || []).find(
        (q) => q.id === pay.quotation_id,
      );
      const linkedOrder = orders.find(
        (o) => o.quotation_id === pay.quotation_id,
      );
      const orderRef =
        linkedOrder?.order_no ||
        linkedQuote?.quotation_no ||
        "Quotation Deposit";

      rawTransactions.push({
        id: `PAY-${pay.id}`,
        raw_id: pay.id,
        date: pay.paid_at || pay.created_at,
        type: "PAYMENT",
        reference_no: pay.reference_no || `REC-${pay.id}`,
        description: `Payment Received (${pay.payment_method || "Bank/Cash"}) for ${orderRef}`,
        order_ref: orderRef,
        debit: 0,
        credit: amount,
        status: "Received",
        payment_mode: pay.payment_method,
        notes: pay.notes,
      });
    });

    // Sort transactions chronologically (oldest to newest)
    rawTransactions.sort(
      (a, b) => new Date(a.date).getTime() - new Date(b.date).getTime(),
    );

    // Calculate running balance
    let currentBalance = 0;
    const transactions = rawTransactions.map((tx) => {
      currentBalance = currentBalance + tx.debit - tx.credit;
      return {
        ...tx,
        running_balance: Math.round(currentBalance * 100) / 100,
      };
    });

    // 7. Calculate summary totals
    const totalInvoiced = rawTransactions.reduce(
      (sum, tx) => sum + tx.debit,
      0,
    );
    const totalPaid = rawTransactions.reduce((sum, tx) => sum + tx.credit, 0);
    const outstandingBalance =
      Math.round((totalInvoiced - totalPaid) * 100) / 100;

    let settlementStatus = "Settled";
    if (outstandingBalance > 0) {
      settlementStatus = totalPaid > 0 ? "Partially Paid" : "Unpaid";
    } else if (outstandingBalance < 0) {
      settlementStatus = "Credit Balance";
    }

    const creditAmount = Math.max(0, Math.round((totalPaid - totalInvoiced) * 100) / 100);

    res.json({
      success: true,
      organization: {
        id: org.id,
        name: org.name,
        customer_code: org.customer_code,
        address: org.address,
        credit_period_days: org.credit_period_days || 30,
        phone: null,
        email: null,
        industry: org.industries?.name || "General",
        created_at: org.created_at,
      },
      summary: {
        total_invoiced: Math.round(totalInvoiced * 100) / 100,
        total_paid: Math.round(totalPaid * 100) / 100,
        outstanding_balance: outstandingBalance,
        credits: creditAmount,
        credit_balance: creditAmount,
        settlement_status: settlementStatus,
        total_orders: orders.length,
        total_invoices: invoices.length,
        total_payments: payments.length,
      },
      transactions,
      invoices: invoices.map((inv) => {
        const linkedOrder = orders.find((o) => o.id === inv.order_id);
        return {
          ...inv,
          order_no: linkedOrder?.order_no || (inv.sale_type === 'retail' ? 'Retail Direct' : null)
        };
      }),
      orders: orders || [],
      payments: payments.map(p => {
        const linkedQuote = (quotations || []).find(q => q.id === p.quotation_id);
        const linkedOrder = orders.find(o => o.id === p.order_id || (p.quotation_id && o.quotation_id === p.quotation_id));
        const linkedInvoice = invoices.find(i => (p.order_id && i.order_id === p.order_id) || (linkedOrder && i.order_id === linkedOrder.id));
        return {
          ...p,
          quotation_no: linkedQuote?.quotation_no,
          order_no: linkedOrder?.order_no,
          invoice_no: linkedInvoice?.invoice_number || linkedInvoice?.invoice_no
        };
      }),
    });
  } catch (err) {
    if (createdUserId) {
      try {
        await supabase.from("user_profiles").delete().eq("id", createdUserId);
      } catch (_) {}
    }
    res.status(500).json({ error: err.message });
  }
};

// Double-Entry Financial Journal Vouchers for Organizations
exports.getOrganizationJournals = async (req, res) => {
  const { id } = req.params;
  try {
    const { data, error } = await supabase
      .from('journal_entries')
      .select('*, journal_entry_lines(*)')
      .eq('organization_id', id)
      .order('date', { ascending: false });

    if (error) {
      // Return empty array gracefully if table is not yet created in Supabase
      console.warn('Could not query journal_entries:', error.message);
      return res.json({ success: true, journals: [] });
    }

    const formatted = (data || []).map(j => {
      const rows = j.journal_entry_lines || [];
      const debited = rows.filter(r => (parseFloat(r.debit) || 0) > 0).map(r => r.account);
      const credited = rows.filter(r => (parseFloat(r.credit) || 0) > 0).map(r => r.account);
      return {
        id: j.id,
        journal_no: j.journal_no,
        reference_no: j.reference_no,
        title: j.title,
        date: j.date,
        notes: j.notes,
        currency: j.currency,
        total_debit: parseFloat(j.total_debit) || 0,
        total_credit: parseFloat(j.total_credit) || 0,
        status: j.status || 'Posted',
        account_summary: debited[0] ? `${debited[0]} (Dr)` : 'Custom Journal',
        offset_summary: credited[0] ? `${credited[0]} (Cr)` : 'General Ledger',
        rows: rows,
        created_at: j.created_at
      };
    });

    res.json({ success: true, journals: formatted });
  } catch (err) {
    console.error('getOrganizationJournals error:', err);
    res.json({ success: true, journals: [] });
  }
};

exports.createOrganizationJournal = async (req, res) => {
  const { id } = req.params;
  const {
    journal_no,
    reference_no,
    title,
    date,
    notes,
    currency,
    rows,
    total_debit,
    total_credit
  } = req.body;

  try {
    if (!title || !title.trim()) {
      return res.status(400).json({ error: 'Journal title is required' });
    }
    if (!notes || !notes.trim()) {
      return res.status(400).json({ error: 'Notes / narration is required' });
    }
    if (!Array.isArray(rows) || rows.length < 2) {
      return res.status(400).json({ error: 'Double-entry journal requires at least two account lines' });
    }

    const debitTotal = parseFloat(total_debit) || 0;
    const creditTotal = parseFloat(total_credit) || 0;
    const difference = Math.abs(debitTotal - creditTotal);

    if (debitTotal <= 0 || creditTotal <= 0 || difference > 0.01) {
      return res.status(400).json({ error: 'Journal must be balanced! Debits must equal Credits.' });
    }

    // A customer journal is numbered under the customer's branch (fallback: user's branch, then HQ)
    let jvBranch = null;
    if (!(journal_no && journal_no.trim())) {
      const { data: jvOrg } = await supabase.from('organizations').select('branch_id').eq('id', id).maybeSingle();
      jvBranch = jvOrg?.branch_id || req.user?.branchId || 1;
    }
    const finalJournalNo = journal_no && journal_no.trim()
      ? journal_no.trim()
      : await generateNextDocumentNumber(supabase, {
          prefix: 'JV',
          table: 'journal_entries',
          column: 'journal_no',
          branch: jvBranch,
          date: date || new Date()
        });

    const { data: journal, error: jError } = await supabase
      .from('journal_entries')
      .insert([
        {
          organization_id: id,
          journal_no: finalJournalNo,
          reference_no: reference_no ? reference_no.trim() : null,
          title: title.trim(),
          date: date || new Date().toISOString().split('T')[0],
          notes: notes.trim(),
          currency: currency || 'INR - Indian Rupee',
          total_debit: debitTotal,
          total_credit: creditTotal,
          status: 'Posted',
          created_by: req.user?.id || null
        }
      ])
      .select()
      .single();

    if (jError) {
      console.error('Failed to create journal_entries header:', jError);
      return res.status(500).json({ error: jError.message });
    }

    const lineInserts = rows.map(r => ({
      journal_id: journal.id,
      account: r.account,
      description: r.description ? r.description.trim() : null,
      contact: r.contact ? r.contact.trim() : null,
      debit: parseFloat(r.debit) || 0,
      credit: parseFloat(r.credit) || 0
    }));

    const { error: lineError } = await supabase
      .from('journal_entry_lines')
      .insert(lineInserts);

    if (lineError) {
      console.error('Failed to insert journal_entry_lines:', lineError);
      return res.status(500).json({ error: lineError.message });
    }

    const debited = lineInserts.filter(r => r.debit > 0).map(r => r.account);
    const credited = lineInserts.filter(r => r.credit > 0).map(r => r.account);

    res.status(201).json({
      success: true,
      journal: {
        ...journal,
        account_summary: debited[0] ? `${debited[0]} (Dr)` : 'Custom Journal',
        offset_summary: credited[0] ? `${credited[0]} (Cr)` : 'General Ledger',
        rows: lineInserts
      }
    });
  } catch (err) {
    console.error('createOrganizationJournal error:', err);
    res.status(500).json({ error: err.message });
  }
};

// Organization Commercial / Job Expenses (Manual & Final-SO Entry)
exports.getOrganizationExpenses = async (req, res) => {
  const { id } = req.params;
  try {
    const { data, error } = await supabase
      .from('record_activity_logs')
      .select('*')
      .eq('entity_type', 'OrganizationExpense')
      .eq('entity_id', id)
      .order('created_at', { ascending: false });

    if (error) {
      console.warn('Could not query expenses from record_activity_logs:', error.message);
      return res.json({ success: true, expenses: [] });
    }

    const expenses = (data || []).map(row => ({
      id: `EXP-MAN-${row.id}`,
      db_id: row.id,
      voucher_no: row.details?.voucher_no || `EXP-M-${row.id}`,
      expense_ref: row.details?.voucher_no || `EXP-M-${row.id}`,
      date: row.details?.date || row.created_at,
      category: row.details?.category || 'General Direct Expense',
      so_no: row.details?.so_no || '—',
      order_no: row.details?.so_no || '—',
      order_id: row.details?.order_id || null,
      quotation_id: row.details?.quotation_id || null,
      linked_ref: row.details?.so_no || '—',
      customer_name: row.details?.customer_name || '—',
      sales_person: row.details?.sales_person || 'Unassigned',
      payment_mode: row.details?.payment_mode || 'Cash',
      description: row.details?.description || 'Manual Expense Entry',
      amount: parseFloat(row.details?.amount || 0),
      status: row.details?.status || 'Paid',
      auto_generated: Boolean(row.details?.auto_generated),
      is_manual: !row.details?.auto_generated,
      created_at: row.created_at
    }));

    res.json({ success: true, expenses });
  } catch (err) {
    console.error('getOrganizationExpenses error:', err);
    res.json({ success: true, expenses: [] });
  }
};

exports.createOrganizationExpense = async (req, res) => {
  const { id } = req.params;
  const {
    voucher_no,
    date,
    category,
    so_no,
    customer_name,
    sales_person,
    payment_mode,
    description,
    amount,
    status
  } = req.body;

  try {
    const { isFinalSalesOrderStatus } = require('../utils/soExpenses');
    const parsedAmount = parseFloat(amount);
    if (isNaN(parsedAmount) || parsedAmount <= 0) {
      return res.status(400).json({ error: 'Valid expense amount is required' });
    }
    if (!description || !description.trim()) {
      return res.status(400).json({ error: 'Expense description is required' });
    }

    const trimmedSoNo = String(so_no || '').trim();
    if (!trimmedSoNo) {
      return res.status(400).json({ error: 'Sales Order No. is required. Expenses can only be recorded against a final Sales Order.' });
    }

    // Verify so_no matches a final Sales Order belonging to this organization (never a quotation or draft/unapproved SO)
    const { data: orgQuotes } = await supabase
      .from('quotations')
      .select('id')
      .eq('organization_id', id);
    const quoteIds = (orgQuotes || []).map(q => q.id);

    let matchedFinalOrder = null;
    if (quoteIds.length > 0) {
      const { data: matchingOrders } = await supabase
        .from('orders')
        .select('id, order_no, status, quotation_id')
        .in('quotation_id', quoteIds)
        .eq('order_no', trimmedSoNo);
      matchedFinalOrder = (matchingOrders || []).find(o => isFinalSalesOrderStatus(o.status)) || null;
    }

    if (!matchedFinalOrder) {
      return res.status(400).json({
        error: `Expenses can only be recorded against a final approved Sales Order for this customer (invalid or non-final ref: "${trimmedSoNo}").`
      });
    }

    const expVoucher = voucher_no && voucher_no.trim()
      ? voucher_no.trim()
      : `EXP-M-${Date.now().toString().slice(-6)}`;

    const details = {
      voucher_no: expVoucher,
      date: date || new Date().toISOString(),
      category: (category && category.trim()) || 'General Direct Expense',
      so_no: matchedFinalOrder.order_no,
      order_id: matchedFinalOrder.id,
      quotation_id: matchedFinalOrder.quotation_id || null,
      customer_name: (customer_name && customer_name.trim()) || null,
      sales_person: (sales_person && sales_person.trim()) || null,
      payment_mode: payment_mode || 'Bank Transfer',
      description: description.trim(),
      amount: parsedAmount,
      status: status || 'Paid',
      auto_generated: false
    };

    const { data, error } = await supabase
      .from('record_activity_logs')
      .insert([{
        entity_type: 'OrganizationExpense',
        entity_id: parseInt(id, 10),
        action: 'EXPENSE_RECORDED',
        performed_by: String(req.user?.id || 1),
        details,
        attachments: []
      }])
      .select()
      .single();

    if (error) {
      console.error('createOrganizationExpense error:', error);
      return res.status(500).json({ error: error.message });
    }

    res.status(201).json({
      success: true,
      expense: {
        id: `EXP-MAN-${data.id}`,
        db_id: data.id,
        ...details,
        order_no: details.so_no,
        linked_ref: details.so_no,
        expense_ref: details.voucher_no,
        is_manual: true,
        created_at: data.created_at
      }
    });
  } catch (err) {
    console.error('createOrganizationExpense error:', err);
    res.status(500).json({ error: err.message });
  }
};

exports.updateOrganizationNotes = async (req, res) => {
  const { id } = req.params;
  const role = String(req.user?.role || '').toLowerCase();
  if (
    req.user?.memberId ||
    req.user?.organizationId ||
    ['entity', 'student', 'member', 'organisation', 'organization', 'school', 'customer'].includes(role)
  ) {
    return res.status(403).json({ error: 'Only internal staff can edit customer notes.' });
  }

  try {
    const notesVal = req.body?.notes !== undefined && req.body?.notes !== null ? String(req.body.notes) : '';
    const { data, error } = await supabase
      .from('organizations')
      .update({ notes: notesVal, updated_at: new Date().toISOString() })
      .eq('id', id)
      .select('id, notes')
      .single();

    if (error) throw error;
    res.json({ success: true, notes: data?.notes ?? notesVal });
  } catch (err) {
    if (createdUserId) {
      try {
        await supabase.from("user_profiles").delete().eq("id", createdUserId);
      } catch (_) {}
    }
    res.status(500).json({ error: err.message });
  }
};
