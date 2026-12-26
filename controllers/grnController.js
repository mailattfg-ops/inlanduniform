const supabase = require('../config/supabase');
const { ensureStockRecord } = require('../services/inventoryService');
const { isColumnError } = require('../utils/columnsExcept');
const { tierIdColumn, tierIdValue, isIdTypeError } = require('../utils/tierIds');
const { parseAndFormatRackSlot } = require('../utils/rackSlot');
const { assertWarehouseBranch, getHqWarehouseBranchId } = require('../utils/branchAccess');

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const round3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;

function getPackPrefix(packMode) {
  switch (packMode) {
    case 'packet':
      return 'PKT';
    case 'roll':
      return 'ROLL';
    case 'unit':
      return 'UNIT';
    case 'lump':
    default:
      return 'L';
  }
}

function formatBatchLumpNo(batchNo, index) {
  const seq = String(index + 1).padStart(2, '0');
  const cleanBatch = String(batchNo || '').trim();
  return cleanBatch ? `${cleanBatch}/${seq}` : seq;
}

function normalizeLumpDetails(item, batchNo) {
  const packMode = ['lump', 'packet', 'roll', 'box', 'unit'].includes(item.pack_mode)
    ? item.pack_mode
    : item.item_type === 'fabric'
      ? 'lump'
      : 'unit';
  const uom = item.uom || (item.item_type === 'fabric' ? 'Meters' : 'Pcs');

  let lumps = Array.isArray(item.lump_details) ? item.lump_details : [];
  lumps = lumps
    .map((l, idx) => {
      const rackInfo = parseAndFormatRackSlot(l);
      return {
        lump_no: String(l.lump_no || formatBatchLumpNo(batchNo, idx)).trim(),
        qty: round3(parseFloat(l.qty || 0)),
        uom: String(l.uom || uom).trim(),
        label: l.label ? String(l.label).trim() : '',
        ...(rackInfo || { rack_no: null, rack_section: null, rack_layer: null, rack_slot: null }),
      };
    })
    .filter((l) => l.qty > 0);

  if (lumps.length === 0) {
    const count = Math.max(1, parseInt(item.unit_count || 1, 10));
    const perUnit = round3(parseFloat(item.default_unit_qty || 0));
    const explicitTotal = round3(parseFloat(item.total_qty || 0));

    if (perUnit > 0) {
      for (let i = 0; i < count; i++) {
        lumps.push({
          lump_no: formatBatchLumpNo(batchNo, i),
          qty: perUnit,
          uom,
          label: '',
        });
      }
    } else if (explicitTotal > 0) {
      lumps.push({
        lump_no: formatBatchLumpNo(batchNo, 0),
        qty: explicitTotal,
        uom,
        label: '',
      });
    }
  }

  return { packMode, uom, lumps };
}

function normalizeGrnItems(items, vendorInvoiceNo, grnNumber = null) {
  const normalized = [];
  let subtotalAmount = 0;
  let totalTaxAmount = 0;
  let lineIdx = 0;

  for (const raw of items || []) {
    const itemType = ['fabric', 'trim', 'accessory'].includes(raw.item_type)
      ? raw.item_type
      : 'fabric';
    const itemId = raw.item_id ? String(raw.item_id).trim() : null;
    const invoiceAlias = raw.invoice_alias ? String(raw.invoice_alias).trim() : null;
    const itemName = String(raw.item_name || invoiceAlias || '').trim();
    if (!itemName) continue;

    const batchNo = grnNumber
      ? `${grnNumber}/B${lineIdx + 1}`
      : String(raw.batch_no || vendorInvoiceNo || '').trim();
    const { packMode, uom, lumps } = normalizeLumpDetails({ ...raw, item_type: itemType }, batchNo);
    const totalQty = lumps.length > 0
      ? round3(lumps.reduce((s, l) => s + l.qty, 0))
      : round3(parseFloat(raw.total_qty || 0));

    const unitCount = lumps.length > 0 ? lumps.length : Math.max(1, parseInt(raw.unit_count || 1, 10));
    const defaultUnitQty = round3(parseFloat(raw.default_unit_qty || (unitCount > 0 ? totalQty / unitCount : 0)));
    const unitPrice = Math.max(0, round2(parseFloat(raw.unit_price || 0) || 0));
    const gstPercent = Math.max(0, round2(parseFloat(raw.gst_percent || 0) || 0));
    const baseAmount = round2(totalQty * unitPrice);
    const taxAmount =
      raw.tax_amount !== undefined && raw.tax_amount !== '' && raw.tax_amount !== null
        ? Math.max(0, round2(parseFloat(raw.tax_amount) || 0))
        : round2((baseAmount * gstPercent) / 100);
    const lineTotal = round2(baseAmount + taxAmount);

    subtotalAmount = round2(subtotalAmount + baseAmount);
    totalTaxAmount = round2(totalTaxAmount + taxAmount);
    lineIdx++;

    normalized.push({
      item_type: itemType,
      item_id: itemId,
      item_code: raw.item_code ? String(raw.item_code).trim() : null,
      item_name: itemName,
      invoice_alias: invoiceAlias,
      batch_no: batchNo,
      size: raw.size ? String(raw.size).trim() : null,
      pack_mode: packMode,
      uom,
      unit_count: unitCount,
      default_unit_qty: defaultUnitQty,
      total_qty: totalQty,
      unit_price: unitPrice,
      hsn_code: raw.hsn_code ? String(raw.hsn_code).trim() : null,
      gst_percent: gstPercent,
      tax_amount: taxAmount,
      line_total: lineTotal,
      lump_details: lumps,
    });
  }

  return { normalized, subtotalAmount, totalTaxAmount };
}

