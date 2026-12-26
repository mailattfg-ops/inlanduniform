const supabase = require('../config/supabase');
const { logAction } = require('../utils/logger');
const { isFactoryUnit } = require('../utils/branchAccess');

// Helper to check if logged in user is global admin
const isGlobalAdmin = (user) => {
    if (!user) return false;
    const role = user.role || '';
    return role === 'Admin' || role === 'Super Admin' || role === 'SuperAdmin';
};

// 1. List branches (Strictly filtered by branch_id for Branch Accounts)
exports.listBranches = async (req, res) => {
    try {
        const isAdmin = isGlobalAdmin(req.user);
        const userBranchId = req.user?.branchId;

        let query = supabase.from('branches').select('*');

        // Non-admin branch accounts are strictly locked to their own branch profile
        if (!isAdmin && userBranchId) {
            query = query.eq('id', userBranchId);
        }

        const { data, error } = await query.order('created_at', { ascending: true });
        if (error) throw error;

        const includeFactories = req.query?.include_factories === 'true';
        const onlyFactories = req.query?.only_factories === 'true';
        const filteredData = (data || []).filter((b) => {
            if (onlyFactories) return isFactoryUnit(b);
            if (!includeFactories) return !isFactoryUnit(b);
            return true;
        }).sort((a, b) => {
            const ao = a.sort_order !== undefined && a.sort_order !== null && Number(a.sort_order) > 0 ? Number(a.sort_order) : 999999;
            const bo = b.sort_order !== undefined && b.sort_order !== null && Number(b.sort_order) > 0 ? Number(b.sort_order) : 999999;
            if (ao !== bo) return ao - bo;
            return Number(a.id) - Number(b.id);
        });

        // Enrich with employee counts if branch_id exists
        try {
            const { data: empData } = await supabase.from('employees').select('branch_id');
            if (empData) {
                const countMap = {};
                empData.forEach(e => {
                    if (e.branch_id) countMap[e.branch_id] = (countMap[e.branch_id] || 0) + 1;
                });
                const enriched = filteredData.map(b => ({
                    ...b,
                    employee_count: countMap[b.id] || 0
                }));
                return res.json(enriched);
            }
        } catch (e) {
            // If branch_id column not yet present, return data as is
        }

        res.json(filteredData);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

// 1.1 List employees assigned to a branch (or all branches if branchId is 'all')
exports.listBranchEmployees = async (req, res) => {
    try {
        const { branchId } = req.params;
        const isAdmin = isGlobalAdmin(req.user);
        const userBranchId = req.user?.branchId;

        let query = supabase
            .from('employees')
            .select('id, employee_id, full_name, designation, department, contact_mobile, email, joining_date, status, employment_type, branch_id, temp_branch_id, temp_branch_until, temp_branch_notes');

        if (!isAdmin && userBranchId) {
            query = query.or(`branch_id.eq.${userBranchId},temp_branch_id.eq.${userBranchId}`);
        } else if (branchId && branchId !== 'all') {
            query = query.or(`branch_id.eq.${branchId},temp_branch_id.eq.${branchId}`);
        }

        let { data, error } = await query.order('full_name', { ascending: true });
        if (error) {
            // Fallback if temp_branch_id column not present yet
            let fallbackQuery = supabase
                .from('employees')
                .select('id, employee_id, full_name, designation, department, contact_mobile, email, joining_date, status, employment_type, branch_id');
            if (!isAdmin && userBranchId) {
                fallbackQuery = fallbackQuery.eq('branch_id', userBranchId);
            } else if (branchId && branchId !== 'all') {
                fallbackQuery = fallbackQuery.eq('branch_id', branchId);
            }
            const fallbackRes = await fallbackQuery.order('full_name', { ascending: true });
            data = fallbackRes.data || [];
        }
        res.json(data || []);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

// 2. Create branch profile (Admin Only)
exports.createBranch = async (req, res) => {
    try {
        const isAdmin = isGlobalAdmin(req.user);
        if (!isAdmin) {
            return res.status(403).json({ error: 'Only System Administrators can register new branch outlets.' });
        }

        const { code, name, tier, address, contact_number, email, manager_name, manager_email, manager_password, operational_settings } = req.body;

        if (!name || !name.trim()) {
            return res.status(400).json({ error: 'Branch name is required.' });
        }

        // Auto-generate branch code if left blank
        // Branch tier uses the BR01, BR02 ... series (the number is used in document numbers).
        // HQ and Factory keep their existing code style.
        const isBranchTier = tier !== 'Corporate' && tier !== 'Factory';
        let finalCode = (code || '').trim().toUpperCase();
        if (isBranchTier && finalCode) {
            const m = finalCode.match(/^BR-?0*(\d{1,2})$/);
            if (!m || parseInt(m[1], 10) < 1) {
                return res.status(400).json({ error: `Branch code must follow the BR01, BR02 ... series (got '${finalCode}'). Leave blank to auto-generate.` });
            }
            finalCode = `BR${String(parseInt(m[1], 10)).padStart(2, '0')}`;
        }
        if (!finalCode) {
            const { data: existingBranches } = await supabase
                .from('branches')
                .select('code');

            const existingCodes = new Set((existingBranches || []).map(b => (b.code || '').toUpperCase()));
            if (isBranchTier) {
                let maxNo = 0;
                for (const c of existingCodes) {
                    const m = c.match(/^BR-?0*(\d+)$/);
                    if (m) maxNo = Math.max(maxNo, parseInt(m[1], 10));
                }
                finalCode = `BR${String(maxNo + 1).padStart(2, '0')}`;
            } else {
                const tierPrefix = tier === 'Corporate' ? 'HQ' : 'FACT';
                let counter = 1;
                do {
                    finalCode = `${tierPrefix}-${String(counter).padStart(3, '0')}`;
                    counter++;
                } while (existingCodes.has(finalCode));
            }
        }
        {
            const { data: existingBranch } = await supabase
                .from('branches')
                .select('id')
                .eq('code', finalCode)
                .maybeSingle();
            if (existingBranch) {
                return res.status(400).json({ error: `Branch code '${finalCode}' already exists. Please provide a unique code or leave blank to auto-generate.` });
            }
        }

        const { data, error } = await supabase
            .from('branches')
            .insert([{
                code: finalCode,
                name: name.trim(),
                tier: tier || 'Branch',
                address: address || '',
                contact_number: contact_number || '',
                email: email || '',
                operational_settings: operational_settings || {},
                is_active: true
            }])
            .select()
            .single();

        if (error) throw error;

        // Optionally create branch user account credentials if provided
        if (manager_email && manager_password) {
            await supabase
                .from('branch_users')
                .insert([{
                    branch_id: data.id,
                    name: manager_name || `${name} Manager`,
                    email: manager_email.trim().toLowerCase(),
                    password_plain: manager_password,
                    role: (tier === 'Factory') ? 'Factory PO Handler' : 'Branch Manager',
                    is_active: true
                }]);
        }

        // Audit log
        try {
            await logAction(req.user?.id, 'CREATE', 'branch', data.id, {
                code: data.code,
                name: data.name,
                tier: data.tier,
                performed_by_name: req.user?.fullName || req.user?.name || req.user?.email || 'Admin'
            });
        } catch (logErr) {}

        res.status(201).json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

// 3. Update branch
exports.updateBranch = async (req, res) => {
    try {
        const { id } = req.params;
        const isAdmin = isGlobalAdmin(req.user);
        const userBranchId = req.user?.branchId;

        // Non-admin can only update their own branch
        if (!isAdmin && String(userBranchId) !== String(id)) {
            return res.status(403).json({ error: 'Access denied: You can only update your assigned branch details.' });
        }

        const { name, tier, address, contact_number, email, operational_settings, is_active, sort_order } = req.body;

        const updatePayload = {
            name,
            tier,
            address,
            contact_number,
            email,
            operational_settings,
            is_active,
            updated_at: new Date().toISOString()
        };
        if (sort_order !== undefined) updatePayload.sort_order = Number(sort_order);

        const { data, error } = await supabase
            .from('branches')
            .update(updatePayload)
            .eq('id', id)
            .select()
            .single();

        if (error) throw error;

        // Audit log
        try {
            await logAction(req.user?.id, 'UPDATE', 'branch', id, {
                code: data.code,
                name: data.name,
                tier: data.tier,
                performed_by_name: req.user?.fullName || req.user?.name || req.user?.email || 'Admin'
            });
        } catch (logErr) {}

        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

exports.reorderBranches = async (req, res) => {
    try {
        const isAdmin = isGlobalAdmin(req.user);
        if (!isAdmin) {
            return res.status(403).json({ error: 'Only System Administrators can reorder branches.' });
        }
        const { ordered_ids } = req.body || {};
        if (!Array.isArray(ordered_ids) || ordered_ids.length === 0) {
            return res.status(400).json({ error: 'ordered_ids array is required.' });
        }

        const now = new Date().toISOString();
        for (let i = 0; i < ordered_ids.length; i++) {
            const bId = Number(ordered_ids[i]);
            if (!Number.isFinite(bId)) continue;
            const { error } = await supabase
                .from('branches')
                .update({ sort_order: i + 1, updated_at: now })
                .eq('id', bId);
            if (error) {
                if (error.message && error.message.toLowerCase().includes('sort_order')) {
                    return res.status(400).json({ error: 'Please run migration 20261222_branch_zone_sort_order.sql to enable branch ordering.' });
                }
                throw error;
            }
        }
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

// 4. Branch User Credentials Management
exports.listBranchUsers = async (req, res) => {
    try {
        const { branchId } = req.params;
        const isAdmin = isGlobalAdmin(req.user);
        const userBranchId = req.user?.branchId;

        let query = supabase.from('branch_users').select('*, branches(name, code)');

        if (!isAdmin && userBranchId) {
            query = query.eq('branch_id', userBranchId);
        } else if (branchId && branchId !== 'all') {
            query = query.eq('branch_id', branchId);
        }

        const { data, error } = await query.order('created_at', { ascending: false });
        if (error && error.code !== 'PGRST116') throw error;
        res.json(data || []);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

exports.createBranchUser = async (req, res) => {
    try {
        const { branch_id, name, email, password, role } = req.body;
        const isAdmin = isGlobalAdmin(req.user);
        const userBranchId = req.user?.branchId;

        const targetBranchId = (!isAdmin && userBranchId) ? userBranchId : Number(branch_id);

        if (!targetBranchId || !email || !password) {
            return res.status(400).json({ error: 'Branch, email, and password are required.' });
        }

        const { data, error } = await supabase
            .from('branch_users')
            .insert([{
                branch_id: targetBranchId,
                name: name || 'Branch User',
                email: email.trim().toLowerCase(),
                password_plain: password,
                role: role || 'Branch Staff',
                is_active: true
            }])
            .select()
            .single();

        if (error) throw error;
        res.status(201).json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

exports.updateBranchUserMessagingRules = async (req, res) => {
    try {
        const { id } = req.params;
        const {
            messaging_scope = 'all',
            messaging_allowed_roles = [],
            messaging_allowed_branches = [],
            messaging_allowed_users = []
        } = req.body || {};

        const allowedScopes = new Set([
            'all',
            'own_branch',
            'own_branch_and_admins',
            'own_branch_and_seniors',
            'seniors_and_admins',
            'custom',
            'none'
        ]);
        if (!allowedScopes.has(messaging_scope)) {
            return res.status(400).json({ error: 'Invalid messaging scope' });
        }

        const { data, error } = await supabase
            .from('branch_users')
            .update({
                messaging_scope,
                messaging_allowed_roles: Array.isArray(messaging_allowed_roles) ? messaging_allowed_roles : [],
                messaging_allowed_branches: Array.isArray(messaging_allowed_branches) ? messaging_allowed_branches : [],
                messaging_allowed_users: Array.isArray(messaging_allowed_users) ? messaging_allowed_users : []
            })
            .eq('id', id)
            .select()
            .single();

        if (error) throw error;
        res.json({ success: true, branch_user: data });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

exports.updateBranchUserReporting = async (req, res) => {
    try {
        const { id } = req.params;
        const { reports_to_id } = req.body || {};
        const selfCanonical = `branch_user_${id}`;
        if (reports_to_id && String(reports_to_id) === selfCanonical) {
            return res.status(400).json({ error: 'A user cannot report to themselves.' });
        }

        const { data, error } = await supabase
            .from('branch_users')
            .update({ reports_to_id: reports_to_id ? String(reports_to_id) : null })
            .eq('id', id)
            .select()
            .single();

        if (error) throw error;
        res.json({ success: true, branch_user: data });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

// 5. Separate Branch Stock & Inventory (3-Tier Open / Reserved / Committed + legacy branch_inventory)
exports.getBranchInventory = async (req, res) => {
    try {
        const { branchId } = req.params;
        const { item_type, include_allocations } = req.query;
        const isAdmin = isGlobalAdmin(req.user);
        const userBranchId = req.user?.branchId ? Number(req.user.branchId) : null;

        // Non-admin branch users without an assigned branch see nothing (prevent cross-branch leak)
        if (!isAdmin && !userBranchId) {
            return res.json(include_allocations === 'true' ? { items: [], committed_allocations: [] } : []);
        }

        const targetBranchId = !isAdmin
            ? userBranchId
            : (branchId && branchId !== 'all' ? Number(branchId) : null);

        let balQuery = supabase
            .from('inventory_balances')
            .select('*, branches(id, name, code, is_hq, is_factory)');
        let invQuery = supabase.from('branch_inventory').select('*');
        const branchListQuery = supabase.from('branches').select('id, name, code, is_factory');

        if (targetBranchId) {
            balQuery = balQuery.eq('branch_id', targetBranchId);
            invQuery = invQuery.eq('branch_id', targetBranchId);
        }
        if (item_type && item_type !== 'all') {
            balQuery = balQuery.eq('item_type', item_type);
            invQuery = invQuery.eq('item_type', item_type);
        }

        const promises = [balQuery, invQuery, branchListQuery];
        if (include_allocations === 'true') {
            let allocQuery = supabase
                .from('stock_allocations')
                .select('*, branches(id, name, code, is_hq, is_factory)')
                .eq('allocation_type', 'COMMITTED')
                .eq('status', 'ACTIVE')
                .order('created_at', { ascending: false });
            if (targetBranchId) {
                allocQuery = allocQuery.eq('branch_id', targetBranchId);
            }
            promises.push(allocQuery);
        }

        const [balRes, invRes, branchesRes, allocRes] = await Promise.all(promises);
        if (balRes.error && !String(balRes.error.message || '').toLowerCase().includes('inventory_balances')) {
            throw balRes.error;
        }
        if (invRes.error && invRes.error.code !== 'PGRST116') throw invRes.error;

        const branchMap = new Map((branchesRes.data || []).map((b) => [Number(b.id), b]));
        const balRows = (balRes.data || []).filter((r) => !r.branches || !isFactoryUnit(r.branches));
        const invRows = (invRes.data || []).filter((r) => {
            const b = branchMap.get(Number(r.branch_id));
            return !b || !isFactoryUnit(b);
        });

        const makeKey = (branchIdVal, iType, pId, fId, tId, iName, sz) => {
            const idPart = pId ? `p:${pId}` : fId ? `f:${fId}` : tId ? `t:${tId}` : `n:${String(iName || '').trim().toLowerCase()}`;
            return `${branchIdVal}::${String(iType || '').toLowerCase()}::${idPart}::${String(sz || '').trim().toLowerCase()}`;
        };

        const merged = new Map();

        for (const row of invRows) {
            const bId = Number(row.branch_id);
            const bInfo = branchMap.get(bId);
            const key = makeKey(bId, row.item_type, null, null, null, row.item_name, row.size);
            // Also index by item_id if present so inventory_balances can match by FK or name
            const openQty = Number(row.quantity || 0);
            const resQty = Number(row.reserved_quantity || 0);
            merged.set(key, {
                id: `inv-${row.id}`,
                branch_id: bId,
                branch_name: bInfo?.name || `Branch #${bId}`,
                branch_code: bInfo?.code || '',
                item_type: row.item_type,
                item_id: row.item_id || null,
                item_name: row.item_name,
                item_code: row.item_code || '',
                size: row.size || '',
                unit: row.unit || (row.item_type === 'fabric' ? 'Meters' : 'Pcs'),
                quantity: openQty,
                open_qty: openQty,
                reserved_qty: resQty,
                committed_qty: 0,
                low_stock_threshold: Number(row.low_stock_threshold || 10),
                updated_at: row.updated_at,
            });
        }

        for (const bal of balRows) {
            const bId = Number(bal.branch_id);
            const bInfo = bal.branches || branchMap.get(bId);
            const nameKey = makeKey(bId, bal.item_type, null, null, null, bal.item_name, bal.size);
            const fkKey = makeKey(bId, bal.item_type, bal.product_id, bal.fabric_id, bal.trim_id, bal.item_name, bal.size);
            const existing = merged.get(fkKey) || merged.get(nameKey);
            if (existing && nameKey !== fkKey) merged.delete(nameKey);

            const openQty = Number(bal.open_qty || 0);
            const resQty = Number(bal.reserved_qty || 0);
            const comQty = Number(bal.committed_qty || 0);

            merged.set(fkKey, {
                id: `bal-${bal.id}`,
                balance_id: bal.id,
                branch_id: bId,
                branch_name: bInfo?.name || `Branch #${bId}`,
                branch_code: bInfo?.code || '',
                item_type: bal.item_type || 'product',
                product_id: bal.product_id || null,
                fabric_id: bal.fabric_id || null,
                trim_id: bal.trim_id || null,
                item_name: bal.item_name,
                item_code: existing?.item_code || '',
                size: bal.size || '',
                unit: bal.uom || existing?.unit || (bal.item_type === 'fabric' ? 'Meters' : 'Pcs'),
                quantity: openQty,
                open_qty: openQty,
                reserved_qty: resQty,
                committed_qty: comQty,
                low_stock_threshold: existing?.low_stock_threshold || 10,
                updated_at: bal.updated_at || existing?.updated_at,
            });
        }

        const items = Array.from(merged.values()).sort((a, b) =>
            String(a.item_name || '').localeCompare(String(b.item_name || ''))
        );

        if (include_allocations === 'true') {
            const committedAllocations = (allocRes?.data || [])
                .filter((a) => !a.branches || !isFactoryUnit(a.branches))
                .map((a) => ({
                    ...a,
                    branch_name: a.branches?.name || branchMap.get(Number(a.branch_id))?.name || `Branch #${a.branch_id}`,
                    branch_code: a.branches?.code || branchMap.get(Number(a.branch_id))?.code || '',
                }));
            return res.json({ items, committed_allocations: committedAllocations });
        }

        res.json(items);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

exports.adjustBranchInventory = async (req, res) => {
    return res.status(403).json({
        error: 'Manual stock adjustments are disabled. Stock is updated only through GRN Entry & Approval.'
    });
};

async function _disabledAdjustBranchInventory(req, res) {
    try {
        const { branch_id, item_type, item_name, item_code, quantity, type, notes, vendor_bill_no, lump_no, batch_no } = req.body;
        const isAdmin = isGlobalAdmin(req.user);
        const userBranchId = req.user?.branchId;

        // Non-admin branch users can only adjust stock for their assigned branch
        const targetBranchId = (!isAdmin && userBranchId) ? userBranchId : Number(branch_id);

        if (!targetBranchId || !item_type || !item_name || quantity === undefined) {
            return res.status(400).json({ error: 'Branch ID, Item Type, Item Name, and Quantity are required.' });
        }

        const qtyNum = parseFloat(quantity);
        const change = type === 'OUT' ? -qtyNum : qtyNum;

        // PRD M6.2: Batch Number = Vendor Bill Number + Lump Number on purchase inward
        let finalBatchCode = item_code || '';
        if (type === 'IN') {
            if (vendor_bill_no && lump_no) {
                finalBatchCode = `${vendor_bill_no.trim()}-${lump_no.trim()}`;
            } else if (batch_no) {
                finalBatchCode = batch_no.trim();
            }
        }

        // Check if item exists in branch_inventory
        const { data: existing } = await supabase
            .from('branch_inventory')
            .select('*')
            .eq('branch_id', targetBranchId)
            .eq('item_type', item_type)
            .eq('item_name', item_name)
            .maybeSingle();

        let updated;
        if (existing) {
            const newQty = Math.max(0, parseFloat(existing.quantity || 0) + change);
            const updatePayload = {
                quantity: newQty,
                updated_at: new Date().toISOString()
            };
            if (finalBatchCode) {
                updatePayload.item_code = finalBatchCode;
            }
            const { data, error } = await supabase
                .from('branch_inventory')
                .update(updatePayload)
                .eq('id', existing.id)
                .select()
                .single();
            if (error) throw error;
            updated = data;
        } else {
            const { data, error } = await supabase
                .from('branch_inventory')
                .insert([{
                    branch_id: targetBranchId,
                    item_type,
                    item_name,
                    item_code: finalBatchCode,
                    quantity: Math.max(0, change),
                    unit: 'units',
                    updated_at: new Date().toISOString()
                }])
                .select()
                .single();
            if (error) throw error;
            updated = data;
        }

        // PRD M1.7 Audit trail for stock movement
        try {
            await supabase.from('record_activity_logs').insert([{
                entity_type: 'BranchInventory',
                entity_id: updated?.id || targetBranchId,
                action: type === 'IN' ? 'STOCK_INWARD_BATCH' : 'STOCK_OUTWARD',
                performed_by: req.user?.id && /^\d+$/.test(String(req.user.id)) ? parseInt(req.user.id, 10) : null,
                details: {
                    branch_id: targetBranchId,
                    item_type,
                    item_name,
                    batch_no: finalBatchCode,
                    vendor_bill_no: vendor_bill_no || null,
                    lump_no: lump_no || null,
                    quantity: qtyNum,
                    type,
                    notes
                }
            }]);
        } catch (logErr) {
            console.error('[BranchInventory] Log failed:', logErr.message);
        }

        res.json({ ...updated, batch_no: finalBatchCode, vendor_bill_no, lump_no });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

// 6. Inter-Branch Stock Transfers
exports.listStockTransfers = async (req, res) => {
    try {
        const isAdmin = isGlobalAdmin(req.user);
        const userBranchId = req.user?.branchId;

        let query = supabase
            .from('inter_branch_transfers')
            .select('*, from_branch:branches!from_branch_id(name, code), to_branch:branches!to_branch_id(name, code)');

        if (!isAdmin && userBranchId) {
            query = query.or(`from_branch_id.eq.${userBranchId},to_branch_id.eq.${userBranchId}`);
        }

        const { data, error } = await query.order('created_at', { ascending: false });
        if (error && error.code !== 'PGRST116') throw error;
        res.json(data || []);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

exports.createStockTransfer = async (req, res) => {
    try {
        const { from_branch_id, to_branch_id, item_type, item_id, item_name, size, uom, quantity, batch_details, notes } = req.body;
        const isAdmin = isGlobalAdmin(req.user);
        const userBranchId = req.user?.branchId;

        const sourceBranchId = (!isAdmin && userBranchId) ? userBranchId : Number(from_branch_id);
        const destBranchId = Number(to_branch_id);

        if (!sourceBranchId || !destBranchId || !item_name) {
            return res.status(400).json({ error: 'Source Branch, Destination Branch, and Item are required.' });
        }
        if (sourceBranchId === destBranchId) {
            return res.status(400).json({ error: 'Source and Destination branches must be different.' });
        }

        const cleanBatches = Array.isArray(batch_details)
            ? batch_details
                .map((b) => ({
                    batch_id: b.batch_id ? Number(b.batch_id) : null,
                    batch_no: String(b.batch_no || '').trim(),
                    lump_no: String(b.lump_no || '').trim(),
                    qty: Math.round((parseFloat(b.qty || 0) || 0) * 1000) / 1000,
                    uom: String(b.uom || uom || 'units').trim(),
                }))
                .filter((b) => b.qty > 0)
            : [];

        const totalQty = cleanBatches.length > 0
            ? Math.round(cleanBatches.reduce((s, b) => s + b.qty, 0) * 1000) / 1000
            : Math.round((parseFloat(quantity || 0) || 0) * 1000) / 1000;

        if (!(totalQty > 0)) {
            return res.status(400).json({ error: 'Transfer quantity must be greater than 0.' });
        }

        // Validate source batch availability if specific batches are selected
        if (cleanBatches.length > 0) {
            for (const b of cleanBatches) {
                if (!b.batch_id) continue;
                const { data: srcBatch } = await supabase
                    .from('branch_stock_batches')
                    .select('id, branch_id, remaining_qty, lump_no')
                    .eq('id', b.batch_id)
                    .maybeSingle();
                if (!srcBatch || Number(srcBatch.branch_id) !== sourceBranchId) {
                    return res.status(400).json({ error: `Batch unit ${b.lump_no || b.batch_id} is not in the source branch.` });
                }
                if (parseFloat(srcBatch.remaining_qty || 0) + 0.001 < b.qty) {
                    return res.status(400).json({ error: `Insufficient remaining quantity in ${srcBatch.lump_no} (available: ${srcBatch.remaining_qty}).` });
                }
            }
        }

        const transfer_no = `TRF-${Date.now().toString().slice(-6)}`;
        const insertPayload = {
            transfer_no,
            from_branch_id: sourceBranchId,
            to_branch_id: destBranchId,
            item_type: item_type || 'product',
            item_id: item_id ? String(item_id) : null,
            item_name,
            size: size ? String(size).trim() : null,
            uom: uom || (item_type === 'fabric' ? 'Meters' : 'pcs'),
            quantity: totalQty,
            batch_details: cleanBatches,
            stock_moved: false,
            status: 'Dispatched',
            notes: notes || ''
        };

        let { data, error } = await supabase
            .from('inter_branch_transfers')
            .insert([insertPayload])
            .select()
            .single();

        if (error && (error.code === 'PGRST204' || String(error.message || '').includes('column'))) {
            // Fallback if migration columns are not applied yet
            const fallbackPayload = {
                transfer_no,
                from_branch_id: sourceBranchId,
                to_branch_id: destBranchId,
                item_type: item_type || 'product',
                item_name,
                quantity: totalQty,
                status: 'Dispatched',
                notes: notes || ''
            };
            const retry = await supabase.from('inter_branch_transfers').insert([fallbackPayload]).select().single();
            data = retry.data;
            error = retry.error;
        }

        if (error) throw error;
        res.status(201).json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

exports.updateTransferStatus = async (req, res) => {
    try {
        const { id } = req.params;
        const { status } = req.body; // 'Received' | 'Cancelled'

        const { data: existing, error: fetchErr } = await supabase
            .from('inter_branch_transfers')
            .select('*')
            .eq('id', id)
            .single();

        if (fetchErr || !existing) {
            return res.status(404).json({ error: 'Stock transfer not found.' });
        }

        if (existing.status === 'Received' && status === 'Received') {
            return res.status(400).json({ error: 'Transfer has already been marked Received.' });
        }
        if (existing.status === 'Cancelled') {
            return res.status(400).json({ error: 'Cancelled transfer cannot be updated.' });
        }

        // Move branch stock & batch units atomically when marked Received (idempotent via stock_moved)
        if (status === 'Received' && !existing.stock_moved) {
            const qty = Math.round((parseFloat(existing.quantity || 0) || 0) * 1000) / 1000;
            const itemType = existing.item_type || 'product';
            const effSize = existing.size || null;
            const batches = Array.isArray(existing.batch_details) ? existing.batch_details : [];

            // 1. Deduct from source branch_inventory
            let srcQ = supabase
                .from('branch_inventory')
                .select('*')
                .eq('branch_id', existing.from_branch_id)
                .eq('item_type', itemType);
            if (existing.item_id) srcQ = srcQ.eq('item_id', String(existing.item_id));
            else srcQ = srcQ.eq('item_name', existing.item_name);
            if (effSize) srcQ = srcQ.eq('size', effSize);

            const { data: srcInv } = await srcQ.maybeSingle();
            if (srcInv) {
                await supabase
                    .from('branch_inventory')
                    .update({
                        quantity: Math.max(0, Math.round((parseFloat(srcInv.quantity || 0) - qty) * 1000) / 1000),
                        updated_at: new Date().toISOString(),
                    })
                    .eq('id', srcInv.id);
            }

            // 2. Credit destination branch_inventory
            let dstQ = supabase
                .from('branch_inventory')
                .select('*')
                .eq('branch_id', existing.to_branch_id)
                .eq('item_type', itemType);
            if (existing.item_id) dstQ = dstQ.eq('item_id', String(existing.item_id));
            else dstQ = dstQ.eq('item_name', existing.item_name);
            if (effSize) dstQ = dstQ.eq('size', effSize);

            const { data: dstInv } = await dstQ.maybeSingle();
            if (dstInv) {
                await supabase
                    .from('branch_inventory')
                    .update({
                        quantity: Math.round((parseFloat(dstInv.quantity || 0) + qty) * 1000) / 1000,
                        updated_at: new Date().toISOString(),
                    })
                    .eq('id', dstInv.id);
            } else {
                await supabase.from('branch_inventory').insert([{
                    branch_id: existing.to_branch_id,
                    item_type: itemType,
                    item_id: existing.item_id ? String(existing.item_id) : (srcInv?.item_id || null),
                    item_name: existing.item_name,
                    item_code: srcInv?.item_code || '',
                    size: effSize,
                    quantity: qty,
                    unit: existing.uom || srcInv?.unit || 'units',
                    updated_at: new Date().toISOString(),
                }]);
            }

            // 3. Move individual lump/packet/roll batches if batch_details were specified
            for (let idx = 0; idx < batches.length; idx++) {
                const b = batches[idx];
                if (!b.batch_id || !(b.qty > 0)) continue;
                const { data: srcBatch } = await supabase
                    .from('branch_stock_batches')
                    .select('*')
                    .eq('id', b.batch_id)
                    .maybeSingle();
                if (!srcBatch) continue;

                const newRem = Math.max(0, Math.round((parseFloat(srcBatch.remaining_qty || 0) - b.qty) * 1000) / 1000);
                const nextStatus = newRem <= 0.001 ? 'Depleted' : newRem < parseFloat(srcBatch.initial_qty || 0) ? 'Partial' : 'Available';

                await supabase
                    .from('branch_stock_batches')
                    .update({
                        remaining_qty: newRem,
                        status: nextStatus,
                        updated_at: new Date().toISOString(),
                    })
                    .eq('id', srcBatch.id);

                await supabase.from('branch_stock_batches').insert([{
                    branch_id: existing.to_branch_id,
                    grn_id: srcBatch.grn_id,
                    grn_item_id: srcBatch.grn_item_id,
                    item_type: srcBatch.item_type,
                    item_id: srcBatch.item_id,
                    item_code: srcBatch.item_code,
                    item_name: srcBatch.item_name,
                    invoice_alias: srcBatch.invoice_alias,
                    batch_no: srcBatch.batch_no,
                    lump_no: srcBatch.lump_no,
                    unit_batch_code: `${srcBatch.unit_batch_code}-TRF-${existing.id}-B${existing.to_branch_id}-${idx + 1}`,
                    pack_mode: srcBatch.pack_mode,
                    uom: srcBatch.uom,
                    initial_qty: b.qty,
                    remaining_qty: b.qty,
                    unit_price: srcBatch.unit_price,
                    status: 'Available',
                    received_date: new Date().toISOString().slice(0, 10),
                }]);
            }
        }

        const updateFields = {
            status,
            updated_at: new Date().toISOString(),
            ...(status === 'Received' ? { stock_moved: true } : {}),
        };

        let { data, error } = await supabase
            .from('inter_branch_transfers')
            .update(updateFields)
            .eq('id', id)
            .select()
            .single();

        if (error && (error.code === 'PGRST204' || String(error.message || '').includes('stock_moved'))) {
            const retry = await supabase
                .from('inter_branch_transfers')
                .update({ status, updated_at: new Date().toISOString() })
                .eq('id', id)
                .select()
                .single();
            data = retry.data;
            error = retry.error;
        }

        if (error) throw error;
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

exports.reorderBranches = async (req, res) => {
    try {
        const isAdmin = isGlobalAdmin(req.user);
        if (!isAdmin) {
            return res.status(403).json({ error: 'Only System Administrators can reorder branches.' });
        }
        const { ordered_ids } = req.body || {};
        if (!Array.isArray(ordered_ids) || ordered_ids.length === 0) {
            return res.status(400).json({ error: 'ordered_ids array is required.' });
        }

        const now = new Date().toISOString();
        for (let i = 0; i < ordered_ids.length; i++) {
            const bId = Number(ordered_ids[i]);
            if (!Number.isFinite(bId)) continue;
            const { error } = await supabase
                .from('branches')
                .update({ sort_order: i + 1, updated_at: now })
                .eq('id', bId);
            if (error) {
                if (error.message && error.message.toLowerCase().includes('sort_order')) {
                    return res.status(400).json({ error: 'Please run migration 20261222_branch_zone_sort_order.sql to enable branch ordering.' });
                }
                throw error;
            }
        }
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

// Legacy Stock Summary & Purchase Batch
exports.getBranchStockSummary = async (req, res) => {
    try {
        const { branchId } = req.params;
        const { data: movements } = await supabase.from('stock_movements').select('*').eq('branch_id', branchId);
        let totalInward = 0, totalOutward = 0;
        (movements || []).forEach(m => {
            const qty = parseFloat(m.quantity || 0);
            if (m.type === 'IN') totalInward += qty;
            else if (m.type === 'OUT') totalOutward += qty;
        });
        res.json({ branch_id: branchId, total_inward: totalInward, total_outward: totalOutward, closing_stock: totalInward - totalOutward });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

exports.createPurchaseBatch = async (req, res) => {
    try {
        const { vendor_bill_no, lump_no, item_type, branch_id, quantity } = req.body;
        const batch_no = `${vendor_bill_no.trim().toUpperCase()}-${lump_no.trim().toUpperCase()}`;
        const { data, error } = await supabase
            .from('purchase_entry_batches')
            .insert([{ batch_no, vendor_bill_no, lump_no, item_type, branch_id: branch_id || null, quantity: parseFloat(quantity) }])
            .select().single();
        if (error) throw error;
        res.status(201).json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

// 7. Warehouse Rack Storage & Move Rack Items (Rack > Section > Layer, e.g. 1A1, 3B2)
exports.listRackMovements = async (req, res) => {
    try {
        const { branch_id, rack_slot, search } = req.query;
        const isAdmin = isGlobalAdmin(req.user);
        const userBranchId = req.user?.branchId;
        const targetBranchId = (!isAdmin && userBranchId)
            ? Number(userBranchId)
            : (branch_id && branch_id !== 'all' && branch_id !== 'ALL' ? Number(branch_id) : null);

        let query = supabase
            .from('rack_movement_logs')
            .select('*, branches(id, code, name)')
            .order('created_at', { ascending: false })
            .limit(200);

        if (targetBranchId) query = query.eq('branch_id', targetBranchId);
        if (rack_slot) {
            const s = String(rack_slot).trim().toUpperCase();
            query = query.or(`from_slot.eq.${s},to_slot.eq.${s}`);
        }

        const { data, error } = await query;
        if (error) throw error;

        let rows = data || [];
        if (search && String(search).trim()) {
            const q = String(search).trim().toLowerCase();
            rows = rows.filter(
                (r) =>
                    (r.item_name || '').toLowerCase().includes(q) ||
                    (r.batch_no || '').toLowerCase().includes(q) ||
                    (r.lump_no || '').toLowerCase().includes(q) ||
                    (r.from_slot || '').toLowerCase().includes(q) ||
                    (r.to_slot || '').toLowerCase().includes(q)
            );
        }
        res.json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

exports.moveRackItems = async (req, res) => {
    try {
        const { parseAndFormatRackSlot } = require('../utils/rackSlot');
        const { branch_id, moves } = req.body || {};
        const isAdmin = isGlobalAdmin(req.user);
        const userBranchId = req.user?.branchId;
        const targetBranchId = (!isAdmin && userBranchId) ? Number(userBranchId) : Number(branch_id);

        if (!targetBranchId || !Array.isArray(moves) || moves.length === 0) {
            return res.status(400).json({ error: 'Branch ID and at least one rack move item are required.' });
        }

        const movedBy = req.user?.id ? String(req.user.id) : null;
        const movedByName = req.user?.fullName || req.user?.full_name || req.user?.name || req.user?.email || 'Warehouse Staff';
        const results = [];

        for (let idx = 0; idx < moves.length; idx++) {
            const mv = moves[idx];
            const dest = parseAndFormatRackSlot({
                rack_no: mv.to_rack_no,
                rack_section: mv.to_rack_section,
                rack_layer: mv.to_rack_layer,
                rack_slot: mv.to_slot,
            });
            if (!dest) {
                return res.status(400).json({ error: 'Valid destination Rack (>0), Section (A-Z), and Layer (1=Top, 2=Mid, 3=Low) are required.' });
            }

            const { data: srcBatch, error: fetchErr } = await supabase
                .from('branch_stock_batches')
                .select('*')
                .eq('id', mv.batch_id)
                .single();

            if (fetchErr || !srcBatch) {
                return res.status(404).json({ error: `Stock batch #${mv.batch_id} not found.` });
            }
            if (Number(srcBatch.branch_id) !== targetBranchId) {
                return res.status(403).json({ error: `Batch ${srcBatch.lump_no} does not belong to the selected branch.` });
            }

            const availQty = Math.round((parseFloat(srcBatch.remaining_qty || 0) || 0) * 1000) / 1000;
            if (availQty <= 0) {
                return res.status(400).json({ error: `Batch ${srcBatch.lump_no} has no remaining quantity to move.` });
            }

            const moveQty = mv.move_qty !== undefined && mv.move_qty !== '' && mv.move_qty !== null
                ? Math.round((parseFloat(mv.move_qty) || 0) * 1000) / 1000
                : availQty;

            if (moveQty <= 0 || moveQty > availQty + 0.001) {
                return res.status(400).json({ error: `Invalid move quantity (${moveQty}) for ${srcBatch.lump_no} (available: ${availQty}).` });
            }

            const fromSlot = srcBatch.rack_slot || 'Unassigned';
            const isFullMove = Math.abs(moveQty - availQty) <= 0.001;

            if (isFullMove) {
                const { data: updated, error: upErr } = await supabase
                    .from('branch_stock_batches')
                    .update({
                        rack_no: dest.rack_no,
                        rack_section: dest.rack_section,
                        rack_layer: dest.rack_layer,
                        rack_slot: dest.rack_slot,
                        updated_at: new Date().toISOString(),
                    })
                    .eq('id', srcBatch.id)
                    .select()
                    .single();
                if (upErr) throw upErr;
                results.push(updated);
            } else {
                const newSrcRem = Math.max(0, Math.round((availQty - moveQty) * 1000) / 1000);
                const srcStatus = newSrcRem <= 0.001 ? 'Depleted' : 'Partial';
                await supabase
                    .from('branch_stock_batches')
                    .update({
                        remaining_qty: newSrcRem,
                        status: srcStatus,
                        updated_at: new Date().toISOString(),
                    })
                    .eq('id', srcBatch.id);

                const { data: inserted, error: insErr } = await supabase
                    .from('branch_stock_batches')
                    .insert([{
                        branch_id: srcBatch.branch_id,
                        grn_id: srcBatch.grn_id,
                        grn_item_id: srcBatch.grn_item_id,
                        item_type: srcBatch.item_type,
                        item_id: srcBatch.item_id,
                        item_code: srcBatch.item_code,
                        item_name: srcBatch.item_name,
                        invoice_alias: srcBatch.invoice_alias,
                        batch_no: srcBatch.batch_no,
                        lump_no: srcBatch.lump_no,
                        unit_batch_code: `${srcBatch.unit_batch_code}-RM-${Date.now()}-${idx + 1}`,
                        pack_mode: srcBatch.pack_mode,
                        uom: srcBatch.uom,
                        initial_qty: moveQty,
                        remaining_qty: moveQty,
                        unit_price: srcBatch.unit_price,
                        rack_no: dest.rack_no,
                        rack_section: dest.rack_section,
                        rack_layer: dest.rack_layer,
                        rack_slot: dest.rack_slot,
                        status: 'Available',
                        received_date: srcBatch.received_date,
                    }])
                    .select()
                    .single();
                if (insErr) throw insErr;
                results.push(inserted);
            }

            await supabase.from('rack_movement_logs').insert([{
                branch_id: targetBranchId,
                batch_id: srcBatch.id,
                item_type: srcBatch.item_type,
                item_id: srcBatch.item_id,
                item_name: srcBatch.item_name,
                batch_no: srcBatch.batch_no,
                lump_no: srcBatch.lump_no,
                quantity: moveQty,
                uom: srcBatch.uom || 'units',
                from_slot: fromSlot,
                to_slot: dest.rack_slot,
                to_rack_no: dest.rack_no,
                to_rack_section: dest.rack_section,
                to_rack_layer: dest.rack_layer,
                notes: mv.notes ? String(mv.notes).trim() : null,
                moved_by: movedBy,
                moved_by_name: movedByName,
            }]);
        }

        res.json({ success: true, moved_count: results.length, items: results });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};
