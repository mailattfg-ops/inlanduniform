const supabase = require('../config/supabase');
const { isHqOrAdminUser, applyBranchPricingToRecord, isFactoryUnit, assertWarehouseBranch, getHqWarehouseBranchId, getBranchMarkupPercent, invalidateBranchMarkupCache } = require('../utils/branchAccess');

// Fabric and trim ids are UUIDs; Number(uuid) used to be NaN, which broke every Open-stock
// lookup/insert for fabrics and trims. See utils/tierIds.js (id as text after migration
// 20261226; falls back to item-name matching while the columns are still BIGINT).
const { tierIdValue, isIdTypeError } = require('../utils/tierIds');
const sameId = (a, b) => a !== null && a !== undefined && b !== null && b !== undefined && String(a) === String(b);
const sameName = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

/**
 * Sync existing stock from branch_inventory, fabrics, trims, and product_stocks
 * into inventory_balances (only creating missing rows so reserved/committed deductions are preserved).
 */
async function syncExistingInventoryToOpenStock() {
  try {
    const { data: existingRows, error: exErr } = await supabase
      .from('inventory_balances')
      .select('branch_id, item_type, product_id, fabric_id, trim_id, item_name, size');
    if (exErr) return; // Table not migrated yet

    const existingKeys = new Set();
    for (const r of existingRows || []) {
      const sz = r.size || '';
      const refId = r.fabric_id || r.trim_id || r.product_id || r.item_name || '';
      existingKeys.add(`${r.branch_id}|${r.item_type}|${refId}|${sz}`);
      if (r.item_name) {
        existingKeys.add(`NAME|${r.branch_id}|${r.item_type}|${String(r.item_name).trim().toLowerCase()}|${sz}`);
      }
    }

    const { data: allBranches } = await supabase.from('branches').select('*');
    const branchMap = new Map((allBranches || []).map((b) => [Number(b.id), b]));

    const toInsert = [];

    // 1. Sync branch_inventory (excluding Factory units)
    const { data: bInv } = await supabase.from('branch_inventory').select('*').gt('quantity', 0);
    for (const row of bInv || []) {
      const br = branchMap.get(Number(row.branch_id));
      if (!row.branch_id || (br && isFactoryUnit(br))) continue;
      const tierType = row.item_type === 'fabric' ? 'fabric' : row.item_type === 'trim' ? 'trim' : 'product';
      const idVal = tierIdValue(tierType, row.item_id);
      const itemNameClean = (row.item_name || `Item #${row.item_id}`).trim();
      const sizeVal = row.size || '';
      const idKey = `${row.branch_id}|${tierType}|${idVal ?? itemNameClean}|${sizeVal}`;
      const nameKey = `NAME|${row.branch_id}|${tierType}|${itemNameClean.toLowerCase()}|${sizeVal}`;
      if (existingKeys.has(idKey) || existingKeys.has(nameKey)) continue;
      existingKeys.add(idKey);
      existingKeys.add(nameKey);
      toInsert.push({
        branch_id: Number(row.branch_id),
        item_type: tierType,
        product_id: tierType === 'product' ? idVal : null,
        fabric_id: tierType === 'fabric' ? idVal : null,
        trim_id: tierType === 'trim' ? idVal : null,
        item_name: itemNameClean,
        size: sizeVal,
        open_qty: Number(row.quantity || 0),
        reserved_qty: 0,
        committed_qty: 0,
        unit_price: 0,
      });
    }

    // 2. (Removed) The catalog totals in fabrics / trims / product_stocks are the SUM of all
    //    branches' stock (GRN approval adds to both), so copying them into HQ's Open stock
    //    double-counted every branch's stock under HQ. branch_inventory (step 1) is the
    //    per-branch source of truth.

    if (toInsert.length > 0) {
      let { error: insErr } = await supabase.from('inventory_balances').insert(toInsert);
      if (insErr && isIdTypeError(insErr)) {
        ({ error: insErr } = await supabase.from('inventory_balances').insert(toInsert.map((r) => ({ ...r, fabric_id: null, trim_id: null }))));
      }
      if (insErr) console.error('[StockTier] Open stock sync insert failed:', insErr.message);
    }
  } catch (syncErr) {
    console.warn('[StockTier] syncExistingInventoryToOpenStock warning:', syncErr.message);
  }
}

/**
 * GET /api/stock-tiers/summary
 * - Open Stock: visible across ALL branches & HQ
 * - Reserved Stock (Deal): HQ sees all; Branch sees ONLY its own
 * - Committed Stock (Sales Order -> Proforma): HQ sees all; Branch sees ONLY its own
 */
