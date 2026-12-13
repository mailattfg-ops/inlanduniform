const supabase = require('../config/supabase');
const { generateNextDocumentNumber } = require('../utils/documentNumberGenerator');

function sanitizeGender(raw) {
  const clean = String(raw || '').trim();
  return clean || 'All';
}

function normalizeComponents(rawComponents) {
  if (!Array.isArray(rawComponents)) return [];
  return rawComponents
    .map((c) => {
      const addFabs = Array.isArray(c.additional_fabrics)
        ? c.additional_fabrics
            .map((af) => ({
              fabric_id: af.fabric_id || null,
              fabric_name: String(af.fabric_name || '').trim() || 'Additional Fabric',
              base_meters_58: af.base_meters_58 !== undefined ? Math.max(0, parseFloat(af.base_meters_58 || 0) || 0) : undefined,
              meters_per_piece: Math.max(0, parseFloat(af.meters_per_piece || 0) || 0),
              rate_per_meter: Math.max(0, parseFloat(af.rate_per_meter || 0) || 0),
              length_source: af.length_source || undefined,
            }))
            .filter((af) => af.meters_per_piece > 0)
        : [];
      const trimsList = Array.isArray(c.trims)
        ? c.trims
            .map((tr) => ({
              trim_id: tr.trim_id || null,
              trim_name: String(tr.trim_name || '').trim() || 'Trim',
              category: tr.category || null,
              uom: tr.uom || 'Pcs',
              qty_per_piece: Math.max(0, parseFloat(tr.qty_per_piece || 0) || 0),
              unit_price: Math.max(0, parseFloat(tr.unit_price || 0) || 0),
            }))
            .filter((tr) => tr.qty_per_piece > 0)
        : [];
      return {
        product_id: c.product_id || null,
        art_number: c.art_number || '',
        product_name: String(c.product_name || '').trim() || 'Garment',
        pieces_per_set: Math.max(1, parseInt(c.pieces_per_set || 1, 10) || 1),
        meters_per_piece: Math.max(0, parseFloat(c.meters_per_piece || 0) || 0),
        base_meters_58: c.base_meters_58 !== undefined ? Math.max(0, parseFloat(c.base_meters_58 || 0) || 0) : undefined,
        length_source: c.length_source || undefined,
        fabric_id: c.fabric_id || null,
        fabric_name: c.fabric_name || null,
        rate_per_meter: Math.max(0, parseFloat(c.rate_per_meter || 0) || 0),
        additional_fabrics: addFabs,
        trims: trimsList,
      };
    })
    .filter((c) => c.meters_per_piece > 0 || (c.additional_fabrics && c.additional_fabrics.length > 0));
}

function computeTotals(components, membersCount, setsPerMember) {
  const metersPerSet = components.reduce((sum, c) => {
    const mainM = c.pieces_per_set * c.meters_per_piece;
    const addM = (c.additional_fabrics || []).reduce(
      (s, af) => s + c.pieces_per_set * (Number(af.meters_per_piece) || 0),
      0
    );
    return sum + mainM + addM;
  }, 0);
  const safeMembers = Math.max(1, parseInt(membersCount || 1, 10) || 1);
  const safeSets = Math.max(1, parseInt(setsPerMember || 1, 10) || 1);
  const totalMeters = Number((safeMembers * safeSets * metersPerSet).toFixed(2));
  return {
    meters_per_set: Number(metersPerSet.toFixed(3)),
    members_count: safeMembers,
    sets_per_member: safeSets,
    total_meters: totalMeters,
  };
}

