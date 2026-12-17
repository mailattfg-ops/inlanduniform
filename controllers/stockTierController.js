const supabase = require('../config/supabase');
const { isHqOrAdminUser, applyBranchPricingToRecord, isFactoryUnit, assertWarehouseBranch, getHqWarehouseBranchId } = require('../utils/branchAccess');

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

    const existingKeys = new Set(
      (existingRows || []).map((r) => {
        const refId = r.fabric_id || r.trim_id || r.product_id || r.item_name || '';
        return `${r.branch_id}|${r.item_type}|${refId}|${r.size || ''}`;
      })
    );

    const hqBranchId = await getHqWarehouseBranchId();
    const { data: allBranches } = await supabase.from('branches').select('*');
    const branchMap = new Map((allBranches || []).map((b) => [Number(b.id), b]));

    const toInsert = [];

    // 1. Sync branch_inventory (excluding Factory units)
    const { data: bInv } = await supabase.from('branch_inventory').select('*').gt('quantity', 0);
    for (const row of bInv || []) {
      const br = branchMap.get(Number(row.branch_id));
      if (!row.branch_id || (br && isFactoryUnit(br))) continue;
      const tierType = row.item_type === 'fabric' ? 'fabric' : row.item_type === 'trim' ? 'trim' : 'product';
      const refId = row.item_id ? Number(row.item_id) : row.item_name;
      const sizeVal = row.size || '';
      const key = `${row.branch_id}|${tierType}|${refId}|${sizeVal}`;
      if (existingKeys.has(key)) continue;
      existingKeys.add(key);
      toInsert.push({
        branch_id: Number(row.branch_id),
        item_type: tierType,
        product_id: tierType === 'product' && row.item_id ? Number(row.item_id) : null,
        fabric_id: tierType === 'fabric' && row.item_id ? Number(row.item_id) : null,
        trim_id: tierType === 'trim' && row.item_id ? Number(row.item_id) : null,
        item_name: row.item_name || `Item #${row.item_id}`,
        size: sizeVal,
        open_qty: Number(row.quantity || 0),
        reserved_qty: 0,
        committed_qty: 0,
        unit_price: 0,
      });
    }

    // 2. Sync central fabrics / trims / product_stocks under HQ Central Warehouse
    if (hqBranchId) {
      const [{ data: fabs }, { data: trms }, { data: pStocks }] = await Promise.all([
        supabase.from('fabrics').select('id, name, brand_name, quantity, cost_per_meter').gt('quantity', 0),
        supabase.from('trims').select('id, name, quantity, cost_per_unit').gt('quantity', 0),
        supabase.from('product_stocks').select('product_id, size, quantity, products(id, name, selling_price, cost_price)').gt('quantity', 0),
      ]);

      for (const f of fabs || []) {
        const key = `${hqBranchId}|fabric|${f.id}|`;
        if (existingKeys.has(key)) continue;
        existingKeys.add(key);
        toInsert.push({
          branch_id: hqBranchId,
          item_type: 'fabric',
          fabric_id: f.id,
          item_name: [f.brand_name, f.name].filter(Boolean).join(' ') || `Fabric #${f.id}`,
          size: '',
          open_qty: Number(f.quantity || 0),
          reserved_qty: 0,
          committed_qty: 0,
          unit_price: Number(f.cost_per_meter || 0),
        });
      }

      for (const t of trms || []) {
        const key = `${hqBranchId}|trim|${t.id}|`;
        if (existingKeys.has(key)) continue;
        existingKeys.add(key);
        toInsert.push({
          branch_id: hqBranchId,
          item_type: 'trim',
          trim_id: t.id,
          item_name: t.name || `Trim #${t.id}`,
          size: '',
          open_qty: Number(t.quantity || 0),
          reserved_qty: 0,
          committed_qty: 0,
          unit_price: Number(t.cost_per_unit || 0),
        });
      }

      for (const ps of pStocks || []) {
        const key = `${hqBranchId}|product|${ps.product_id}|${ps.size || ''}`;
        if (existingKeys.has(key)) continue;
        existingKeys.add(key);
        toInsert.push({
          branch_id: hqBranchId,
          item_type: 'product',
          product_id: ps.product_id,
          item_name: ps.products?.name || `Product #${ps.product_id}`,
          size: ps.size || '',
          open_qty: Number(ps.quantity || 0),
          reserved_qty: 0,
          committed_qty: 0,
          unit_price: Number(ps.products?.selling_price || ps.products?.cost_price || 0),
        });
      }
    }

    if (toInsert.length > 0) {
      await supabase.from('inventory_balances').insert(toInsert);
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

    const openStock = (openData || [])
      .filter((row) => !row.branches || !isFactoryUnit(row.branches))
      .map((row) =>
        applyBranchPricingToRecord(
          {
            ...row,
            branch_name: row.branches?.name || `Branch #${row.branch_id}`,
            is_hq_location: Boolean(row.branches?.is_hq),
          },
          isHq,
          ['unit_price']
        )
      );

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

    let q = supabase
      .from('inventory_balances')
      .select('*')
      .eq('branch_id', targetBranchId)
      .eq('item_type', item_type)
      .eq('size', size || '');
    if (product_id) q = q.eq('product_id', Number(product_id));
    else if (fabric_id) q = q.eq('fabric_id', Number(fabric_id));
    else if (trim_id) q = q.eq('trim_id', Number(trim_id));
    else q = q.eq('item_name', item_name);

    const { data: existing } = await q.maybeSingle();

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

    const { data: created, error } = await supabase
      .from('inventory_balances')
      .insert([{
        branch_id: targetBranchId,
        item_type,
        product_id: product_id ? Number(product_id) : null,
        fabric_id: fabric_id ? Number(fabric_id) : null,
        trim_id: trim_id ? Number(trim_id) : null,
        item_name,
        size: size || '',
        open_qty: Math.max(0, addQty),
        reserved_qty: 0,
        committed_qty: 0,
        unit_price: Number(unit_price || 0),
      }])
      .select()
      .single();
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