exports.getStockSummary = async (req, res) => {
  try {
    await syncExistingInventoryToOpenStock();
    const isHq = await isHqOrAdminUser(req.user);
    const userBranchId = req.user?.branchId ? Number(req.user.branchId) : null;
    const requestedBranchId = req.query.branch_id && req.query.branch_id !== 'all' ? Number(req.query.branch_id) : null;

    // 1. Open Stock (global across all warehouse branches & HQ; excludes Central Factory production units)
    let openQ = supabase
      .from('inventory_balances')
      .select('*, branches(id, name, code, tier, is_hq, is_factory, has_warehouse)')
      .gt('open_qty', 0)
      .order('updated_at', { ascending: false });
    if (requestedBranchId) {
      openQ = openQ.eq('branch_id', requestedBranchId);
    }

    const { data: openData, error: openErr } = await openQ;
    if (openErr) {
      // Graceful fallback if table hasn't been migrated yet
      if (String(openErr.message || '').toLowerCase().includes('inventory_balances')) {
        return res.json({
          is_hq: isHq,
          user_branch_id: userBranchId,
          open_stock: [],
          reserved_stock: [],
          committed_stock: [],
          migration_pending: true,
        });
      }
      throw openErr;
    }

    const filteredOpen = (openData || []).filter((row) => !row.branches || !isFactoryUnit(row.branches));

    // Resolve master unit_price for any inventory_balances rows whose unit_price is 0/null
    const needsPrice = filteredOpen.filter((r) => !(Number(r.unit_price) > 0));
    const missingFabIds = [...new Set(needsPrice.filter((r) => r.fabric_id).map((r) => r.fabric_id))];
    const missingTrimIds = [...new Set(needsPrice.filter((r) => r.trim_id).map((r) => r.trim_id))];
    const missingProdIds = [...new Set(needsPrice.filter((r) => r.product_id).map((r) => r.product_id))];
    const hasUnlinkedPriceRows = needsPrice.some((r) => !r.fabric_id && !r.trim_id && !r.product_id);

    const [fabPricesRes, trimPricesRes, prodPricesRes] = await Promise.all([
      hasUnlinkedPriceRows
        ? supabase.from('fabrics').select('id, name, brand_name, cost_per_meter')
        : missingFabIds.length
          ? supabase.from('fabrics').select('id, name, brand_name, cost_per_meter').in('id', missingFabIds)
          : Promise.resolve({ data: [] }),
      hasUnlinkedPriceRows
        ? supabase.from('trims').select('id, name, cost_per_unit')
        : missingTrimIds.length
          ? supabase.from('trims').select('id, name, cost_per_unit').in('id', missingTrimIds)
          : Promise.resolve({ data: [] }),
      hasUnlinkedPriceRows
        ? supabase.from('products').select('id, name, selling_price, cost_price')
        : missingProdIds.length
          ? supabase.from('products').select('id, name, selling_price, cost_price').in('id', missingProdIds)
          : Promise.resolve({ data: [] }),
    ]);

    const fabPriceMap = new Map((fabPricesRes.data || []).map((f) => [Number(f.id), Number(f.cost_per_meter || 0)]));
    const fabNamePriceMap = new Map();
    for (const f of fabPricesRes.data || []) {
      const p = Number(f.cost_per_meter || 0);
      if (f.name) fabNamePriceMap.set(String(f.name).trim().toLowerCase(), p);
      const full = [f.brand_name, f.name].filter(Boolean).join(' ').trim().toLowerCase();
      if (full) fabNamePriceMap.set(full, p);
    }
    const trimPriceMap = new Map((trimPricesRes.data || []).map((t) => [Number(t.id), Number(t.cost_per_unit || 0)]));
    const trimNamePriceMap = new Map((trimPricesRes.data || []).map((t) => [String(t.name || '').trim().toLowerCase(), Number(t.cost_per_unit || 0)]));
    const prodPriceMap = new Map((prodPricesRes.data || []).map((p) => [Number(p.id), Number(p.selling_price || p.cost_price || 0)]));
    const prodNamePriceMap = new Map((prodPricesRes.data || []).map((p) => [String(p.name || '').trim().toLowerCase(), Number(p.selling_price || p.cost_price || 0)]));

    const branchMarkupPercent = await getBranchMarkupPercent();
    const openStock = filteredOpen.map((row) => {
      let resolvedPrice = Number(row.unit_price || 0);
      const nm = String(row.item_name || '').trim().toLowerCase();
      if (!(resolvedPrice > 0)) {
        if (row.fabric_id) resolvedPrice = fabPriceMap.get(Number(row.fabric_id)) || 0;
        else if (row.trim_id) resolvedPrice = trimPriceMap.get(Number(row.trim_id)) || 0;
        else if (row.product_id) resolvedPrice = prodPriceMap.get(Number(row.product_id)) || 0;
        if (!(resolvedPrice > 0) && nm) {
          if (row.item_type === 'fabric') resolvedPrice = fabNamePriceMap.get(nm) || 0;
          else if (row.item_type === 'trim') resolvedPrice = trimNamePriceMap.get(nm) || 0;
          else resolvedPrice = prodNamePriceMap.get(nm) || 0;
        }
      }
      return applyBranchPricingToRecord(
        {
          ...row,
          unit_price: resolvedPrice,
          branch_name: row.branches?.name || `Branch #${row.branch_id}`,
          is_hq_location: Boolean(row.branches?.is_hq),
        },
        isHq,
        ['unit_price'],
        branchMarkupPercent
      );
    });

    // 2. Reserved Stock (Deal) — HQ sees all, Branch sees ONLY own
    let resQ = supabase
      .from('stock_allocations')
      .select('*, branches(id, name, code, is_hq)')
      .eq('allocation_type', 'RESERVED')
      .eq('status', 'ACTIVE')
      .order('created_at', { ascending: false });

    if (!isHq) {
      if (!userBranchId) {
        resQ = resQ.eq('branch_id', -1); // no branch assigned -> empty
      } else {
        resQ = resQ.eq('branch_id', userBranchId);
      }
    } else if (requestedBranchId) {
      resQ = resQ.eq('branch_id', requestedBranchId);
    }

    const { data: resData, error: resErr } = await resQ;
    if (resErr) throw resErr;

    // 3. Committed Stock (Order -> Proforma) — HQ sees all, Branch sees ONLY own
    let comQ = supabase
      .from('stock_allocations')
      .select('*, branches(id, name, code, is_hq)')
      .eq('allocation_type', 'COMMITTED')
      .eq('status', 'ACTIVE')
      .order('created_at', { ascending: false });

    if (!isHq) {
      if (!userBranchId) {
        comQ = comQ.eq('branch_id', -1);
      } else {
        comQ = comQ.eq('branch_id', userBranchId);
      }
    } else if (requestedBranchId) {
      comQ = comQ.eq('branch_id', requestedBranchId);
    }

    const { data: comData, error: comErr } = await comQ;
    if (comErr) throw comErr;

    res.json({
      is_hq: isHq,
      user_branch_id: userBranchId,
      branch_markup_percent: branchMarkupPercent,
      open_stock: openStock,
      reserved_stock: (resData || []).map((r) => ({
        ...r,
        branch_name: r.branches?.name || `Branch #${r.branch_id}`,
      })),
      committed_stock: (comData || []).map((c) => ({
        ...c,
        branch_name: c.branches?.name || `Branch #${c.branch_id}`,
      })),
    });
  } catch (err) {
    console.error('[StockTier] getStockSummary error:', err.message);
    res.status(500).json({ error: err.message });
  }
};

