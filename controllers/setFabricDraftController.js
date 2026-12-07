const supabase = require('../config/supabase');
const { generateNextDocumentNumber } = require('../utils/documentNumberGenerator');

const VALID_GENDERS = new Set(['All', 'Male', 'Female']);

function normalizeComponents(rawComponents) {
  if (!Array.isArray(rawComponents)) return [];
  return rawComponents
    .map((c) => ({
      product_id: c.product_id || null,
      art_number: c.art_number || '',
      product_name: String(c.product_name || '').trim() || 'Garment',
      pieces_per_set: Math.max(1, parseInt(c.pieces_per_set || 1, 10) || 1),
      meters_per_piece: Math.max(0, parseFloat(c.meters_per_piece || 0) || 0),
    }))
    .filter((c) => c.meters_per_piece > 0);
}

function computeTotals(components, membersCount, setsPerMember) {
  const metersPerSet = components.reduce(
    (sum, c) => sum + c.pieces_per_set * c.meters_per_piece,
    0
  );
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
        fabrics (id, name, code, brand_name, shade, width, hsn_code, unit_price),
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

  const cleanGender = VALID_GENDERS.has(gender) ? gender : 'All';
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
        fabrics (id, name, code, brand_name, shade, width, hsn_code, unit_price),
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
        gender: gender && VALID_GENDERS.has(gender) ? gender : existing.gender,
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
        fabrics (id, name, code, brand_name, shade, width, hsn_code, unit_price),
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

    // Consolidate drafts by fabric_id + rate_per_meter so quotation shows total fabric qty only
    const groupsMap = new Map();
    for (const d of drafts) {
      const rate = Number(d.rate_per_meter || d.fabrics?.unit_price || 0);
      const key = `${d.fabric_id}::${rate.toFixed(2)}`;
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
        components: Array.isArray(d.components) ? d.components : [],
      };

      if (!groupsMap.has(key)) {
        groupsMap.set(key, {
          fabric_id: d.fabric_id,
          fabric: d.fabrics || {},
          rate_per_meter: rate,
          total_meters: 0,
          draft_ids: [],
          blueprints: [],
        });
      }
      const g = groupsMap.get(key);
      g.total_meters = Number((g.total_meters + Number(d.total_meters || 0)).toFixed(2));
      g.draft_ids.push(d.id);
      g.blueprints.push(blueprint);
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

    const { data: quote, error: qErr } = await supabase
      .from('quotations')
      .insert([
        {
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
        },
      ])
      .select()
      .single();

    if (qErr) throw qErr;

    const itemRows = groups.map((g) => ({
      quotation_id: quote.id,
      fabric_id: g.fabric_id,
      product_id: null,
      quantity: g.total_meters,
      unit_price: g.rate_per_meter,
      total_price: Number((g.total_meters * g.rate_per_meter).toFixed(2)),
      manual_item_name: g.fabric?.name || 'Fabric',
      hsn_code: g.fabric?.hsn_code || null,
      size_breakdown: {
        item_kind: 'FABRIC',
        is_separate_fabric: true,
        is_fabric_only_display: true,
        fabric_id: g.fabric_id,
        fabric_name: g.fabric?.name || 'Fabric',
        fabric_code: g.fabric?.code || null,
        set_fabric_draft_ids: g.draft_ids,
        set_fabric_blueprints: g.blueprints,
      },
    }));

    const { error: itemsErr } = await supabase.from('quotation_items').insert(itemRows);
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
    res.status(500).json({ error: err.message });
  }
};