exports.listDrafts = async (req, res) => {
  const { organization_id } = req.query;
  try {
    let query = supabase
      .from('department_set_fabric_drafts')
      .select(
        `
        *,
        fabrics (id, name, code, brand_name, brand_type, garment_category, shade, width, hsn_code, unit_price, latest_sam),
        quotations (id, quotation_no, status)
      `
      )
      .order('created_at', { ascending: false });

    if (organization_id) {
      query = query.eq('organization_id', organization_id);
    }

    const { data, error } = await query;
    if (error) throw error;
    res.json(data || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.createDraft = async (req, res) => {
  const {
    organization_id,
    department_id,
    department_name,
    gender = 'All',
    draft_name,
    fabric_id,
    members_count = 1,
    sets_per_member = 1,
    components = [],
    rate_per_meter = 0,
  } = req.body || {};

  if (!organization_id || !fabric_id || !String(draft_name || '').trim()) {
    return res.status(400).json({ error: 'Organization, fabric, and draft name are required.' });
  }

  const cleanGender = sanitizeGender(gender);
  const cleanComponents = normalizeComponents(components);
  if (cleanComponents.length === 0) {
    return res.status(400).json({ error: 'At least one garment component with meters > 0 is required.' });
  }

  const totals = computeTotals(cleanComponents, members_count, sets_per_member);

  try {
    const { data, error } = await supabase
      .from('department_set_fabric_drafts')
      .insert([
        {
          organization_id: Number(organization_id),
          department_id: department_id && department_id !== 'main' ? Number(department_id) : null,
          department_name: String(department_name || 'Main').trim(),
          gender: cleanGender,
          draft_name: String(draft_name).trim(),
          fabric_id,
          ...totals,
          components: cleanComponents,
          rate_per_meter: Math.max(0, parseFloat(rate_per_meter || 0) || 0),
          status: 'Draft',
          created_by: req.user?.id && /^\d+$/.test(String(req.user.id)) ? parseInt(req.user.id, 10) : null,
        },
      ])
      .select(
        `
        *,
        fabrics (id, name, code, brand_name, brand_type, garment_category, shade, width, hsn_code, unit_price, latest_sam),
        quotations (id, quotation_no, status)
      `
      )
      .single();

    if (error) throw error;
    res.status(201).json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.updateDraft = async (req, res) => {
  const { id } = req.params;
  const {
    department_id,
    department_name,
    gender,
    draft_name,
    fabric_id,
    members_count,
    sets_per_member,
    components,
    rate_per_meter,
  } = req.body || {};

  try {
    const { data: existing, error: fetchErr } = await supabase
      .from('department_set_fabric_drafts')
      .select('*')
      .eq('id', id)
      .single();

    if (fetchErr || !existing) {
      return res.status(404).json({ error: 'Set fabric draft not found.' });
    }
    if (existing.status === 'Converted') {
      return res.status(400).json({ error: 'Converted drafts cannot be edited directly.' });
    }

    const cleanComponents = components !== undefined ? normalizeComponents(components) : existing.components;
    if (!cleanComponents || cleanComponents.length === 0) {
      return res.status(400).json({ error: 'At least one garment component with meters > 0 is required.' });
    }

    const totals = computeTotals(
      cleanComponents,
      members_count !== undefined ? members_count : existing.members_count,
      sets_per_member !== undefined ? sets_per_member : existing.sets_per_member
    );

    const { data, error } = await supabase
      .from('department_set_fabric_drafts')
      .update({
        department_id:
          department_id !== undefined
            ? department_id && department_id !== 'main'
              ? Number(department_id)
              : null
            : existing.department_id,
        department_name: department_name !== undefined ? String(department_name || 'Main').trim() : existing.department_name,
        gender: gender !== undefined ? sanitizeGender(gender) : existing.gender,
        draft_name: draft_name !== undefined ? String(draft_name).trim() : existing.draft_name,
        fabric_id: fabric_id || existing.fabric_id,
        ...totals,
        components: cleanComponents,
        rate_per_meter:
          rate_per_meter !== undefined
            ? Math.max(0, parseFloat(rate_per_meter || 0) || 0)
            : existing.rate_per_meter,
        updated_at: new Date().toISOString(),
      })
      .eq('id', id)
      .select(
        `
        *,
        fabrics (id, name, code, brand_name, brand_type, garment_category, shade, width, hsn_code, unit_price, latest_sam),
        quotations (id, quotation_no, status)
      `
      )
      .single();

    if (error) throw error;
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.deleteDraft = async (req, res) => {
  const { id } = req.params;
  try {
    const { data: existing } = await supabase
      .from('department_set_fabric_drafts')
      .select('status')
      .eq('id', id)
      .maybeSingle();

    if (!existing) {
      return res.status(404).json({ error: 'Draft not found.' });
    }
    if (existing.status === 'Converted') {
      return res.status(400).json({ error: 'Cannot delete a draft that has already been converted to a quotation.' });
    }

    const { error } = await supabase
      .from('department_set_fabric_drafts')
      .delete()
      .eq('id', id);

    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.convertToQuotation = async (req, res) => {
  const { organization_id, draft_ids, title } = req.body || {};
  if (!organization_id || !Array.isArray(draft_ids) || draft_ids.length === 0) {
    return res.status(400).json({ error: 'Organization ID and at least one draft are required.' });
  }

  try {
    const [{ data: drafts, error: dErr }, { data: org }] = await Promise.all([
      supabase
        .from('department_set_fabric_drafts')
        .select('*, fabrics (id, name, code, brand_name, shade, width, hsn_code, unit_price)')
        .eq('organization_id', organization_id)
        .in('id', draft_ids)
        .eq('status', 'Draft'),
      supabase
        .from('organizations')
        .select('id, name, branch_id')
        .eq('id', organization_id)
        .single(),
    ]);

    if (dErr) throw dErr;
    if (!drafts || drafts.length === 0) {
      return res.status(400).json({ error: 'No eligible unconverted drafts found for conversion.' });
    }

    // Load all fabrics referenced inside components as well so per-garment & additional fabrics resolve cleanly
    const allFabIds = new Set();
    for (const d of drafts) {
      if (d.fabric_id) allFabIds.add(String(d.fabric_id));
      for (const c of Array.isArray(d.components) ? d.components : []) {
        if (c.fabric_id) allFabIds.add(String(c.fabric_id));
        for (const af of Array.isArray(c.additional_fabrics) ? c.additional_fabrics : []) {
          if (af.fabric_id) allFabIds.add(String(af.fabric_id));
        }
      }
    }
    const { data: allFabRows } = allFabIds.size > 0
      ? await supabase.from('fabrics').select('id, name, code, brand_name, shade, width, hsn_code, unit_price').in('id', Array.from(allFabIds))
      : { data: [] };
    const fabricById = new Map((allFabRows || []).map((f) => [String(f.id), f]));

    // Consolidate drafts by fabric_id + rate_per_meter across all garment main + additional fabrics
    const groupsMap = new Map();
    const addToGroup = (fabId, rateVal, metersVal, draftRow, blueprintObj) => {
      if (!fabId || metersVal <= 0) return;
      const fabObj = fabricById.get(String(fabId)) || draftRow.fabrics || {};
      const rate = Number(rateVal || fabObj.unit_price || 0);
      const key = `${fabId}::${rate.toFixed(2)}`;
      if (!groupsMap.has(key)) {
        groupsMap.set(key, {
          fabric_id: fabId,
          fabric: fabObj,
          rate_per_meter: rate,
          total_meters: 0,
          draft_ids: [],
          blueprints: [],
        });
      }
      const g = groupsMap.get(key);
      g.total_meters = Number((g.total_meters + metersVal).toFixed(2));
      if (!g.draft_ids.includes(draftRow.id)) g.draft_ids.push(draftRow.id);
      if (!g.blueprints.some((b) => b.draft_id === blueprintObj.draft_id)) g.blueprints.push(blueprintObj);
    };

    for (const d of drafts) {
      const comps = Array.isArray(d.components) ? d.components : [];
      const blueprint = {
        draft_id: d.id,
        draft_name: d.draft_name,
        department_id: d.department_id,
        department_name: d.department_name,
        gender: d.gender || 'All',
        members_count: Number(d.members_count || 1),
        sets_per_member: Number(d.sets_per_member || 1),
        meters_per_set: Number(d.meters_per_set || 0),
        total_meters: Number(d.total_meters || 0),
        fabric_id: d.fabric_id,
        fabric_name: d.fabrics?.name || 'Fabric',
        components: comps,
      };

      const multiplier = Math.max(1, Number(d.members_count || 1)) * Math.max(1, Number(d.sets_per_member || 1));
      const hasComponentFabrics = comps.some((c) => c.fabric_id || (c.additional_fabrics && c.additional_fabrics.length > 0));

      if (!hasComponentFabrics) {
        addToGroup(d.fabric_id, d.rate_per_meter, Number(d.total_meters || 0), d, blueprint);
      } else {
        for (const c of comps) {
          const pcs = Math.max(1, Number(c.pieces_per_set || 1));
          const compFabId = c.fabric_id || d.fabric_id;
          const compRate = Number(c.rate_per_meter || d.rate_per_meter || 0);
          const mainMeters = multiplier * pcs * Number(c.meters_per_piece || 0);
          addToGroup(compFabId, compRate, mainMeters, d, blueprint);

          for (const af of Array.isArray(c.additional_fabrics) ? c.additional_fabrics : []) {
            const afFabId = af.fabric_id || compFabId;
            const afRate = Number(af.rate_per_meter || compRate || 0);
            const afMeters = multiplier * pcs * Number(af.meters_per_piece || 0);
            addToGroup(afFabId, afRate, afMeters, d, blueprint);
          }
        }
      }
    }

    const groups = Array.from(groupsMap.values());
    const subtotal = groups.reduce((sum, g) => sum + g.total_meters * g.rate_per_meter, 0);
    const quoteBranchId = req.user?.branchId || org?.branch_id || null;

    const quotationNo = await generateNextDocumentNumber(supabase, {
      prefix: 'QT',
      table: 'quotations',
      column: 'quotation_no',
      branch: quoteBranchId || 1,
      date: new Date(),
    });

    const quoteTitle =
      String(title || '').trim() ||
      `Fabric Quotation (${drafts.map((d) => d.department_name).filter((v, i, a) => a.indexOf(v) === i).join(', ')})`;

    const quotePayload = {
      quotation_no: quotationNo,
      title: quoteTitle,
      organization_id: Number(organization_id),
      branch_id: quoteBranchId,
      estimated_expenses: Number(subtotal.toFixed(2)),
      final_quote_value: Number(subtotal.toFixed(2)),
      status: 'Draft',
      metrics_summary: {
        created_by_id: req.user?.id || null,
        created_by_name: req.user?.fullName || req.user?.full_name || null,
        created_by_designation: req.user?.designation || req.user?.role || null,
        source: 'department_set_fabric_drafts',
        set_fabric_draft_ids: drafts.map((d) => d.id),
        pre_tax_subtotal: Number(subtotal.toFixed(2)),
      },
    };

    let { data: quote, error: qErr } = await supabase
      .from('quotations')
      .insert([quotePayload])
      .select()
      .single();

    if (
      qErr &&
      (qErr.message?.includes('estimated_expenses') || qErr.code === 'PGRST204')
    ) {
      const fallbackPayload = { ...quotePayload };
      delete fallbackPayload.estimated_expenses;
      const retryQ = await supabase.from('quotations').insert([fallbackPayload]).select().single();
      quote = retryQ.data;
      qErr = retryQ.error;
    }

    if (qErr) throw qErr;

    const itemRows = groups.map((g) => {
      const breakdown = {
        item_kind: 'FABRIC',
        is_separate_fabric: true,
        is_fabric_only_display: true,
        fabric_id: g.fabric_id,
        fabric_name: g.fabric?.name || 'Fabric',
        fabric_code: g.fabric?.code || null,
        hsn_code: g.fabric?.hsn_code || null,
        product_name: g.fabric?.name || 'Fabric',
        main_fabric_meters: g.total_meters,
        exact_quantity: g.total_meters,
        set_fabric_draft_ids: g.draft_ids,
        set_fabric_blueprints: g.blueprints,
      };
      return {
        quotation_id: quote.id,
        quantity: g.total_meters,
        unit_price: g.rate_per_meter,
        total_price: Number((g.total_meters * g.rate_per_meter).toFixed(2)),
        manual_item_name: g.fabric?.name || 'Fabric',
        is_manual: false,
        size_breakdown: breakdown,
        notes: JSON.stringify(breakdown),
      };
    });

    let { error: itemsErr } = await supabase.from('quotation_items').insert(itemRows);
    if (itemsErr && (itemsErr.code === '22P02' || String(itemsErr.message || '').includes('integer'))) {
      // quotation_items.quantity is INTEGER on some DBs; store exact decimal meters in size_breakdown & round up quantity
      const intRows = itemRows.map((r) => ({
        ...r,
        quantity: Math.max(1, Math.ceil(Number(r.quantity) || 1)),
      }));
      const retryInt = await supabase.from('quotation_items').insert(intRows);
      itemsErr = retryInt.error;
    }
    if (itemsErr) {
      console.warn('[convertToQuotation] Initial quotation_items insert failed:', itemsErr.message);
      const minimalRows = itemRows.map((r) => ({
        quotation_id: r.quotation_id,
        quantity: Math.max(1, Math.ceil(Number(r.quantity) || 1)),
        unit_price: r.unit_price,
        total_price: r.total_price,
        size_breakdown: r.size_breakdown,
      }));
      const retryItems = await supabase.from('quotation_items').insert(minimalRows);
      itemsErr = retryItems.error;
    }
    if (itemsErr) throw itemsErr;

    await supabase
      .from('department_set_fabric_drafts')
      .update({
        status: 'Converted',
        quotation_id: quote.id,
        updated_at: new Date().toISOString(),
      })
      .in(
        'id',
        drafts.map((d) => d.id)
      );

    res.status(201).json({
      success: true,
      quotation_id: quote.id,
      quotation_no: quote.quotation_no,
      item_count: itemRows.length,
    });
  } catch (err) {
    console.error('[convertToQuotation] Error:', err);
    res.status(500).json({ error: err.message });
  }
};