async function generateGrnNumber() {
  const d = new Date();
  const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  const prefix = `GRN-${ymd}-`;
  const { data } = await supabase
    .from('grns')
    .select('grn_number')
    .ilike('grn_number', `${prefix}%`)
    .order('id', { ascending: false })
    .limit(1);

  let nextSeq = 1;
  if (data && data.length > 0) {
    const last = String(data[0].grn_number || '');
    const suffix = parseInt(last.replace(prefix, ''), 10);
    if (!Number.isNaN(suffix)) nextSeq = suffix + 1;
  }
  return `${prefix}${String(nextSeq).padStart(4, '0')}`;
}

exports.getNextNumber = async (req, res) => {
  try {
    const grnNumber = await generateGrnNumber();
    const currentDate = new Date().toISOString().slice(0, 10);
    res.json({ grn_number: grnNumber, current_date: currentDate });
  } catch (err) {
    console.error('[GRN] getNextNumber error:', err.message);
    res.status(500).json({ error: err.message });
  }
};

exports.list = async (req, res) => {
  try {
    const { status, branch_id, vendor_id, search } = req.query;
    let query = supabase
      .from('grns')
      .select('*, branches(id, code, name, tier), grn_items(id, item_type, item_name, invoice_alias, batch_no, total_qty, uom, line_total)')
      .order('created_at', { ascending: false });

    if (status && status !== 'ALL') query = query.eq('status', status);
    if (branch_id && branch_id !== 'ALL') query = query.eq('branch_id', Number(branch_id));
    if (vendor_id && vendor_id !== 'ALL') query = query.eq('vendor_id', Number(vendor_id));

    const { data, error } = await query;
    if (error) throw error;

    let rows = data || [];
    if (search && String(search).trim()) {
      const q = String(search).trim().toLowerCase();
      rows = rows.filter((g) => {
        const headerMatch =
          (g.grn_number || '').toLowerCase().includes(q) ||
          (g.vendor_name || '').toLowerCase().includes(q) ||
          (g.vendor_invoice_no || '').toLowerCase().includes(q);
        const itemMatch = (g.grn_items || []).some(
          (it) =>
            (it.item_name || '').toLowerCase().includes(q) ||
            (it.invoice_alias || '').toLowerCase().includes(q) ||
            (it.batch_no || '').toLowerCase().includes(q)
        );
        return headerMatch || itemMatch;
      });
    }

    res.json(rows);
  } catch (err) {
    console.error('[GRN] list error:', err.message);
    res.status(500).json({ error: err.message });
  }
};

exports.getDetails = async (req, res) => {
  try {
    const { id } = req.params;
    const { data: grn, error } = await supabase
      .from('grns')
      .select('*, branches(id, code, name, tier), vendors(id, code, name, phone, email), purchase_orders(id, po_number)')
      .eq('id', id)
      .single();

    if (error || !grn) return res.status(404).json({ error: 'GRN not found' });

    const { data: items, error: itemsErr } = await supabase
      .from('grn_items')
      .select('*')
      .eq('grn_id', id)
      .order('id', { ascending: true });

    if (itemsErr) throw itemsErr;
    res.json({ ...grn, items: items || [] });
  } catch (err) {
    console.error('[GRN] getDetails error:', err.message);
    res.status(500).json({ error: err.message });
  }
};

function validateNonNegativeFinancials(body) {
  const freight = parseFloat(body?.freight_charges || 0);
  const other = parseFloat(body?.other_charges || 0);
  if (freight < 0 || other < 0) {
    return 'Freight and other charges cannot be negative.';
  }
  if (
    body?.vendor_bill_amount !== undefined &&
    body?.vendor_bill_amount !== '' &&
    body?.vendor_bill_amount !== null &&
    parseFloat(body.vendor_bill_amount) < 0
  ) {
    return 'Vendor bill amount cannot be negative.';
  }
  for (const it of body?.items || []) {
    if (parseFloat(it?.unit_price || 0) < 0) return 'Unit price cannot be negative.';
    if (parseFloat(it?.gst_percent || 0) < 0) return 'GST % cannot be negative.';
    if (parseFloat(it?.tax_amount || 0) < 0) return 'Tax amount cannot be negative.';
  }
  return null;
}