/**
 * PUT /api/stock-tiers/markup-percent
 * Update global branch transfer / pricing markup % (HQ / Admin only).
 */
exports.updateBranchMarkupPercent = async (req, res) => {
  try {
    const isHq = await isHqOrAdminUser(req.user);
    if (!isHq) {
      return res.status(403).json({ error: 'Only HQ / Admin can update the branch markup percentage.' });
    }
    const pct = Number(req.body?.branch_markup_percent);
    if (!Number.isFinite(pct) || pct < 0 || pct > 500) {
      return res.status(400).json({ error: 'branch_markup_percent must be a number between 0 and 500.' });
    }
    const rounded = Number(pct.toFixed(2));
    const { error } = await supabase
      .from('company_settings')
      .update({ branch_markup_percent: rounded, updated_at: new Date().toISOString() })
      .eq('id', 1);
    if (error) {
      if (String(error.message || '').toLowerCase().includes('branch_markup_percent')) {
        return res.status(400).json({
          error: 'Database column company_settings.branch_markup_percent is missing. Please run migration 20261230_branch_markup_percent.sql.',
        });
      }
      throw error;
    }
    invalidateBranchMarkupCache();
    res.json({ success: true, branch_markup_percent: rounded });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

/**
 * POST /api/stock-tiers/adjust-open
 * Add or update Open Stock at a branch/HQ location.
 */
exports.adjustOpenStock = async (req, res) => {
  return res.status(403).json({
    error: 'Manual stock additions are disabled. Stock is updated only through GRN Entry & Approval.',
  });
};

async function _disabledAdjustOpenStock(req, res) {
  try {
    const isHq = await isHqOrAdminUser(req.user);
    const defaultHqId = await getHqWarehouseBranchId();
    const targetBranchId = isHq && req.body.branch_id
      ? Number(req.body.branch_id)
      : Number(req.user?.branchId || req.body.branch_id || defaultHqId || 1);

    const whCheck = await assertWarehouseBranch(targetBranchId);
    if (!whCheck.ok) {
      return res.status(400).json({ error: whCheck.error });
    }

    const { item_type = 'product', product_id, fabric_id, trim_id, item_name, size = '', qty, unit_price = 0 } = req.body || {};
    const addQty = Number(qty || 0);
    if (!item_name || !Number.isFinite(addQty) || addQty === 0) {
      return res.status(400).json({ error: 'item_name and non-zero qty are required.' });
    }

    const prodNum = tierIdValue('product', product_id);
    let fabNum = tierIdValue('fabric', fabric_id);
    let trimNum = tierIdValue('trim', trim_id);
    const baseQ = () => supabase
      .from('inventory_balances')
      .select('*')
      .eq('branch_id', targetBranchId)
      .eq('item_type', item_type)
      .eq('size', size || '');
    let existing = null;
    const idFilter = prodNum !== null ? ['product_id', prodNum] : fabNum !== null ? ['fabric_id', fabNum] : trimNum !== null ? ['trim_id', trimNum] : null;
    if (idFilter) {
      const r = await baseQ().eq(idFilter[0], idFilter[1]).limit(1).maybeSingle();
      if (r.error && isIdTypeError(r.error)) { fabNum = null; trimNum = null; } // column still BIGINT: match by name
      else if (r.error) throw r.error;
      else existing = r.data;
    }
    if (!existing) {
      const r = await baseQ().ilike('item_name', String(item_name).trim()).limit(1).maybeSingle();
      if (r.error) throw r.error;
      existing = r.data;
    }

    if (existing) {
      const nextOpen = Math.max(0, Number(existing.open_qty || 0) + addQty);
      const { data: updated, error } = await supabase
        .from('inventory_balances')
        .update({
          open_qty: nextOpen,
          unit_price: Number(unit_price) > 0 ? Number(unit_price) : existing.unit_price,
          updated_at: new Date().toISOString(),
        })
        .eq('id', existing.id)
        .select()
        .single();
      if (error) throw error;
      return res.json(updated);
    }

    const newRow = {
      branch_id: targetBranchId,
      item_type,
      product_id: prodNum,
      fabric_id: fabNum,
      trim_id: trimNum,
      item_name,
      size: size || '',
      open_qty: Math.max(0, addQty),
      reserved_qty: 0,
      committed_qty: 0,
      unit_price: Number(unit_price || 0),
    };
    let { data: created, error } = await supabase.from('inventory_balances').insert([newRow]).select().single();
    if (error && isIdTypeError(error)) {
      ({ data: created, error } = await supabase.from('inventory_balances').insert([{ ...newRow, fabric_id: null, trim_id: null }]).select().single());
    }
    if (error) throw error;
    res.status(201).json(created);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

/**
 * POST /api/stock-tiers/reserve-deal
 * Reserve Open Stock against a Deal (Open -> Reserved).
 */
exports.reserveForDeal = async (req, res) => {
  try {
    const isHq = await isHqOrAdminUser(req.user);
    const { inventory_balance_id, deal_id, deal_no, customer_name, qty } = req.body || {};
    const reqQty = Number(qty || 0);
    if (!inventory_balance_id || !deal_id || reqQty <= 0) {
      return res.status(400).json({ error: 'inventory_balance_id, deal_id, and positive qty are required.' });
    }

    const { data: bal, error: bErr } = await supabase
      .from('inventory_balances')
      .select('*')
      .eq('id', Number(inventory_balance_id))
      .single();
    if (bErr || !bal) return res.status(404).json({ error: 'Stock balance record not found.' });

    if (!isHq && req.user?.branchId && Number(bal.branch_id) !== Number(req.user.branchId)) {
      return res.status(403).json({ error: 'You can only reserve stock from your own branch.' });
    }
    if (Number(bal.open_qty || 0) < reqQty) {
      return res.status(400).json({ error: `Insufficient open stock. Available: ${bal.open_qty}` });
    }

    const { error: uErr } = await supabase
      .from('inventory_balances')
      .update({
        open_qty: Number(bal.open_qty) - reqQty,
        reserved_qty: Number(bal.reserved_qty || 0) + reqQty,
        updated_at: new Date().toISOString(),
      })
      .eq('id', bal.id);
    if (uErr) throw uErr;

    const { data: alloc, error: aErr } = await supabase
      .from('stock_allocations')
      .insert([{
        branch_id: bal.branch_id,
        inventory_balance_id: bal.id,
        item_type: bal.item_type,
        item_id: bal.product_id || bal.fabric_id || bal.trim_id || null,
        item_name: bal.item_name,
        size: bal.size || '',
        allocation_type: 'RESERVED',
        source_type: 'DEAL',
        source_id: Number(deal_id),
        source_no: deal_no || `DEAL-${deal_id}`,
        customer_name: customer_name || null,
        qty: reqQty,
        status: 'ACTIVE',
        created_by: req.user?.fullName || req.user?.id || 'System',
      }])
      .select()
      .single();
    if (aErr) throw aErr;

    res.status(201).json(alloc);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

/**
 * POST /api/stock-tiers/release-allocation/:id
 * Release an active RESERVED allocation back to Open Stock.
 */
exports.releaseAllocation = async (req, res) => {
  try {
    const isHq = await isHqOrAdminUser(req.user);
    const { id } = req.params;
    const { data: alloc, error: fErr } = await supabase
      .from('stock_allocations')
      .select('*')
      .eq('id', Number(id))
      .single();
    if (fErr || !alloc) return res.status(404).json({ error: 'Allocation not found.' });
    if (alloc.status !== 'ACTIVE') {
      return res.status(400).json({ error: 'Only active allocations can be released.' });
    }
    if (!isHq && req.user?.branchId && Number(alloc.branch_id) !== Number(req.user.branchId)) {
      return res.status(403).json({ error: 'Access denied for another branch allocation.' });
    }

    if (alloc.inventory_balance_id) {
      const { data: bal } = await supabase
        .from('inventory_balances')
        .select('*')
        .eq('id', alloc.inventory_balance_id)
        .maybeSingle();
      if (bal) {
        const decField = alloc.allocation_type === 'COMMITTED' ? 'committed_qty' : 'reserved_qty';
        await supabase
          .from('inventory_balances')
          .update({
            open_qty: Number(bal.open_qty || 0) + Number(alloc.qty || 0),
            [decField]: Math.max(0, Number(bal[decField] || 0) - Number(alloc.qty || 0)),
            updated_at: new Date().toISOString(),
          })
          .eq('id', bal.id);
      }
    }

    const { data: updated, error } = await supabase
      .from('stock_allocations')
      .update({ status: 'RELEASED', updated_at: new Date().toISOString() })
      .eq('id', alloc.id)
      .select()
      .single();
    if (error) throw error;

    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

/**
 * POST /api/stock-tiers/commit-order-proforma
 * Hard-lock Committed Stock ONLY when Proforma is converted from a Sales Order.
 * Manual proforma invoices are explicitly blocked from locking committed stock.
 */
exports.commitForOrderProforma = async (req, res) => {
  try {
    const isHq = await isHqOrAdminUser(req.user);
    const {
      is_manual_proforma,
      order_id,
      proforma_no,
      customer_name,
      deal_id,
      inventory_balance_id,
      qty,
    } = req.body || {};

    if (is_manual_proforma || !order_id) {
      return res.status(400).json({
        error: 'Committed stock can only be locked against a Proforma Invoice converted from a Sales Order (not manual proformas).',
      });
    }

    const reqQty = Number(qty || 0);
    if (!inventory_balance_id || reqQty <= 0) {
      return res.status(400).json({ error: 'inventory_balance_id and positive qty are required.' });
    }

    const { data: bal, error: bErr } = await supabase
      .from('inventory_balances')
      .select('*')
      .eq('id', Number(inventory_balance_id))
      .single();
    if (bErr || !bal) return res.status(404).json({ error: 'Stock balance record not found.' });

    if (!isHq && req.user?.branchId && Number(bal.branch_id) !== Number(req.user.branchId)) {
      return res.status(403).json({ error: 'You can only commit stock from your own branch.' });
    }

    // Consume Deal reserved stock first if deal_id is provided
    let fromReserved = 0;
    if (deal_id) {
      const { data: dealAllocs } = await supabase
        .from('stock_allocations')
        .select('*')
        .eq('source_type', 'DEAL')
        .eq('source_id', Number(deal_id))
        .eq('inventory_balance_id', bal.id)
        .eq('allocation_type', 'RESERVED')
        .eq('status', 'ACTIVE');
      for (const da of dealAllocs || []) {
        if (fromReserved >= reqQty) break;
        const daQty = Number(da.qty || 0);
        const take = Math.min(daQty, reqQty - fromReserved);
        fromReserved += take;
        if (take >= daQty) {
          await supabase
            .from('stock_allocations')
            .update({ status: 'CONSUMED', updated_at: new Date().toISOString() })
            .eq('id', da.id);
        } else {
          await supabase
            .from('stock_allocations')
            .update({ qty: daQty - take, updated_at: new Date().toISOString() })
            .eq('id', da.id);
        }
      }
    }

    const fromOpen = reqQty - fromReserved;
    if (Number(bal.open_qty || 0) < fromOpen) {
      return res.status(400).json({ error: `Insufficient open stock to commit. Need ${fromOpen}, available ${bal.open_qty}.` });
    }

    const { error: uErr } = await supabase
      .from('inventory_balances')
      .update({
        open_qty: Number(bal.open_qty || 0) - fromOpen,
        reserved_qty: Math.max(0, Number(bal.reserved_qty || 0) - fromReserved),
        committed_qty: Number(bal.committed_qty || 0) + reqQty,
        updated_at: new Date().toISOString(),
      })
      .eq('id', bal.id);
    if (uErr) throw uErr;

    const { data: alloc, error: aErr } = await supabase
      .from('stock_allocations')
      .insert([{
        branch_id: bal.branch_id,
        inventory_balance_id: bal.id,
        item_type: bal.item_type,
        item_id: bal.product_id || bal.fabric_id || bal.trim_id || null,
        item_name: bal.item_name,
        size: bal.size || '',
        allocation_type: 'COMMITTED',
        source_type: 'PROFORMA_FROM_ORDER',
        source_id: Number(order_id),
        source_no: proforma_no || `PI-ORD-${order_id}`,
        customer_name: customer_name || null,
        qty: reqQty,
        status: 'ACTIVE',
        created_by: req.user?.fullName || req.user?.id || 'System',
      }])
      .select()
      .single();
    if (aErr) throw aErr;

    res.status(201).json(alloc);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

/**
 * Helper: Find matching inventory_balances row for a quotation item / order line.
 */
async function findBalanceForOrderLine(branchId, item) {
  let { data: rows } = await supabase
    .from('inventory_balances')
    .select('*')
    .eq('branch_id', Number(branchId));
  if (!rows || rows.length === 0) {
    await syncExistingInventoryToOpenStock();
    const retry = await supabase
      .from('inventory_balances')
      .select('*')
      .eq('branch_id', Number(branchId));
    rows = retry.data || [];
  }
  if (!rows || rows.length === 0) return null;

  const sb = typeof item.size_breakdown === 'string'
    ? (() => { try { return JSON.parse(item.size_breakdown); } catch { return {}; } })()
    : (item.size_breakdown || {});

  const prodId = tierIdValue('product', item.product_id || sb.product_id);
  const fabId = tierIdValue('fabric', item.fabric_id || sb.fabric_id);
  const trimId = tierIdValue('trim', item.trim_id || sb.trim_id);

  const candidateNames = [
    item.manual_item_name,
    sb.product_name,
    sb.manual_item_name,
    sb.item_name,
    sb.name,
    item.products?.name,
    item.item_name,
    item.custom_item_name,
    item.product_name,
    item.item_description,
    item.description,
    item.specification,
    item.sub_details,
    sb.specification,
  ]
    .map((v) => String(v || '').trim().toLowerCase())
    .filter(Boolean);

  if (prodId !== null) {
    const m = rows.find((r) => r.item_type === 'product' && sameId(r.product_id, prodId));
    if (m) return m;
  }
  if (fabId !== null) {
    const m = rows.find((r) => r.item_type === 'fabric' && sameId(r.fabric_id, fabId));
    if (m) return m;
  }
  if (trimId !== null) {
    const m = rows.find((r) => r.item_type === 'trim' && sameId(r.trim_id, trimId));
    if (m) return m;
  }
  for (const cand of candidateNames) {
    const exact = rows.find((r) => sameName(r.item_name, cand));
    if (exact) return exact;
    const tail = cand.includes(' - ') ? cand.split(' - ').pop().trim() : '';
    if (tail) {
      const tailMatch = rows.find((r) => sameName(r.item_name, tail));
      if (tailMatch) return tailMatch;
    }
  }
  return null;
}

async function fetchQuotationItemsForStock(quotationId) {
  const { data, error } = await supabase
    .from('quotation_items')
    .select('*')
    .eq('quotation_id', quotationId);
  return error ? [] : (data || []);
}

/**
 * Internal helper: Reserve Open Stock -> Reserved Stock when a Sales Order is created.
 * Idempotent: skips if ACTIVE RESERVED allocations already exist for this Sales Order.
 */
exports.reserveOrderStockInternal = async (orderId, branchId, performedBy = 'System') => {
  try {
    if (!orderId) return { reserved: 0 };
    const { data: existingAllocs } = await supabase
      .from('stock_allocations')
      .select('id')
      .eq('source_type', 'SALES_ORDER')
      .eq('source_id', Number(orderId))
      .eq('allocation_type', 'RESERVED')
      .eq('status', 'ACTIVE');
    if (existingAllocs && existingAllocs.length > 0) return { reserved: 0, alreadyReserved: true };

    const { data: order } = await supabase
      .from('orders')
      .select('id, order_no, branch_id, quotation_id, quotations(id, organization_id, organizations(name))')
      .eq('id', Number(orderId))
      .maybeSingle();
    if (!order || !order.quotation_id) return { reserved: 0 };

    const effBranchId = Number(branchId || order.branch_id || (await getHqWarehouseBranchId()) || 1);
    const qItems = await fetchQuotationItemsForStock(order.quotation_id);

    let reservedLines = 0;
    for (const item of qItems || []) {
      const reqQty = Number(item.quantity || 0);
      if (reqQty <= 0) continue;
      const bal = await findBalanceForOrderLine(effBranchId, item);
      if (!bal || Number(bal.open_qty || 0) <= 0) continue;

      const take = Math.min(reqQty, Number(bal.open_qty || 0));
      if (take <= 0) continue;

      await supabase
        .from('inventory_balances')
        .update({
          open_qty: Number(bal.open_qty || 0) - take,
          reserved_qty: Number(bal.reserved_qty || 0) + take,
          updated_at: new Date().toISOString(),
        })
        .eq('id', bal.id);

      await supabase.from('stock_allocations').insert([{
        branch_id: bal.branch_id,
        inventory_balance_id: bal.id,
        item_type: bal.item_type,
        item_id: bal.product_id || bal.fabric_id || bal.trim_id || null,
        item_name: bal.item_name,
        size: bal.size || '',
        allocation_type: 'RESERVED',
        source_type: 'SALES_ORDER',
        source_id: Number(order.id),
        source_no: order.order_no,
        customer_name: order.quotations?.organizations?.name || null,
        qty: take,
        status: 'ACTIVE',
        created_by: String(performedBy || 'System'),
      }]);
      reservedLines++;
    }
    return { reserved: reservedLines };
  } catch (err) {
    console.warn('[StockTier] reserveOrderStockInternal warning:', err.message);
    return { reserved: 0, error: err.message };
  }
};

/**
 * Internal helper: Commit Stock (Reserved -> Committed, remainder from Open -> Committed)
 * when an automated or SO-derived Proforma Invoice is created.
 * Idempotent: skips if ACTIVE COMMITTED allocations already exist for this Sales Order.
 */
exports.commitOrderStockInternal = async (orderId, proformaNo, branchId, performedBy = 'System') => {
  try {
    if (!orderId) return { committed: 0 };
    const { data: existingCommit } = await supabase
      .from('stock_allocations')
      .select('id')
      .eq('source_type', 'PROFORMA_FROM_ORDER')
      .eq('source_id', Number(orderId))
      .eq('allocation_type', 'COMMITTED')
      .eq('status', 'ACTIVE');
    if (existingCommit && existingCommit.length > 0) return { committed: 0, alreadyCommitted: true };

    const { data: order } = await supabase
      .from('orders')
      .select('id, order_no, branch_id, quotation_id, quotations(id, organization_id, organizations(name))')
      .eq('id', Number(orderId))
      .maybeSingle();
    if (!order) return { committed: 0 };

    const effBranchId = Number(branchId || order.branch_id || (await getHqWarehouseBranchId()) || 1);
    const customerName = order.quotations?.organizations?.name || null;
    let committedLines = 0;

    // 1. Convert any ACTIVE RESERVED allocations for this Sales Order into COMMITTED
    const { data: activeReserved } = await supabase
      .from('stock_allocations')
      .select('*')
      .eq('source_type', 'SALES_ORDER')
      .eq('source_id', Number(order.id))
      .eq('allocation_type', 'RESERVED')
      .eq('status', 'ACTIVE');

    const committedByBalance = new Map();
    for (const resAlloc of activeReserved || []) {
      const qty = Number(resAlloc.qty || 0);
      if (qty <= 0 || !resAlloc.inventory_balance_id) continue;

      const { data: bal } = await supabase
        .from('inventory_balances')
        .select('*')
        .eq('id', resAlloc.inventory_balance_id)
        .maybeSingle();
      if (bal) {
        await supabase
          .from('inventory_balances')
          .update({
            reserved_qty: Math.max(0, Number(bal.reserved_qty || 0) - qty),
            committed_qty: Number(bal.committed_qty || 0) + qty,
            updated_at: new Date().toISOString(),
          })
          .eq('id', bal.id);
      }

      await supabase
        .from('stock_allocations')
        .update({ status: 'CONSUMED', updated_at: new Date().toISOString() })
        .eq('id', resAlloc.id);

      await supabase.from('stock_allocations').insert([{
        branch_id: resAlloc.branch_id,
        inventory_balance_id: resAlloc.inventory_balance_id,
        item_type: resAlloc.item_type,
        item_id: resAlloc.item_id,
        item_name: resAlloc.item_name,
        size: resAlloc.size || '',
        allocation_type: 'COMMITTED',
        source_type: 'PROFORMA_FROM_ORDER',
        source_id: Number(order.id),
        source_no: proformaNo || order.order_no,
        customer_name: customerName,
        qty,
        status: 'ACTIVE',
        created_by: String(performedBy || 'System'),
      }]);
      committedByBalance.set(
        Number(resAlloc.inventory_balance_id),
        (committedByBalance.get(Number(resAlloc.inventory_balance_id)) || 0) + qty
      );
      committedLines++;
    }

    // 2. For any quotation items not yet covered by reserved stock, commit directly from open_qty
    if (order.quotation_id) {
      const qItems = await fetchQuotationItemsForStock(order.quotation_id);

      for (const item of qItems || []) {
        const reqQty = Number(item.quantity || 0);
        if (reqQty <= 0) continue;
        const bal = await findBalanceForOrderLine(effBranchId, item);
        if (!bal) continue;
        const already = committedByBalance.get(Number(bal.id)) || 0;
        const remainingNeed = Math.max(0, reqQty - already);
        if (remainingNeed <= 0 || Number(bal.open_qty || 0) <= 0) continue;

        const take = Math.min(remainingNeed, Number(bal.open_qty || 0));
        if (take <= 0) continue;

        await supabase
          .from('inventory_balances')
          .update({
            open_qty: Number(bal.open_qty || 0) - take,
            committed_qty: Number(bal.committed_qty || 0) + take,
            updated_at: new Date().toISOString(),
          })
          .eq('id', bal.id);

        await supabase.from('stock_allocations').insert([{
          branch_id: bal.branch_id,
          inventory_balance_id: bal.id,
          item_type: bal.item_type,
          item_id: bal.product_id || bal.fabric_id || bal.trim_id || null,
          item_name: bal.item_name,
          size: bal.size || '',
          allocation_type: 'COMMITTED',
          source_type: 'PROFORMA_FROM_ORDER',
          source_id: Number(order.id),
          source_no: proformaNo || order.order_no,
          customer_name: customerName,
          qty: take,
          status: 'ACTIVE',
          created_by: String(performedBy || 'System'),
        }]);
        committedLines++;
      }
    }

    return { committed: committedLines };
  } catch (err) {
    console.warn('[StockTier] commitOrderStockInternal warning:', err.message);
    return { committed: 0, error: err.message };
  }
};

/**
 * Internal helper: Deduct Open Stock for Counter Sale / In-Stock Direct Tax Invoice.
 */
exports.deductOpenStockForDirectSale = async (branchId, items = []) => {
  const deductions = [];
  for (const it of items || []) {
    const qty = Number(it.quantity || 0);
    if (qty <= 0) continue;

    let bal = null;
    if (it.inventory_balance_id) {
      const { data } = await supabase
        .from('inventory_balances')
        .select('*')
        .eq('id', Number(it.inventory_balance_id))
        .maybeSingle();
      bal = data;
    } else if (branchId) {
      bal = await findBalanceForOrderLine(branchId, it);
    }
    if (!bal) continue;
    if (Number(bal.open_qty || 0) < qty) {
      throw new Error(`Insufficient Open Stock for "${bal.item_name}". Available: ${bal.open_qty}, Requested: ${qty}`);
    }
    deductions.push({ bal, qty });
  }

  for (const d of deductions) {
    await supabase
      .from('inventory_balances')
      .update({
        open_qty: Number(d.bal.open_qty || 0) - d.qty,
        updated_at: new Date().toISOString(),
      })
      .eq('id', d.bal.id);
  }
  return deductions.length;
};
