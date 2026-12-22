const supabase = require('../config/supabase');
const { notifyOrderEvent } = require('../utils/notify');
const { getOwnScope, ids: ownIds, canHqApprove } = require('../utils/ownScope');
const { generateNextDocumentNumber } = require('../utils/documentNumberGenerator');
const { isFinalSalesOrderStatus, recordFinalSalesOrderExpenses } = require('../utils/soExpenses');
const { toSafeInt } = require('../utils/sanitize');

// Helper to check if user is admin
const isGlobalAdmin = (user) => {
    if (!user) return false;
    const role = user.role || '';
    const permissions = user.permissions || [];
    return role === 'Admin' || role === 'Super Admin' || role === 'SuperAdmin' || permissions.includes('all');
};

// All valid order lifecycle statuses
const VALID_ORDER_STATUSES = [
    'Draft',
    'Held at Branch',
    'Approval Pending',
    'Corporate Accepted',
    'Corporate Rejected',
    'Corporate Hold',
    'Placed',
    'In Production',
    'Shipped',
    'Delivered',
    'Cancelled'
];

// 1. List all orders with branch isolation and status filtering
exports.listOrders = async (req, res) => {
    try {
        const { status, corporate_action, branchId } = req.query;
        const isAdmin = isGlobalAdmin(req.user);
        const userBranchId = req.user?.branchId;
        const userOrgId = req.user?.organizationId;
        const userRole = (req.user?.role || '').toLowerCase();

        // If caller is an individual entity / student, they should not view wholesale commercial orders
        if (userRole === 'entity' || userRole === 'student' || userRole === 'member' || req.user?.memberId) {
            return res.json([]);
        }

        let query = supabase
            .from('orders')
            .select('*, quotations!inner(id, quotation_no, title, final_quote_value, paid_amount, expected_delivery_date, organization_id, metrics_summary, organizations(id, name, address, delivery_address, delivery_city, delivery_state, delivery_pincode, delivery_country, city, state, pincode, contact_person, phone, contact_email))');

        if (userOrgId) {
            query = query.eq('quotations.organization_id', userOrgId);
        } else {
            // Apply branch isolation for branch staff/manager
            const targetBranchId = (!isAdmin && userBranchId) ? userBranchId : (branchId && branchId !== 'all' ? branchId : null);
            if (targetBranchId) {
                query = query.eq('branch_id', targetBranchId);
            }
        }

        if (status) {
            query = query.eq('status', status);
        }
        if (corporate_action) {
            query = query.eq('corporate_action', corporate_action);
        }

        // Salespeople (Marketing / Sales Executive): only orders from their own quotes
        const own = await getOwnScope(req);
        if (own && own.quoteIds.size === 0) return res.json([]);
        if (own) query = query.in('quotation_id', ownIds(own.quoteIds));

        const { data, error } = await query.order('created_at', { ascending: false });

        if (error) throw error;
        res.json(data || []);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

// 10. Create Proforma Invoice from a Sales Order (and commit stock)
exports.createProformaFromOrder = async (req, res) => {
    try {
        const safeOrderId = toSafeInt(req.params.id);
        if (!safeOrderId) return res.status(400).json({ error: 'Invalid Order ID.' });

        const invoiceController = require('./invoiceController');
        const result = await invoiceController.createProformaFromOrderInternal(safeOrderId, req.user);
        res.status(result.created ? 201 : 200).json(result);
    } catch (err) {
        console.error('[OrderController] createProformaFromOrder error:', err.message);
        res.status(500).json({ error: err.message });
    }
};

// 2. Get single order details
exports.getOrderDetails = async (req, res) => {
    try {
        const { id } = req.params;
        const safeId = toSafeInt(id);
        if (!safeId) {
            return res.status(400).json({ error: 'Invalid Order ID.' });
        }
        const { data: order, error } = await supabase
            .from('orders')
            .select('*, quotations(id, quotation_no, title, final_quote_value, paid_amount, expected_delivery_date, organization_id, metrics_summary, organizations(id, name, address, delivery_address, delivery_city, delivery_state, delivery_pincode, delivery_country, city, state, pincode, contact_person, contact_title, contact_designation, phone, contact_email))')
            .eq('id', safeId)
            .single();

        if (error) throw error;
        if (!order) {
            return res.status(404).json({ error: 'Order not found.' });
        }

        const userOrgId = req.user?.organizationId;
        const userRole = (req.user?.role || '').toLowerCase();

        if (userRole === 'entity' || userRole === 'student' || userRole === 'member' || req.user?.memberId) {
            return res.status(403).json({ error: 'Access Denied: Entity members cannot view wholesale orders' });
        }

        if (userOrgId && String(order.quotations?.organization_id) !== String(userOrgId)) {
            return res.status(403).json({ error: "Access Denied: You cannot view another organization's order" });
        }

        // Fetch quotation items for this order's quotation
        let items = [];
        const { data: rawItems, error: itemsError } = await supabase
            .from('quotation_items')
            .select('*, product_types(name)')
            .eq('quotation_id', order.quotation_id);

        if (itemsError) {
            const { data: fallbackItems, error: fallbackError } = await supabase
                .from('quotation_items')
                .select('*')
                .eq('quotation_id', order.quotation_id);
            if (fallbackError) throw fallbackError;
            items = fallbackItems || [];
        } else {
            items = rawItems || [];
        }

        // Hydrate size_breakdown if stored as string or in notes
        items = (items || []).map(it => {
            if ((!it.size_breakdown || typeof it.size_breakdown !== 'object') && it.notes && typeof it.notes === 'string' && it.notes.startsWith('{')) {
                try {
                    it.size_breakdown = JSON.parse(it.notes);
                } catch (e) {}
            } else if (typeof it.size_breakdown === 'string' && it.size_breakdown.startsWith('{')) {
                try {
                    it.size_breakdown = JSON.parse(it.size_breakdown);
                } catch (e) {}
            }
            return it;
        });

        // Enrich product_types if missing
        const pTypeIds = Array.from(new Set(items.map(it => it.product_type_id).filter(Boolean)));
        if (pTypeIds.length > 0 && items.some(it => !it.product_types?.name)) {
            try {
                const { data: pTypes } = await supabase
                    .from('product_types')
                    .select('id, name')
                    .in('id', pTypeIds);
                if (pTypes) {
                    const pTypeMap = {};
                    pTypes.forEach(pt => { pTypeMap[pt.id] = pt; });
                    items.forEach(it => {
                        if (!it.product_types && it.product_type_id && pTypeMap[it.product_type_id]) {
                            it.product_types = pTypeMap[it.product_type_id];
                            it.product_type_name = pTypeMap[it.product_type_id].name;
                        }
                    });
                }
            } catch (ptErr) {
                console.warn('Product types enrichment error:', ptErr.message);
            }
        }

        // Enrich items with actual product names and design numbers
        const productIds = Array.from(new Set(
            items.map(it => it.product_id || it.size_breakdown?.product_id).filter(Boolean)
        ));

        if (productIds.length > 0) {
            const { data: prods } = await supabase
                .from('products')
                .select('id, name, art_number, design_numbers(code)')
                .in('id', productIds);

            if (prods) {
                const prodMap = {};
                prods.forEach(p => {
                    prodMap[String(p.id)] = p;
                });
                items.forEach(it => {
                    const pId = it.product_id || it.size_breakdown?.product_id;
                    if (pId && prodMap[String(pId)]) {
                        const matched = prodMap[String(pId)];
                        if (!it.size_breakdown) it.size_breakdown = {};
                        if (matched.design_numbers?.code) {
                            it.size_breakdown.product_design_number = matched.design_numbers.code;
                        }
                        if (matched.name) {
                            it.product_name = matched.name;
                            it.size_breakdown.product_name = matched.name;
                        }
                        if (matched.art_number && !it.size_breakdown.art_number) {
                            it.size_breakdown.art_number = matched.art_number;
                        }
                    } else if (!it.product_name && it.size_breakdown?.product_name) {
                        it.product_name = it.size_breakdown.product_name;
                    }
                });
            }
        } else {
            items.forEach(it => {
                if (!it.product_name && it.size_breakdown?.product_name) {
                    it.product_name = it.size_breakdown.product_name;
                }
            });
        }

        // Normalize product_name, art_number, design_number, group_design_number, specification across all items
        items.forEach(it => {
            const sb = it.size_breakdown || {};
            if (!it.product_name) {
                it.product_name = it.manual_item_name || sb.product_name || sb.name || it.product_types?.name || it.item_description || null;
            }
            if (!it.art_number) {
                it.art_number = sb.art_number || sb.art_no || null;
            }
            if (!it.design_number) {
                it.design_number = sb.design_number || sb.product_design_number || sb.clean_design_number || null;
            }
            if (!it.group_design_number) {
                it.group_design_number = sb.group_design_number || sb.dng_number || sb.group_design || null;
            }
            if (!it.specification) {
                it.specification = sb.specification || sb.specifications || sb.sub_details || it.specification || it.item_description || null;
            }
        });

        // Enrich items with fabric details if present
        const fabricIds = Array.from(new Set(
            items.map(it => it.fabric_id || it.size_breakdown?.fabric_id).filter(Boolean)
        ));
        if (fabricIds.length > 0) {
            try {
                const { data: fabs } = await supabase
                    .from('fabrics')
                    .select('id, name, fabric_code, color')
                    .in('id', fabricIds);
                if (fabs) {
                    const fabMap = {};
                    fabs.forEach(f => {
                        fabMap[String(f.id)] = f;
                    });
                    items.forEach(it => {
                        const fId = it.fabric_id || it.size_breakdown?.fabric_id;
                        if (fId && fabMap[String(fId)]) {
                            it.fabric_name = fabMap[String(fId)].name;
                            it.fabric_code = fabMap[String(fId)].fabric_code;
                            it.fabric_color = fabMap[String(fId)].color;
                        }
                    });
                }
            } catch (fabErr) {
                console.warn('Fabric enrichment warning:', fabErr.message);
            }
        }

        // Ensure organizations.email is populated from contact_email
        if (order.quotations?.organizations) {
            order.quotations.organizations.email = order.quotations.organizations.contact_email || null;
        }

        res.json({
            ...order,
            items: items || []
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

// 10. Create Proforma Invoice from a Sales Order (and commit stock)
exports.createProformaFromOrder = async (req, res) => {
    try {
        const safeOrderId = toSafeInt(req.params.id);
        if (!safeOrderId) return res.status(400).json({ error: 'Invalid Order ID.' });

        const invoiceController = require('./invoiceController');
        const result = await invoiceController.createProformaFromOrderInternal(safeOrderId, req.user);
        res.status(result.created ? 201 : 200).json(result);
    } catch (err) {
        console.error('[OrderController] createProformaFromOrder error:', err.message);
        res.status(500).json({ error: err.message });
    }
};

// 3. Create order from a paid quotation (defaults to 'Held at Branch')
exports.createOrder = async (req, res) => {
    try {
        const { quotation_id, order_notes, status } = req.body;

        if (!quotation_id) {
            return res.status(400).json({ error: 'Quotation ID is required.' });
        }

        // Fetch quotation status and amount details
        const { data: quotation, error: quoteError } = await supabase
            .from('quotations')
            .select('id, quotation_no, final_quote_value, paid_amount, payment_status, branch_id')
            .eq('id', quotation_id)
            .single();

        if (quoteError || !quotation) {
            return res.status(404).json({ error: 'Quotation not found.' });
        }

        // Verify quotation has a payment (paid_amount > 0)
        if (!quotation.paid_amount || parseFloat(quotation.paid_amount) <= 0) {
            return res.status(400).json({ 
                error: `Order placement requires a payment to be registered. Current paid amount is ${quotation.paid_amount || 0}.` 
            });
        }

        // Check if an order already exists for this quotation
        const { data: existingOrder, error: existingOrderError } = await supabase
            .from('orders')
            .select('id')
            .eq('quotation_id', quotation_id)
            .maybeSingle();

        if (existingOrderError) throw existingOrderError;
        if (existingOrder) {
            return res.status(400).json({ error: 'An order has already been created for this quotation.' });
        }

        // Initial status: Defaults to 'Held at Branch' (or 'Draft' if requested), or 'Placed' for immediate placement
        const initialStatus = status && VALID_ORDER_STATUSES.includes(status) ? status : 'Held at Branch';

        // Generate unique order number and barcode sequence


        const branch_id = req.user?.branchId || quotation.branch_id || null;
        const order_no = await generateNextDocumentNumber(supabase, {
            prefix: 'SO',
            table: 'orders',
            column: 'order_no',
            branch: branch_id || 1,
            date: new Date()
        });
        const barcode = `BRC-${order_no}`;

        const baseOrderPayload = {
            quotation_id,
            branch_id,
            order_no,
            barcode,
            status: initialStatus,
            order_notes: order_notes || '',
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString()
        };

        // Try inserting with corporate_action; if column does not exist in schema cache, fallback to base payload
        let newOrder = null;
        let orderError = null;

        const insertWithCorp = await supabase
            .from('orders')
            .insert([{ ...baseOrderPayload, corporate_action: 'Pending' }])
            .select()
            .single();

        if (insertWithCorp.error) {
            const isColumnMissing = insertWithCorp.error.message?.includes('corporate_action') || insertWithCorp.error.code === 'PGRST204';
            if (isColumnMissing) {
                const insertBase = await supabase
                    .from('orders')
                    .insert([baseOrderPayload])
                    .select()
                    .single();
                newOrder = insertBase.data;
                orderError = insertBase.error;
            } else {
                orderError = insertWithCorp.error;
            }
        } else {
            newOrder = insertWithCorp.data;
        }

        if (orderError) throw orderError;

        // Reserve Open Stock -> Reserved Stock when a Sales Order is created
        try {
            const stockTierController = require('./stockTierController');
            await stockTierController.reserveOrderStockInternal(
                newOrder.id,
                branch_id,
                req.user?.fullName || req.user?.id || 'System'
            );
        } catch (resErr) {
            console.warn('[StockTier] SO reservation warning:', resErr.message);
        }

        // If order was created directly in a confirmed/accepted state, allocate stock and record SO expenses
        if (isFinalSalesOrderStatus(initialStatus)) {
            try {
                const inventoryService = require('../services/inventoryService');
                await inventoryService.allocateStockForOrder(newOrder.id);
            } catch (stockErr) {
                console.error('[InventoryHook] Stock allocation failed:', stockErr.message);
            }
            await recordFinalSalesOrderExpenses({
                supabase,
                order: newOrder,
                performedBy: req.user?.id || null
            });
        }

        // Log action in record_activity_logs
        try {
            await supabase.from('record_activity_logs').insert([{
                entity_type: 'Order',
                entity_id: newOrder.id,
                action: 'CREATE_ORDER',
                performed_by: toSafeInt(req.user?.id),
                performed_by_name: req.user?.fullName || req.user?.email || null,
                details: {
                    quotation_id,
                    order_no,
                    barcode,
                    status: initialStatus,
                    quotation_no: quotation.quotation_no
                }
            }]);

            // Carry forward activity logs & attachments from quotation into the SO (PRD M5.4)
            const { data: quoteLogs } = await supabase
                .from('record_activity_logs')
                .select('*')
                .eq('entity_type', 'Quotation')
                .eq('entity_id', quotation_id);

            if (quoteLogs && quoteLogs.length > 0) {
                const carriedLogs = quoteLogs.map(log => ({
                    entity_type: 'Order',
                    entity_id: newOrder.id,
                    action: `CARRIED_FROM_QUOTATION`,
                    performed_by: log.performed_by,
                    performed_by_name: log.performed_by_name,
                    details: {
                        original_action: log.action,
                        quotation_id,
                        ...log.details
                    },
                    attachments: log.attachments || [],
                    created_at: new Date().toISOString()
                }));
                await supabase.from('record_activity_logs').insert(carriedLogs);
            }
        } catch (logErr) {
            console.error('Logging failed:', logErr.message);
        }

        // Automatically advance linked lead in Sales Pipeline to 'Converted' (Customer Won!)
        try {
            const { data: quoteRec } = await supabase
                .from('quotations')
                .select('organization_id')
                .eq('id', quotation_id)
                .maybeSingle();

            if (quoteRec && quoteRec.organization_id) {
                let { data: leads } = await supabase
                    .from('leads')
                    .select('id, status, remarks, name')
                    .eq('organization_id', quoteRec.organization_id)
                    .in('status', ['Proposal Sent', 'Qualified', 'Contacted', 'New']);

                if (!leads || leads.length === 0) {
                    const { data: org } = await supabase
                        .from('organizations')
                        .select('name')
                        .eq('id', quoteRec.organization_id)
                        .maybeSingle();

                    if (org && org.name) {
                        const { data: matchedLeads } = await supabase
                            .from('leads')
                            .select('id, status, remarks, name')
                            .ilike('name', org.name.trim())
                            .in('status', ['Deals', 'Quotations', 'Proposal Sent', 'Hot Leads', 'Qualified', 'Follow-ups', 'Contacted', 'Sales Leads', 'New Leads', 'Open Leads', 'New']);
                        leads = matchedLeads;
                    }
                }

                if (leads && leads.length > 0) {
                    const now = new Date();
                    const dateStr = now.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
                    const timeStr = now.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });

                    for (const l of leads) {
                        let curRemarks = Array.isArray(l.remarks) ? [...l.remarks] : [];
                        curRemarks.push({
                            date: dateStr,
                            time: timeStr,
                            text: `Converted: Sales Order #${newOrder.order_no} created and confirmed! Pipeline completed at SO Converted Deals.`,
                            stage: 'SO Converted Deals',
                            response_type: 'positive',
                            author: {
                                name: req.user?.fullName || req.user?.full_name || 'Operations Staff',
                                designation: req.user?.designation || req.user?.role || 'Staff',
                                department: req.user?.department || 'Sales & Operations'
                            }
                        });

                        await supabase
                            .from('leads')
                            .update({
                                status: 'SO Converted Deals',
                                remarks: curRemarks,
                                updated_at: new Date()
                            })
                            .eq('id', l.id);

                        await supabase.from('lead_stage_history').insert([{
                            lead_id: l.id,
                            stage: 'SO Converted Deals',
                            transition_reason: `Converted to Sales Order #${newOrder.order_no}`
                        }]).then(() => {}, () => {});

                        await supabase.from('lead_activities').insert([{
                            lead_id: l.id,
                            stage: 'SO Converted Deals',
                            activity_type: 'sales_order_converted',
                            performed_by_name: req.user?.fullName || req.user?.full_name || 'Operations Staff',
                            notes: `Converted to Sales Order #${newOrder.order_no}. Pipeline completed successfully!`,
                            outcome: 'so_converted'
                        }]).then(() => {}, () => {});
                    }
                }
            }
        } catch (leadConvErr) {
            console.warn('Could not auto-advance lead pipeline to SO Converted Deals:', leadConvErr.message);
        }

        res.status(201).json(newOrder);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

// 10. Create Proforma Invoice from a Sales Order (and commit stock)
exports.createProformaFromOrder = async (req, res) => {
    try {
        const safeOrderId = toSafeInt(req.params.id);
        if (!safeOrderId) return res.status(400).json({ error: 'Invalid Order ID.' });

        const invoiceController = require('./invoiceController');
        const result = await invoiceController.createProformaFromOrderInternal(safeOrderId, req.user);
        res.status(result.created ? 201 : 200).json(result);
    } catch (err) {
        console.error('[OrderController] createProformaFromOrder error:', err.message);
        res.status(500).json({ error: err.message });
    }
};

// 4. Branch Manager submits Sales Order to Corporate HQ
exports.submitToCorporate = async (req, res) => {
    try {
        const { id } = req.params;

        // Fetch existing order
        const { data: order, error: fetchError } = await supabase
            .from('orders')
            .select('id, order_no, status, quotation_id')
            .eq('id', id)
            .single();

        if (fetchError || !order) {
            return res.status(404).json({ error: 'Order not found.' });
        }

        // Submissions can only happen from Draft, Held at Branch, or Corporate Rejected (resubmit)
        const submittableStatuses = ['Draft', 'Held at Branch', 'Corporate Rejected'];
        if (!submittableStatuses.includes(order.status)) {
            return res.status(400).json({ 
                error: `Order cannot be submitted to Corporate from current status: ${order.status}. Allowed: ${submittableStatuses.join(', ')}` 
            });
        }

        const submittedAt = new Date().toISOString();
        const updateData = {
            status: 'Approval Pending',
            corporate_action: 'Pending',
            submitted_to_corporate_at: submittedAt,
            updated_at: submittedAt
        };

        let updatedOrder = null;
        const updateWithCorp = await supabase
            .from('orders')
            .update(updateData)
            .eq('id', id)
            .select()
            .single();

        if (updateWithCorp.error) {
            const isColumnMissing = updateWithCorp.error.message?.includes('corporate_') || updateWithCorp.error.code === 'PGRST204';
            if (isColumnMissing) {
                const updateBase = await supabase
                    .from('orders')
                    .update({
                        status: 'Approval Pending',
                        updated_at: submittedAt
                    })
                    .eq('id', id)
                    .select()
                    .single();
                if (updateBase.error) throw updateBase.error;
                updatedOrder = updateBase.data;
            } else {
                throw updateWithCorp.error;
            }
        } else {
            updatedOrder = updateWithCorp.data;
        }

        // Log submission event to activity audit
        try {
            await supabase.from('record_activity_logs').insert([{
                entity_type: 'Order',
                entity_id: id,
                action: 'SUBMIT_TO_CORPORATE',
                performed_by: toSafeInt(req.user?.id),
                performed_by_name: req.user?.fullName || req.user?.email || null,
                details: {
                    order_no: order.order_no,
                    previous_status: order.status,
                    new_status: 'Approval Pending',
                    submitted_at: submittedAt
                }
            }]);
        } catch (logErr) {
            console.error('Logging activity failed:', logErr.message);
        }

        await notifyOrderEvent(req, id, 'order_submitted_hq');
        res.json({
            success: true,
            message: 'Sales Order submitted to Corporate for review.',
            order: updatedOrder
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

// 10. Create Proforma Invoice from a Sales Order (and commit stock)
exports.createProformaFromOrder = async (req, res) => {
    try {
        const safeOrderId = toSafeInt(req.params.id);
        if (!safeOrderId) return res.status(400).json({ error: 'Invalid Order ID.' });

        const invoiceController = require('./invoiceController');
        const result = await invoiceController.createProformaFromOrderInternal(safeOrderId, req.user);
        res.status(result.created ? 201 : 200).json(result);
    } catch (err) {
        console.error('[OrderController] createProformaFromOrder error:', err.message);
        res.status(500).json({ error: err.message });
    }
};

// 5. Corporate Action on Sales Order: Accept / Hold / Reject
exports.corporateAction = async (req, res) => {
    try {
        const { id } = req.params;
        const { action, reason } = req.body; // Accept, Reject, Hold

        // Only designated HQ staff (approve_hq_deals) may accept / hold / reject at HQ
        if (!canHqApprove(req.user)) {
            return res.status(403).json({ error: 'Access Denied: HQ review is restricted to HQ approvers.' });
        }

        const validActions = ['Accept', 'Reject', 'Hold'];
        if (!validActions.includes(action)) {
            return res.status(400).json({ 
                error: `Invalid corporate action. Must be one of: ${validActions.join(', ')}` 
            });
        }

        // Rejection and Hold strictly require an explanation reason
        if ((action === 'Reject' || action === 'Hold') && (!reason || !reason.trim())) {
            return res.status(400).json({ 
                error: `A descriptive reason is required when setting Corporate action to ${action}.` 
            });
        }

        // Fetch existing order
        const { data: order, error: fetchError } = await supabase
            .from('orders')
            .select('id, order_no, status, quotation_id')
            .eq('id', id)
            .single();

        if (fetchError || !order) {
            return res.status(404).json({ error: 'Order not found.' });
        }

        // Action can only be performed when order is in 'Approval Pending' or 'Corporate Hold'
        const actionableStatuses = ['Approval Pending', 'Corporate Hold'];
        if (!actionableStatuses.includes(order.status)) {
            return res.status(400).json({ 
                error: `Corporate action cannot be taken when order status is: ${order.status}. Must be in: ${actionableStatuses.join(', ')}` 
            });
        }

        let newStatus = 'Approval Pending';
        if (action === 'Accept') newStatus = 'Corporate Accepted';
        else if (action === 'Reject') newStatus = 'Corporate Rejected';
        else if (action === 'Hold') newStatus = 'Corporate Hold';

        const actionTimestamp = new Date().toISOString();
        const updateData = {
            status: newStatus,
            corporate_action: action,
            corporate_action_at: actionTimestamp,
            corporate_action_by: req.user?.id || null,
            updated_at: actionTimestamp
        };

        if (action === 'Reject' || action === 'Hold') {
            updateData.corporate_reason = reason.trim();
        }

        let updatedOrder = null;
        const updateWithCorp = await supabase
            .from('orders')
            .update(updateData)
            .eq('id', id)
            .select()
            .single();

        if (updateWithCorp.error) {
            const isColumnMissing = updateWithCorp.error.message?.includes('corporate_') || updateWithCorp.error.code === 'PGRST204';
            if (isColumnMissing) {
                const noteSuffix = ` [Corporate ${action}: ${reason ? reason.trim() : 'Approved'}]`;
                const updateBase = await supabase
                    .from('orders')
                    .update({
                        status: newStatus,
                        order_notes: (order.order_notes || '') + noteSuffix,
                        updated_at: actionTimestamp
                    })
                    .eq('id', id)
                    .select()
                    .single();
                if (updateBase.error) throw updateBase.error;
                updatedOrder = updateBase.data;
            } else {
                throw updateWithCorp.error;
            }
        } else {
            updatedOrder = updateWithCorp.data;
        }

        // Inventory Allocation / Release & Auto-PO Generation Handling
        const inventoryService = require('../services/inventoryService');
        let autoPO = null;
        try {
            if (action === 'Accept') {
                // Check raw materials feasibility and generate PO for deficits
                try {
                    const feasibility = await inventoryService.checkOrderMaterialFeasibility(id);
                    console.log(`[orderController:corporateAction] Feasibility evaluated for Order ${id}:`, {
                        is_sufficient: feasibility?.is_sufficient,
                        shortages_count: feasibility?.shortage_items_count
                    });

                    if (!feasibility.is_sufficient && feasibility.shortages.length > 0) {
                        if (req.body.auto_generate_po !== false) {
                            autoPO = await inventoryService.createAutoPOForOrderShortages(
                                id,
                                feasibility.shortages,
                                req.user?.id
                            );
                            console.log(`[orderController:corporateAction] Generated Auto-PO: ${autoPO?.po_number}`);
                        }
                    }
                } catch (feasibilityErr) {
                    console.error('[orderController:corporateAction] Material feasibility / Auto-PO check error:', feasibilityErr);
                }

                // Confirm stock reservation for the accepted order
                await inventoryService.allocateStockForOrder(id);

                // Record allocated expenses strictly against this final Sales Order
                await recordFinalSalesOrderExpenses({
                    supabase,
                    order: updatedOrder || { ...order, status: 'Corporate Accepted' },
                    performedBy: req.user?.id || null
                });
            } else if (action === 'Reject') {
                // If previously allocated, release reservations
                await inventoryService.releaseStockForOrder(id);
            }
        } catch (stockErr) {
            console.error('[InventoryHook] Corporate action stock update error:', stockErr.message);
        }

        // Log corporate triage action to activity audit
        try {
            await supabase.from('record_activity_logs').insert([{
                entity_type: 'Order',
                entity_id: id,
                action: `CORPORATE_${action.toUpperCase()}`,
                performed_by: toSafeInt(req.user?.id),
                performed_by_name: req.user?.fullName || req.user?.email || null,
                details: {
                    order_no: order.order_no,
                    action,
                    reason: reason || '',
                    previous_status: order.status,
                    new_status: newStatus,
                    action_at: actionTimestamp,
                    auto_po_number: autoPO ? autoPO.po_number : null
                }
            }]);
        } catch (logErr) {
            console.error('Logging activity failed:', logErr.message);
        }

        await notifyOrderEvent(req, id, 'order_hq_decision', { action, reason: reason ? String(reason).trim() : '' });
        res.json({
            success: true,
            message: `Corporate has set order action to ${action}${autoPO ? ` (Auto-PO ${autoPO.po_number} generated for material shortages)` : ''}.`,
            order: updatedOrder,
            auto_po: autoPO
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

// 10. Create Proforma Invoice from a Sales Order (and commit stock)
exports.createProformaFromOrder = async (req, res) => {
    try {
        const safeOrderId = toSafeInt(req.params.id);
        if (!safeOrderId) return res.status(400).json({ error: 'Invalid Order ID.' });

        const invoiceController = require('./invoiceController');
        const result = await invoiceController.createProformaFromOrderInternal(safeOrderId, req.user);
        res.status(result.created ? 201 : 200).json(result);
    } catch (err) {
        console.error('[OrderController] createProformaFromOrder error:', err.message);
        res.status(500).json({ error: err.message });
    }
};

// 5.1 Check Raw Materials (Fabrics & Trims) Feasibility for a Sales Order
exports.getMaterialFeasibility = async (req, res) => {
    try {
        const { id } = req.params;
        const inventoryService = require('../services/inventoryService');
        const feasibility = await inventoryService.checkOrderMaterialFeasibility(id);
        res.json(feasibility);
    } catch (err) {
        console.error('[orderController:getMaterialFeasibility] Error:', err.message);
        res.status(500).json({ error: err.message });
    }
};

// 10. Create Proforma Invoice from a Sales Order (and commit stock)
exports.createProformaFromOrder = async (req, res) => {
    try {
        const safeOrderId = toSafeInt(req.params.id);
        if (!safeOrderId) return res.status(400).json({ error: 'Invalid Order ID.' });

        const invoiceController = require('./invoiceController');
        const result = await invoiceController.createProformaFromOrderInternal(safeOrderId, req.user);
        res.status(result.created ? 201 : 200).json(result);
    } catch (err) {
        console.error('[OrderController] createProformaFromOrder error:', err.message);
        res.status(500).json({ error: err.message });
    }
};

// 6. Update general order status (Production, Shipping, Fulfillment lifecycle)
exports.updateOrderStatus = async (req, res) => {
    try {
        const { id } = req.params;
        const { status, order_notes } = req.body;

        if (!VALID_ORDER_STATUSES.includes(status)) {
            return res.status(400).json({ 
                error: `Invalid status. Must be one of: ${VALID_ORDER_STATUSES.join(', ')}` 
            });
        }

        // Fetch existing order to verify existence
        const { data: order, error: fetchError } = await supabase
            .from('orders')
            .select('id, order_no, status')
            .eq('id', id)
            .single();

        if (fetchError || !order) {
            return res.status(404).json({ error: 'Order not found.' });
        }

        const updateData = {
            status,
            updated_at: new Date().toISOString()
        };
        if (order_notes !== undefined) {
            updateData.order_notes = order_notes;
        }

        const { data: updatedOrder, error: updateError } = await supabase
            .from('orders')
            .update(updateData)
            .eq('id', id)
            .select()
            .single();

        if (updateError) throw updateError;

        // If the order transitioned into a final Sales Order status, record its expenses idempotently
        if (isFinalSalesOrderStatus(status)) {
            await recordFinalSalesOrderExpenses({
                supabase,
                order: updatedOrder,
                performedBy: req.user?.id || null
            });
        }

        // Automatically generate Proforma Invoice & commit stock when Production starts
        if (status === 'In Production') {
            try {
                const invoiceController = require('./invoiceController');
                await invoiceController.createProformaFromOrderInternal(updatedOrder.id, req.user);
            } catch (pfErr) {
                console.warn('[ProformaHook] Auto-proforma on production start warning:', pfErr.message);
            }
        }

        // Fulfill or release stock based on status transitions
        try {
            const inventoryService = require('../services/inventoryService');
            if (['Shipped', 'Delivered'].includes(status) && ['Placed', 'Corporate Accepted'].includes(order.status)) {
                // Fulfill: physically deduct stock and release reservations
                await inventoryService.fulfillStockForOrder(id);
            } else if ((status === 'Cancelled' || status === 'Corporate Rejected') && ['Placed', 'Corporate Accepted'].includes(order.status)) {
                // Cancelled / Rejected: release reservations
                await inventoryService.releaseStockForOrder(id);
            } else if (['Placed', 'Corporate Accepted'].includes(status) && !['Placed', 'Corporate Accepted'].includes(order.status)) {
                // Transitioning into confirmed status: allocate stock
                await inventoryService.allocateStockForOrder(id);
            }
        } catch (stockErr) {
            console.error('[InventoryHook] Stock transition failed:', stockErr.message);
        }

        // Log status change
        try {
            await supabase.from('record_activity_logs').insert([{
                entity_type: 'Order',
                entity_id: id,
                action: 'UPDATE_ORDER_STATUS',
                performed_by: toSafeInt(req.user?.id),
                performed_by_name: req.user?.fullName || req.user?.email || null,
                details: {
                    order_no: order.order_no,
                    old_status: order.status,
                    new_status: status
                }
            }]);
        } catch (logErr) {
            console.error('Logging failed:', logErr.message);
        }

        res.json(updatedOrder);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

// 10. Create Proforma Invoice from a Sales Order (and commit stock)
exports.createProformaFromOrder = async (req, res) => {
    try {
        const safeOrderId = toSafeInt(req.params.id);
        if (!safeOrderId) return res.status(400).json({ error: 'Invalid Order ID.' });

        const invoiceController = require('./invoiceController');
        const result = await invoiceController.createProformaFromOrderInternal(safeOrderId, req.user);
        res.status(result.created ? 201 : 200).json(result);
    } catch (err) {
        console.error('[OrderController] createProformaFromOrder error:', err.message);
        res.status(500).json({ error: err.message });
    }
};

// 7. PRD M5.7 & Section 5 Item 2: Notify Customer of Sales Order Confirmation / Submission
exports.notifyCustomer = async (req, res) => {
    try {
        const { id } = req.params;
        const { channel, custom_message, email } = req.body;
        const crypto = require('crypto');
        const { sendMail, apiBaseUrl } = require('../utils/mailer');

        const { data: order, error: fetchErr } = await supabase
            .from('orders')
            .select('*, quotations(id, quotation_no, title, status, final_quote_value, metrics_summary, organization_id, organizations(id, name, address, customer_code, contact_email, contact_number))')
            .eq('id', id)
            .single();

        if (fetchErr || !order) {
            return res.status(404).json({ error: 'Order not found' });
        }

        const quote = order.quotations || null;
        const org = quote?.organizations || {};
        const customerName = org.name || 'Customer';
        const mode = channel === 'link' ? 'link' : 'email';
        const message = (custom_message || 'Your Sales Order has been confirmed and sent to Corporate HQ for processing.').trim();

        // Customer-facing link: the tokenised proposal PDF (the staff app needs a login, so never link to it)
        let shareUrl = null;
        if (quote && ['BM Approved', 'Pending Customer Approval', 'Approved'].includes(quote.status)) {
            const ms = quote.metrics_summary || {};
            let token = ms.share_token;
            if (!token) {
                token = crypto.randomBytes(18).toString('base64url');
                await supabase.from('quotations').update({ metrics_summary: { ...ms, share_token: token } }).eq('id', quote.id);
            }
            shareUrl = `${apiBaseUrl(req)}/api/quotations/${quote.id}/share?t=${token}`;
        }

        let sent = null;
        let recipient = null;
        if (mode === 'email') {
            recipient = String(email || org.contact_email || '').trim();
            const value = Number(order.total_amount || quote?.final_quote_value || 0)
                .toLocaleString('en-IN', { minimumFractionDigits: 2 });
            const text = [
                `Dear ${customerName},`,
                '',
                message,
                '',
                `Sales Order No: ${order.order_no}`,
                quote?.quotation_no ? `Quotation No: ${quote.quotation_no}` : null,
                `Order Value: Rs. ${value}`,
                shareUrl ? `\nView your proposal:\n${shareUrl}` : null,
                '',
                'Regards,',
                req.user?.fullName || 'Sales Team',
                process.env.MAIL_FROM_NAME || 'Inland Uniform',
            ].filter((l) => l !== null).join('\n');

            sent = await sendMail({
                to: recipient,
                subject: `Sales Order ${order.order_no} confirmed`,
                text,
                replyTo: req.user?.email,
            });
            if (!sent.ok) {
                const code = sent.code === 'MAIL_NOT_CONFIGURED' ? 503 : 400;
                const hint = sent.code === 'NO_RECIPIENT' ? ' Add a contact email to this customer first.' : '';
                return res.status(code).json({ error: sent.error + hint, code: sent.code });
            }
        }

        // Audit Log entry (PRD M1.7): only real outcomes are recorded
        try {
            await supabase.from('record_activity_logs').insert([{
                entity_type: 'Order',
                entity_id: id,
                action: mode === 'email' ? 'SO_CUSTOMER_EMAILED' : 'SO_SHARE_LINK_CREATED',
                performed_by: req.user?.id && /^\d+$/.test(String(req.user.id)) ? parseInt(req.user.id, 10) : null,
                details: {
                    order_no: order.order_no,
                    customer_name: customerName,
                    channel: mode,
                    to: sent?.to || null,
                    message_id: sent?.messageId || null,
                    share_url: shareUrl,
                    sent_by_name: req.user?.fullName || req.user?.email || null,
                    at: new Date().toISOString(),
                    custom_message: message
                }
            }]);
        } catch (logErr) {
            console.error('[OrderNotification] Activity log failed:', logErr.message);
        }

        res.json({
            success: true,
            message: mode === 'email'
                ? `Email sent to ${sent.to.join(', ')}`
                : (shareUrl ? 'Link ready: copy it and share it with the customer' : 'No customer link available for this order yet (quote not BM approved)'),
            share_url: shareUrl,
            customer: { name: customerName, email: org.contact_email || null, phone: org.contact_number || null },
            notified_at: mode === 'email' ? new Date().toISOString() : null
        });

    } catch (err) {
        console.error('[OrderController] notifyCustomer error:', err.message);
        res.status(500).json({ error: err.message });
    }
};

// 10. Create Proforma Invoice from a Sales Order (and commit stock)
exports.createProformaFromOrder = async (req, res) => {
    try {
        const safeOrderId = toSafeInt(req.params.id);
        if (!safeOrderId) return res.status(400).json({ error: 'Invalid Order ID.' });

        const invoiceController = require('./invoiceController');
        const result = await invoiceController.createProformaFromOrderInternal(safeOrderId, req.user);
        res.status(result.created ? 201 : 200).json(result);
    } catch (err) {
        console.error('[OrderController] createProformaFromOrder error:', err.message);
        res.status(500).json({ error: err.message });
    }
};

// 8. Get Carton & Per-Person Packet Packing Manifest for an Order
exports.getPackingManifest = async (req, res) => {
    try {
        const safeOrderId = toSafeInt(req.params.id);
        if (!safeOrderId) return res.status(400).json({ error: 'Invalid Order ID.' });

        const { data: order, error } = await supabase
            .from('orders')
            .select('id, order_no, status, quotation_id, packing_status, packing_manifest, quotations(id, quotation_no, title, organization_id, organizations(id, name), quotation_items(*))')
            .eq('id', safeOrderId)
            .single();

        let resolvedOrder = order;
        if (error) {
            // Fallback if packing_manifest / packing_status columns are not migrated yet
            const fb = await supabase
                .from('orders')
                .select('id, order_no, status, quotation_id, quotations(id, quotation_no, title, organization_id, organizations(id, name), quotation_items(*))')
                .eq('id', safeOrderId)
                .single();
            if (fb.error || !fb.data) {
                return res.status(404).json({ error: 'Order not found.' });
            }
            resolvedOrder = fb.data;
        }

        const qItems = Array.isArray(resolvedOrder.quotations?.quotation_items)
            ? resolvedOrder.quotations.quotation_items
            : [];
        const orgId = resolvedOrder.quotations?.organization_id;

        let members = [];
        if (orgId) {
            const { data: memRows } = await supabase
                .from('registry_members')
                .select('id, full_name, department, designation')
                .eq('organization_id', orgId)
                .order('id', { ascending: true });
            members = memRows || [];
        }

        // Check activity log fallback if column didn't exist
        let manifest = resolvedOrder.packing_manifest || null;
        if (!manifest) {
            const { data: latestPackLog } = await supabase
                .from('record_activity_logs')
                .select('details')
                .eq('entity_type', 'Order')
                .eq('entity_id', safeOrderId)
                .eq('action', 'UPDATE_PACKING_MANIFEST')
                .order('created_at', { ascending: false })
                .limit(1)
                .maybeSingle();
            if (latestPackLog?.details?.packing_manifest) {
                manifest = latestPackLog.details.packing_manifest;
            }
        }

        res.json({
            order_id: resolvedOrder.id,
            order_no: resolvedOrder.order_no,
            status: resolvedOrder.status,
            packing_status: resolvedOrder.packing_status || (manifest ? 'Packed' : 'Pending'),
            packing_manifest: manifest,
            quotation_no: resolvedOrder.quotations?.quotation_no || null,
            organization_name: resolvedOrder.quotations?.organizations?.name || null,
            items: qItems,
            members
        });
    } catch (err) {
        console.error('[OrderController] getPackingManifest error:', err.message);
        res.status(500).json({ error: err.message });
    }
};

// 10. Create Proforma Invoice from a Sales Order (and commit stock)
exports.createProformaFromOrder = async (req, res) => {
    try {
        const safeOrderId = toSafeInt(req.params.id);
        if (!safeOrderId) return res.status(400).json({ error: 'Invalid Order ID.' });

        const invoiceController = require('./invoiceController');
        const result = await invoiceController.createProformaFromOrderInternal(safeOrderId, req.user);
        res.status(result.created ? 201 : 200).json(result);
    } catch (err) {
        console.error('[OrderController] createProformaFromOrder error:', err.message);
        res.status(500).json({ error: err.message });
    }
};

// 9. Save Carton & Per-Person Packet Packing Manifest for an Order
exports.savePackingManifest = async (req, res) => {
    try {
        const safeOrderId = toSafeInt(req.params.id);
        if (!safeOrderId) return res.status(400).json({ error: 'Invalid Order ID.' });

        const { packing_manifest, packing_status = 'Packed', mark_ready_for_dispatch = false } = req.body || {};
        if (!packing_manifest || typeof packing_manifest !== 'object') {
            return res.status(400).json({ error: 'Valid packing_manifest payload is required.' });
        }

        const { data: order, error: fetchErr } = await supabase
            .from('orders')
            .select('id, order_no, status')
            .eq('id', safeOrderId)
            .single();

        if (fetchErr || !order) {
            return res.status(404).json({ error: 'Order not found.' });
        }

        const now = new Date().toISOString();
        const updatePayload = {
            packing_manifest,
            packing_status,
            updated_at: now
        };

        if (
            mark_ready_for_dispatch &&
            packing_status === 'Packed' &&
            ['Corporate Accepted', 'Placed', 'In Production'].includes(order.status)
        ) {
            updatePayload.status = 'Ready for Dispatch';
        }

        const { data: updated, error: updErr } = await supabase
            .from('orders')
            .update(updatePayload)
            .eq('id', safeOrderId)
            .select()
            .single();

        if (updErr) {
            const msg = String(updErr.message || '').toLowerCase();
            if (msg.includes('packing_manifest') || msg.includes('packing_status')) {
                // Fallback status update only if packing columns aren't migrated yet
                if (updatePayload.status) {
                    await supabase
                        .from('orders')
                        .update({ status: updatePayload.status, updated_at: now })
                        .eq('id', safeOrderId);
                }
            } else {
                throw updErr;
            }
        }

        try {
            await supabase.from('record_activity_logs').insert([{
                entity_type: 'Order',
                entity_id: safeOrderId,
                action: 'UPDATE_PACKING_MANIFEST',
                performed_by: toSafeInt(req.user?.id),
                performed_by_name: req.user?.fullName || req.user?.email || null,
                details: {
                    order_no: order.order_no,
                    packing_status,
                    total_cartons: packing_manifest.total_cartons || 0,
                    total_packets: packing_manifest.total_packets || 0,
                    packing_manifest
                }
            }]);
        } catch (logErr) {
            console.warn('[OrderController] Packing log warning:', logErr.message);
        }

        res.json({
            success: true,
            order_id: safeOrderId,
            packing_status,
            packing_manifest,
            order: updated || { ...order, ...updatePayload }
        });
    } catch (err) {
        console.error('[OrderController] savePackingManifest error:', err.message);
        res.status(500).json({ error: err.message });
    }
};

// 10. Create Proforma Invoice from a Sales Order (and commit stock)
exports.createProformaFromOrder = async (req, res) => {
    try {
        const safeOrderId = toSafeInt(req.params.id);
        if (!safeOrderId) return res.status(400).json({ error: 'Invalid Order ID.' });

        const invoiceController = require('./invoiceController');
        const result = await invoiceController.createProformaFromOrderInternal(safeOrderId, req.user);
        res.status(result.created ? 201 : 200).json(result);
    } catch (err) {
        console.error('[OrderController] createProformaFromOrder error:', err.message);
        res.status(500).json({ error: err.message });
    }
};