exports.create = async (req, res) => {
  try {
    const {
      branch_id,
      vendor_id,
      vendor_name,
      vendor_invoice_no,
      vendor_invoice_date,
      purchase_order_id,
      purchase_notes,
      submit_to_accounts,
      submit_for_tally,
      submit_for_approval,
      items,
    } = req.body;

    const effectiveBranchId = branch_id ? Number(branch_id) : await getHqWarehouseBranchId();
    if (!effectiveBranchId) {
      return res.status(400).json({
        error: 'Receiving Branch is required.',
      });
    }
    const whCheck = await assertWarehouseBranch(effectiveBranchId);
    if (!whCheck.ok) {
      return res.status(400).json({ error: whCheck.error });
    }

    const finErr = validateNonNegativeFinancials(req.body);
    if (finErr) return res.status(400).json({ error: finErr });

    const grnNumber = await generateGrnNumber();
    const currentDate = new Date().toISOString().slice(0, 10);
    const { normalized, subtotalAmount, totalTaxAmount } = normalizeGrnItems(items, vendor_invoice_no, grnNumber);
    if (normalized.length === 0) {
      return res.status(400).json({ error: 'At least one valid GRN line item is required.' });
    }

    const shouldSubmit = Boolean(submit_for_approval || submit_for_tally || submit_to_accounts);
    const initialStatus = shouldSubmit ? 'Pending Purchase Approval' : 'Draft';
    const createdBy = req.user?.id ? String(req.user.id) : null;
    const createdByName = req.user?.fullName || req.user?.name || req.user?.email || 'Warehouse Team';

    const { data: grn, error: grnErr } = await supabase
      .from('grns')
      .insert([
        {
          grn_number: grnNumber,
          branch_id: Number(effectiveBranchId),
          vendor_id: vendor_id ? Number(vendor_id) : null,
          vendor_name: vendor_name ? String(vendor_name).trim() : null,
          vendor_invoice_no: vendor_invoice_no ? String(vendor_invoice_no).trim() : null,
          vendor_invoice_date: vendor_invoice_date || null,
          received_date: currentDate,
          purchase_order_id: purchase_order_id ? Number(purchase_order_id) : null,
          status: initialStatus,
          purchase_tallied: false,
          purchase_bill_added: false,
          stock_posted: false,
          subtotal_amount: subtotalAmount,
          tax_amount: totalTaxAmount,
          vendor_bill_amount: 0,
          purchase_notes: purchase_notes || null,
          created_by: createdBy,
          created_by_name: createdByName,
          submitted_at: shouldSubmit ? new Date().toISOString() : null,
        },
      ])
      .select()
      .single();

    if (grnErr) throw grnErr;

    const itemRows = normalized.map((it) => ({ ...it, grn_id: grn.id }));
    const { data: insertedItems, error: itemsErr } = await supabase
      .from('grn_items')
      .insert(itemRows)
      .select();

    if (itemsErr) {
      await supabase.from('grns').delete().eq('id', grn.id);
      throw itemsErr;
    }

    res.status(201).json({ ...grn, items: insertedItems || [] });
  } catch (err) {
    console.error('[GRN] create error:', err.message);
    res.status(500).json({ error: err.message });
  }
};

exports.update = async (req, res) => {
  try {
    const { id } = req.params;
    const { data: existing, error: fetchErr } = await supabase
      .from('grns')
      .select('*')
      .eq('id', id)
      .single();

    if (fetchErr || !existing) return res.status(404).json({ error: 'GRN not found' });
    if (existing.status === 'Approved' || existing.stock_posted) {
      return res.status(400).json({ error: 'Approved GRNs are locked and cannot be edited.' });
    }

    const finErr = validateNonNegativeFinancials(req.body);
    if (finErr) return res.status(400).json({ error: finErr });

    const {
      branch_id,
      vendor_id,
      vendor_name,
      vendor_invoice_no,
      vendor_invoice_date,
      received_date,
      purchase_order_id,
      purchase_notes,
      accounts_remarks,
      freight_charges,
      other_charges,
      vendor_bill_amount,
      items,
    } = req.body;

    const effectiveInvoiceNo = vendor_invoice_no !== undefined
      ? String(vendor_invoice_no).trim()
      : existing.vendor_invoice_no;

    const updatePayload = {
      updated_at: new Date().toISOString(),
    };
    if (branch_id !== undefined) updatePayload.branch_id = Number(branch_id);
    if (vendor_id !== undefined) updatePayload.vendor_id = vendor_id ? Number(vendor_id) : null;
    if (vendor_name !== undefined) updatePayload.vendor_name = String(vendor_name).trim();
    if (vendor_invoice_no !== undefined) updatePayload.vendor_invoice_no = effectiveInvoiceNo;
    if (vendor_invoice_date !== undefined) updatePayload.vendor_invoice_date = vendor_invoice_date || null;
    if (received_date !== undefined) updatePayload.received_date = received_date || null;
    if (purchase_order_id !== undefined) updatePayload.purchase_order_id = purchase_order_id ? Number(purchase_order_id) : null;
    if (purchase_notes !== undefined) updatePayload.purchase_notes = purchase_notes || null;
    if (accounts_remarks !== undefined) updatePayload.accounts_remarks = accounts_remarks || null;

    const freight = freight_charges !== undefined ? round2(parseFloat(freight_charges || 0)) : round2(existing.freight_charges);
    const other = other_charges !== undefined ? round2(parseFloat(other_charges || 0)) : round2(existing.other_charges);
    updatePayload.freight_charges = freight;
    updatePayload.other_charges = other;

    let updatedItems = null;
    if (Array.isArray(items)) {
      const { normalized, subtotalAmount, totalTaxAmount } = normalizeGrnItems(items, effectiveInvoiceNo, existing.grn_number);
      if (normalized.length === 0) {
        return res.status(400).json({ error: 'At least one valid GRN line item is required.' });
      }
      updatePayload.subtotal_amount = subtotalAmount;
      updatePayload.tax_amount = totalTaxAmount;
      updatePayload.vendor_bill_amount =
        vendor_bill_amount !== undefined && vendor_bill_amount !== ''
          ? round2(parseFloat(vendor_bill_amount))
          : round2(subtotalAmount + totalTaxAmount + freight + other);

      await supabase.from('grn_items').delete().eq('grn_id', id);
      const { data: insItems, error: insErr } = await supabase
        .from('grn_items')
        .insert(normalized.map((it) => ({ ...it, grn_id: Number(id) })))
        .select();
      if (insErr) throw insErr;
      updatedItems = insItems;
    } else if (vendor_bill_amount !== undefined && vendor_bill_amount !== '') {
      updatePayload.vendor_bill_amount = round2(parseFloat(vendor_bill_amount));
    }

    const { data: updatedGrn, error: upErr } = await supabase
      .from('grns')
      .update(updatePayload)
      .eq('id', id)
      .select()
      .single();

    if (upErr) throw upErr;

    if (!updatedItems) {
      const { data: curItems } = await supabase.from('grn_items').select('*').eq('grn_id', id).order('id', { ascending: true });
      updatedItems = curItems || [];
    }

    res.json({ ...updatedGrn, items: updatedItems });
  } catch (err) {
    console.error('[GRN] update error:', err.message);
    res.status(500).json({ error: err.message });
  }
};

exports.submit = async (req, res) => {
  try {
    const { id } = req.params;
    const { data: existing, error: fetchErr } = await supabase.from('grns').select('*').eq('id', id).single();
    if (fetchErr || !existing) return res.status(404).json({ error: 'GRN not found' });
    if (existing.status === 'Approved' || existing.stock_posted) {
      return res.status(400).json({ error: 'GRN is already approved.' });
    }

    const { data: curItems } = await supabase.from('grn_items').select('id').eq('grn_id', id);
    if (!curItems || curItems.length === 0) {
      return res.status(400).json({ error: 'Cannot submit an empty GRN.' });
    }

    const { data, error } = await supabase
      .from('grns')
      .update({
        status: 'Pending Purchase Approval',
        accounts_remarks: null,
        submitted_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq('id', id)
      .select()
      .single();

    if (error) throw error;
    res.json(data);
  } catch (err) {
    console.error('[GRN] submit error:', err.message);
    res.status(500).json({ error: err.message });
  }
};

exports.purchaseTally = async (req, res) => {
  try {
    const { id } = req.params;
    const { items: bodyItems, vendor_id, vendor_name, purchase_notes, purchase_order_id } = req.body || {};

    const { data: existing, error: fetchErr } = await supabase.from('grns').select('*').eq('id', id).single();
    if (fetchErr || !existing) return res.status(404).json({ error: 'GRN not found' });
    if (existing.status === 'Approved' || existing.stock_posted) {
      return res.status(400).json({ error: 'Approved GRNs cannot be modified.' });
    }

    const finErr = validateNonNegativeFinancials(req.body || {});
    if (finErr) return res.status(400).json({ error: finErr });

    const finalVendorName = vendor_name !== undefined ? String(vendor_name).trim() : existing.vendor_name;
    if (!finalVendorName) {
      return res.status(400).json({ error: 'Vendor Name is required before Purchase can approve this GRN.' });
    }

    let itemsToCheck = [];
    let subtotalAmount = round2(existing.subtotal_amount);
    let totalTaxAmount = round2(existing.tax_amount);

    if (Array.isArray(bodyItems) && bodyItems.length > 0) {
      const norm = normalizeGrnItems(bodyItems, existing.vendor_invoice_no, existing.grn_number);
      if (norm.normalized.length === 0) {
        return res.status(400).json({ error: 'At least one valid item is required.' });
      }
      if (norm.normalized.some((it) => !it.item_id)) {
        return res.status(400).json({
          error: 'Every line item must be matched to an internal catalog product before Purchase can approve the GRN.',
        });
      }
      subtotalAmount = norm.subtotalAmount;
      totalTaxAmount = norm.totalTaxAmount;
      await supabase.from('grn_items').delete().eq('grn_id', id);
      const { data: insItems, error: insErr } = await supabase
        .from('grn_items')
        .insert(norm.normalized.map((it) => ({ ...it, grn_id: Number(id) })))
        .select();
      if (insErr) throw insErr;
      itemsToCheck = insItems || [];
    } else {
      const { data: curItems, error: curErr } = await supabase
        .from('grn_items')
        .select('*')
        .eq('grn_id', id)
        .order('id', { ascending: true });
      if (curErr) throw curErr;
      itemsToCheck = curItems || [];
      if (itemsToCheck.length === 0 || itemsToCheck.some((it) => !it.item_id)) {
        return res.status(400).json({
          error: 'Every line item must be matched to an internal catalog product before Purchase can approve the GRN.',
        });
      }
    }

    const talliedBy = req.user?.id ? String(req.user.id) : null;
    const talliedByName = req.user?.fullName || req.user?.full_name || req.user?.name || req.user?.email || 'Purchase Team';
    const nowIso = new Date().toISOString();

    const updatePayload = {
      vendor_id: vendor_id !== undefined ? (vendor_id ? Number(vendor_id) : null) : existing.vendor_id,
      vendor_name: finalVendorName,
      status: 'GRN Approved',
      purchase_tallied: true,
      purchase_tallied_by: talliedBy,
      purchase_tallied_by_name: talliedByName,
      purchase_tallied_at: nowIso,
      accounts_remarks: null,
      subtotal_amount: subtotalAmount,
      tax_amount: totalTaxAmount,
      updated_at: nowIso,
    };
    if (purchase_notes !== undefined) updatePayload.purchase_notes = purchase_notes || null;
    if (purchase_order_id !== undefined) updatePayload.purchase_order_id = purchase_order_id ? Number(purchase_order_id) : null;

    const { data: updated, error: upErr } = await supabase
      .from('grns')
      .update(updatePayload)
      .eq('id', id)
      .select()
      .single();
    if (upErr) throw upErr;

    res.json({ ...updated, items: itemsToCheck });
  } catch (err) {
    console.error('[GRN] purchaseTally error:', err.message);
    res.status(500).json({ error: err.message });
  }
};

exports.reject = async (req, res) => {
  try {
    const { id } = req.params;
    const { accounts_remarks } = req.body;
    const { data: existing, error: fetchErr } = await supabase.from('grns').select('*').eq('id', id).single();
    if (fetchErr || !existing) return res.status(404).json({ error: 'GRN not found' });
    if (existing.status === 'Approved' || existing.stock_posted) {
      return res.status(400).json({ error: 'Approved GRN cannot be rejected.' });
    }

    const { data, error } = await supabase
      .from('grns')
      .update({
        status: 'Rejected',
        accounts_remarks: accounts_remarks ? String(accounts_remarks).trim() : 'Returned by Accounts for correction.',
        updated_at: new Date().toISOString(),
      })
      .eq('id', id)
      .select()
      .single();

    if (error) throw error;
    res.json(data);
  } catch (err) {
    console.error('[GRN] reject error:', err.message);
    res.status(500).json({ error: err.message });
  }
};

exports.approve = async (req, res) => {
  let claimed = false;
  let stockCredited = false;
  // Supabase returns errors instead of throwing, so check the result: a failed release
  // would leave the GRN locked (stock_posted = true) with nothing posted.
  const releaseClaim = async () => {
    const { error } = await supabase
      .from('grns')
      .update({ stock_posted: false })
      .eq('id', req.params.id)
      .neq('status', 'Approved');
    if (error) {
      console.error(`[GRN] Could not release approval lock for GRN ${req.params.id}:`, error.message);
      return false;
    }
    return true;
  };
  const rejectAndRelease = async (message) => {
    const released = await releaseClaim();
    return res.status(400).json({
      error: released
        ? message
        : `${message} (The GRN could not be unlocked automatically; please contact an administrator.)`,
    });
  };
  try {
    const { id } = req.params;
    const { data: existing, error: fetchErr } = await supabase
      .from('grns')
      .select('*')
      .eq('id', id)
      .single();

    if (fetchErr || !existing) return res.status(404).json({ error: 'GRN not found' });
    if (existing.status === 'Approved' || existing.stock_posted) {
      return res.status(400).json({ error: 'GRN has already been approved and posted to stock.' });
    }
    if (existing.status !== 'GRN Approved' && !existing.purchase_tallied) {
      return res.status(400).json({ error: 'Purchase Bill can only be added after GRN is approved by Purchase.' });
    }

    const finErr = validateNonNegativeFinancials(req.body);
    if (finErr) return res.status(400).json({ error: finErr });

    // Atomically claim the GRN: only one request can flip stock_posted false -> true,
    // so two simultaneous Approve clicks can never post stock twice.
    const { data: claimRows, error: claimErr } = await supabase
      .from('grns')
      .update({ stock_posted: true, updated_at: new Date().toISOString() })
      .eq('id', id)
      .eq('stock_posted', false)
      .neq('status', 'Approved')
      .select('id');
    if (claimErr) throw claimErr;
    if (!claimRows || claimRows.length === 0) {
      return res.status(400).json({ error: 'GRN has already been approved and posted to stock.' });
    }
    claimed = true;

    const {
      vendor_invoice_no,
      vendor_invoice_date,
      freight_charges,
      other_charges,
      vendor_bill_amount,
      accounts_remarks,
      items: bodyItems,
    } = req.body || {};

    const effectiveInvoiceNo =
      vendor_invoice_no !== undefined && String(vendor_invoice_no).trim()
        ? String(vendor_invoice_no).trim()
        : existing.vendor_invoice_no;

    if (!effectiveInvoiceNo) {
      return rejectAndRelease('Vendor Bill / Invoice No is required to add a Purchase Bill.');
    }

    const freight = freight_charges !== undefined ? round2(parseFloat(freight_charges || 0)) : round2(existing.freight_charges);
    const other = other_charges !== undefined ? round2(parseFloat(other_charges || 0)) : round2(existing.other_charges);

    // Run every check BEFORE writing anything, so a rejected approval leaves the GRN untouched.
    const billMissing = vendor_bill_amount === undefined || vendor_bill_amount === '' || vendor_bill_amount === null;
    if (billMissing && !(Number(existing.vendor_bill_amount) > 0)) {
      return rejectAndRelease('Actual vendor bill amount is required for approval.');
    }
    const finalBillAmount = billMissing
      ? round2(existing.vendor_bill_amount)
      : round2(parseFloat(vendor_bill_amount));
    if (!(finalBillAmount > 0)) {
      return rejectAndRelease('Actual vendor bill amount must be greater than 0.');
    }

    const { data: curItems, error: curErr } = await supabase
      .from('grn_items')
      .select('*')
      .eq('grn_id', id)
      .order('id', { ascending: true });
    if (curErr) throw curErr;

    let itemsToPost = curItems || [];
    let subtotalAmount = round2(existing.subtotal_amount);
    let totalTaxAmount = round2(existing.tax_amount);
    let norm = null;

    if (Array.isArray(bodyItems) && bodyItems.length > 0) {
      norm = normalizeGrnItems(bodyItems, effectiveInvoiceNo, existing.grn_number);
      if (norm.normalized.length === 0) {
        return rejectAndRelease('At least one valid GRN item is required for approval.');
      }
    } else if (itemsToPost.length === 0) {
      return rejectAndRelease('Cannot approve an empty GRN.');
    }

    if (norm) {
      subtotalAmount = norm.subtotalAmount;
      totalTaxAmount = norm.totalTaxAmount;

      // Insert the edited items first, then remove only the old rows. If the insert
      // fails, the original items are still there (previously they were deleted first
      // and a failed insert left the GRN with no items).
      const oldIds = itemsToPost.map((it) => it.id);
      const { data: insItems, error: insErr } = await supabase
        .from('grn_items')
        .insert(norm.normalized.map((it) => ({ ...it, grn_id: Number(id) })))
        .select();
      if (insErr) throw insErr;
      if (oldIds.length > 0) {
        const { error: delErr } = await supabase.from('grn_items').delete().in('id', oldIds);
        if (delErr) {
          // Roll back the new rows so the GRN isn't left with both sets of items.
          const newIds = (insItems || []).map((it) => it.id);
          if (newIds.length > 0) await supabase.from('grn_items').delete().in('id', newIds);
          throw delErr;
        }
      }
      itemsToPost = insItems || [];
    }

    // 1. Build lump / packet / roll wise batch rows
    const batchRows = [];
    for (const item of itemsToPost) {
      const itemBatch = item.batch_no || effectiveInvoiceNo;
      const lumps = Array.isArray(item.lump_details) && item.lump_details.length > 0
        ? item.lump_details
        : [{ lump_no: formatBatchLumpNo(itemBatch, 0), qty: round3(item.total_qty), uom: item.uom }];

      for (let idx = 0; idx < lumps.length; idx++) {
        const l = lumps[idx];
        const qty = round3(parseFloat(l.qty || 0));
        if (qty <= 0) continue;
        const lumpNo = String(l.lump_no || formatBatchLumpNo(itemBatch, idx)).trim();
        const rackInfo = parseAndFormatRackSlot(l);
        batchRows.push({
          branch_id: existing.branch_id,
          grn_id: existing.id,
          grn_item_id: item.id,
          item_type: item.item_type,
          item_id: String(item.item_id),
          item_code: item.item_code || null,
          item_name: item.item_name,
          invoice_alias: item.invoice_alias || null,
          batch_no: item.batch_no || effectiveInvoiceNo,
          lump_no: lumpNo,
          unit_batch_code: `${item.batch_no || effectiveInvoiceNo}-${lumpNo}-${item.id}-${idx + 1}`,
          pack_mode: item.pack_mode || 'lump',
          uom: l.uom || item.uom || 'Meters',
          initial_qty: qty,
          remaining_qty: qty,
          unit_price: round2(item.unit_price),
          rack_no: rackInfo?.rack_no ?? null,
          rack_section: rackInfo?.rack_section ?? null,
          rack_layer: rackInfo?.rack_layer ?? null,
          rack_slot: rackInfo?.rack_slot ?? null,
          status: 'Available',
          received_date: existing.received_date || new Date().toISOString().slice(0, 10),
        });
      }
    }

    // 2. Insert batches BEFORE touching any quantity, so a failure here leaves stock untouched
    if (batchRows.length > 0) {
      const { error: batchErr } = await supabase.from('branch_stock_batches').insert(batchRows);
      if (batchErr) throw batchErr;
    }

    // 3. Credit branch summary (branch_inventory) + global catalog stock. From here on the
    //    GRN stays claimed (stock_posted = true) even on error, so a retry can never double-credit.
    stockCredited = true;
    const must = (r, what) => {
      if (r && r.error) throw new Error(`${what}: ${r.error.message}`);
      return r ? r.data : null;
    };
    const fabricSamUpdates = [];
    for (const item of itemsToPost) {
      const addQty = round3(parseFloat(item.total_qty || 0));
      if (addQty <= 0) continue;

      const effSize = item.item_type === 'accessory' ? (item.size || 'Standard') : null;
      const findBranchInv = (withSize) => {
        let q = supabase
          .from('branch_inventory')
          .select('*')
          .eq('branch_id', existing.branch_id)
          .eq('item_type', item.item_type)
          .eq('item_id', String(item.item_id));
        if (withSize && effSize) q = q.eq('size', effSize);
        return q.limit(1).maybeSingle();
      };
      let found = await findBranchInv(true);
      if (found.error && isColumnError(found.error)) found = await findBranchInv(false); // size column not migrated yet
      let existingBranchInv = must(found, 'branch_inventory lookup');
      if (!existingBranchInv && !effSize) {
        existingBranchInv = must(
          await supabase
            .from('branch_inventory')
            .select('*')
            .eq('branch_id', existing.branch_id)
            .eq('item_type', item.item_type)
            .eq('item_name', item.item_name)
            .limit(1)
            .maybeSingle(),
          'branch_inventory lookup'
        );
      }

      // Write with size; if the size column is missing in this database, retry without it.
      const writeBranchInv = async (payload) => {
        const run = (p) =>
          existingBranchInv
            ? supabase.from('branch_inventory').update(p).eq('id', existingBranchInv.id)
            : supabase.from('branch_inventory').insert([p]);
        let r = await run(payload);
        if (r.error && isColumnError(r.error) && 'size' in payload) {
          const { size, ...noSize } = payload;
          r = await run(noSize);
        }
        must(r, 'branch_inventory write');
      };

      if (existingBranchInv) {
        await writeBranchInv({
          item_id: String(item.item_id),
          item_code: item.batch_no || existingBranchInv.item_code,
          size: effSize || existingBranchInv.size || null,
          quantity: round3(parseFloat(existingBranchInv.quantity || 0) + addQty),
          unit: item.uom || existingBranchInv.unit || 'units',
          updated_at: new Date().toISOString(),
        });
      } else {
        await writeBranchInv({
          branch_id: existing.branch_id,
          item_type: item.item_type,
          item_id: String(item.item_id),
          item_name: item.item_name,
          item_code: item.batch_no || item.item_code || '',
          size: effSize,
          quantity: addQty,
          unit: item.uom || 'units',
          updated_at: new Date().toISOString(),
        });
      }

      // Sync to 3-Tier Open Stock (inventory_balances)
      try {
        const tierType = item.item_type === 'accessory' ? 'product' : item.item_type;
        // Fabric/trim ids are UUIDs. Number(uuid) used to be NaN, so both the lookup and the
        // insert failed silently (GRN-20261223-0001's 550 m never reached Open stock).
        // Store/match the real id (TEXT after migration 20261226); if the column is still
        // BIGINT, fall back to matching by item name.
        const idCol = tierIdColumn(tierType);
        let idVal = tierIdValue(tierType, item.item_id);
        const baseQ = () => supabase
          .from('inventory_balances')
          .select('*')
          .eq('branch_id', existing.branch_id)
          .eq('item_type', tierType)
          .eq('size', effSize || '');

        let existingTierBal = null;
        if (idVal !== null) {
          const byId = await baseQ().eq(idCol, idVal).limit(1).maybeSingle();
          if (byId.error && isIdTypeError(byId.error)) idVal = (tierType === 'product' ? idVal : null); // column still BIGINT
          else if (byId.error) throw new Error(`lookup by id: ${byId.error.message}`);
          else existingTierBal = byId.data;
        }
        if (!existingTierBal && item.item_name) {
          const byName = await baseQ().ilike('item_name', String(item.item_name).trim()).limit(1).maybeSingle();
          if (byName.error) throw new Error(`lookup by name: ${byName.error.message}`);
          existingTierBal = byName.data;
        }

        const itemRate = parseFloat(item.unit_rate || item.rate || 0) || 0;
        if (existingTierBal) {
          const upd = {
            open_qty: round3(parseFloat(existingTierBal.open_qty || 0) + addQty),
            unit_price: itemRate > 0 ? itemRate : existingTierBal.unit_price,
            updated_at: new Date().toISOString(),
          };
          // Row found by name without its id: record the id now so later lookups use it
          if (idVal !== null && existingTierBal[idCol] == null) upd[idCol] = idVal;
          let { error: updErr } = await supabase.from('inventory_balances').update(upd).eq('id', existingTierBal.id);
          if (updErr && isIdTypeError(updErr) && upd[idCol] !== undefined) {
            delete upd[idCol];
            ({ error: updErr } = await supabase.from('inventory_balances').update(upd).eq('id', existingTierBal.id));
          }
          if (updErr) throw new Error(`update: ${updErr.message}`);
        } else {
          const newRow = {
            branch_id: existing.branch_id,
            item_type: tierType,
            product_id: idCol === 'product_id' ? idVal : null,
            fabric_id: idCol === 'fabric_id' ? idVal : null,
            trim_id: idCol === 'trim_id' ? idVal : null,
            item_name: item.item_name,
            size: effSize || '',
            open_qty: addQty,
            reserved_qty: 0,
            committed_qty: 0,
            unit_price: itemRate,
          };
          let { error: insErr } = await supabase.from('inventory_balances').insert([newRow]);
          if (insErr && isIdTypeError(insErr)) {
            ({ error: insErr } = await supabase.from('inventory_balances').insert([{ ...newRow, fabric_id: null, trim_id: null }]));
          }
          if (insErr) throw new Error(`insert: ${insErr.message}`);
        }
      } catch (tierErr) {
        // Not fatal (branch + catalog stock are already credited), but must be visible:
        // Open stock for this item is now short by addQty and needs correcting.
        console.error(`[GRN] ${existing.grn_number}: Open stock (inventory_balances) NOT updated for "${item.item_name}" +${addQty} at branch ${existing.branch_id}:`, tierErr.message);
      }

      // Global catalog stock
      if (item.item_type === 'fabric' || item.item_type === 'trim') {
        const table = item.item_type === 'fabric' ? 'fabrics' : 'trims';
        const row = must(
          await supabase.from(table).select('id, quantity').eq('id', item.item_id).maybeSingle(),
          `${table} lookup`
        );
        if (row) {
          const updateData = {
            quantity: round3(parseFloat(row.quantity || 0) + addQty),
            updated_at: new Date().toISOString(),
          };
          if (item.item_type === 'fabric') {
            const invoiceRate = parseFloat(item.unit_price || 0);
            if (invoiceRate > 0) {
              const computedSam = round3(invoiceRate / 4 / 3 / 2);
              updateData.latest_sam = computedSam;
              fabricSamUpdates.push({
                fabric_id: row.id,
                item_name: item.item_name,
                unit_price: invoiceRate,
                latest_sam: computedSam,
              });
            }
          }
          must(
            await supabase
              .from(table)
              .update(updateData)
              .eq('id', row.id),
            `${table} stock update`
          );
        }
      } else if (item.item_type === 'accessory') {
        const stockRec = await ensureStockRecord(Number(item.item_id), item.size || 'Standard');
        if (stockRec) {
          must(
            await supabase
              .from('product_stocks')
              .update({ quantity: round3(parseFloat(stockRec.quantity || 0) + addQty), updated_at: new Date().toISOString() })
              .eq('id', stockRec.id),
            'product_stocks update'
          );
        }
      }
    }

    const approvedBy = req.user?.id ? String(req.user.id) : null;
    const approvedByName = req.user?.fullName || req.user?.name || req.user?.email || 'Accounts Team';

    const { data: approvedGrn, error: appErr } = await supabase
      .from('grns')
      .update({
        vendor_invoice_no: effectiveInvoiceNo,
        vendor_invoice_date: vendor_invoice_date !== undefined ? vendor_invoice_date || null : existing.vendor_invoice_date,
        freight_charges: freight,
        other_charges: other,
        subtotal_amount: subtotalAmount,
        tax_amount: totalTaxAmount,
        vendor_bill_amount: finalBillAmount,
        accounts_remarks: accounts_remarks !== undefined ? accounts_remarks || null : existing.accounts_remarks,
        status: 'Approved',
        purchase_bill_added: true,
        purchase_bill_no: effectiveInvoiceNo,
        purchase_bill_date: vendor_invoice_date !== undefined ? vendor_invoice_date || null : existing.vendor_invoice_date,
        purchase_bill_added_by: approvedBy,
        purchase_bill_added_by_name: approvedByName,
        purchase_bill_added_at: new Date().toISOString(),
        stock_posted: true,
        approved_by: approvedBy,
        approved_by_name: approvedByName,
        approved_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq('id', id)
      .select()
      .single();

    if (appErr) throw appErr;

    // Best-effort audit log
    try {
      await supabase.from('record_activity_logs').insert([
        {
          entity_type: 'GRN',
          entity_id: existing.id,
          action: 'GRN_APPROVED_STOCK_POSTED',
          performed_by: req.user?.id && /^\d+$/.test(String(req.user.id)) ? parseInt(req.user.id, 10) : null,
          details: {
            grn_number: existing.grn_number,
            branch_id: existing.branch_id,
            vendor_name: existing.vendor_name,
            vendor_invoice_no: effectiveInvoiceNo,
            batches_created: batchRows.length,
            vendor_bill_amount: finalBillAmount,
            approved_by_name: approvedByName,
            ...(fabricSamUpdates.length > 0 ? { fabric_sam_updates: fabricSamUpdates } : {}),
          },
        },
      ]);
    } catch (logErr) {
      console.warn('[GRN] Audit log failed:', logErr.message);
    }

    // Best-effort double-entry accounting journal
    const { postGrnApprovalJournal } = require('../services/accountingService');
    await postGrnApprovalJournal({ grn: approvedGrn, items: itemsToPost, userId: req.user?.id });

    res.json({ ...approvedGrn, items: itemsToPost, batches_created: batchRows.length });
  } catch (err) {
    // Nothing was credited yet -> release the claim so Accounts can retry after fixing the cause.
    if (claimed && !stockCredited) {
      try { await releaseClaim(); } catch (_) { /* ignore */ }
    }
    console.error('[GRN] approve error:', err.message);
    if (stockCredited) {
      return res.status(500).json({
        error: 'Stock posting was interrupted part-way: ' + err.message + '. The GRN is locked to prevent double-posting; please check branch and global stock before retrying.',
      });
    }
    res.status(500).json({ error: err.message });
  }
};

exports.listBranchBatches = async (req, res) => {
  try {
    const { branch_id, item_type, item_id, batch_no, status, search } = req.query;
    let query = supabase
      .from('branch_stock_batches')
      .select('*, branches(id, code, name, tier), grns(grn_number, vendor_name, vendor_invoice_no, approved_at)')
      .order('created_at', { ascending: false });

    if (branch_id && branch_id !== 'all' && branch_id !== 'ALL') {
      query = query.eq('branch_id', Number(branch_id));
    }
    if (item_type && item_type !== 'all' && item_type !== 'ALL') {
      query = query.eq('item_type', item_type);
    }
    if (item_id) query = query.eq('item_id', String(item_id));
    if (batch_no) query = query.ilike('batch_no', `%${batch_no}%`);
    if (status && status !== 'ALL') query = query.eq('status', status);

    const { data, error } = await query;
    if (error) throw error;

    let rows = data || [];
    if (search && String(search).trim()) {
      const q = String(search).trim().toLowerCase();
      rows = rows.filter(
        (b) =>
          (b.item_name || '').toLowerCase().includes(q) ||
          (b.invoice_alias || '').toLowerCase().includes(q) ||
          (b.batch_no || '').toLowerCase().includes(q) ||
          (b.lump_no || '').toLowerCase().includes(q) ||
          (b.item_code || '').toLowerCase().includes(q) ||
          (b.grns?.grn_number || '').toLowerCase().includes(q) ||
          (b.grns?.vendor_name || '').toLowerCase().includes(q)
      );
    }

    res.json(rows);
  } catch (err) {
    console.error('[GRN] listBranchBatches error:', err.message);
    res.status(500).json({ error: err.message });
  }
};
