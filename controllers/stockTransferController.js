const supabase = require('../config/supabase');
const { generateNextDocumentNumber } = require('../utils/documentNumberGenerator');
const { isHqOrAdminUser, computeBranchPrice, assertWarehouseBranch, getBranchMarkupPercent } = require('../utils/branchAccess');
const { postJournalEntry } = require('../services/accountingService');

exports.listTransfers = async (req, res) => {
  try {
    const isHq = await isHqOrAdminUser(req.user);
    const userBranchId = req.user?.branchId ? Number(req.user.branchId) : null;

    let q = supabase
      .from('stock_transfers')
      .select(`
        *,
        from_branch:branches!stock_transfers_from_branch_id_fkey(id, name, code, is_hq, address, contact_number, email),
        to_branch:branches!stock_transfers_to_branch_id_fkey(id, name, code, is_hq, address, contact_number, email),
        stock_transfer_items(*)
      `)
      .order('created_at', { ascending: false });

    if (!isHq && userBranchId) {
      q = q.or(`from_branch_id.eq.${userBranchId},to_branch_id.eq.${userBranchId}`);
    }

    const { data, error } = await q;
    if (error) {
      if (String(error.message || '').toLowerCase().includes('stock_transfers')) {
        return res.json([]);
      }
      throw error;
    }
    res.json(data || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.createAndDispatchTransfer = async (req, res) => {
  try {
    const isHq = await isHqOrAdminUser(req.user);
    const userBranchId = req.user?.branchId ? Number(req.user.branchId) : null;

    const { from_branch_id, to_branch_id, items, notes } = req.body || {};
    const srcBranchId = isHq && from_branch_id ? Number(from_branch_id) : (userBranchId || Number(from_branch_id));
    const dstBranchId = Number(to_branch_id);

    if (!srcBranchId || !dstBranchId || srcBranchId === dstBranchId) {
      return res.status(400).json({ error: 'Valid distinct source and destination branches are required.' });
    }
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'At least one transfer item is required.' });
    }

    const [{ data: srcBranch }, { data: dstBranch }] = await Promise.all([
      supabase.from('branches').select('*').eq('id', srcBranchId).maybeSingle(),
      supabase.from('branches').select('*').eq('id', dstBranchId).maybeSingle(),
    ]);

    const srcCheck = await assertWarehouseBranch(srcBranchId);
    if (!srcCheck.ok) return res.status(400).json({ error: srcCheck.error });
    const dstCheck = await assertWarehouseBranch(dstBranchId);
    if (!dstCheck.ok) return res.status(400).json({ error: dstCheck.error });

    const todayStr = new Date().toISOString().slice(0, 10);
    const transferNo = await generateNextDocumentNumber(supabase, {
      prefix: 'STI',
      table: 'stock_transfers',
      column: 'transfer_no',
      branch: srcBranchId,
      date: todayStr,
    });

    const defaultMarkupPct = await getBranchMarkupPercent();
    let subtotal = 0;
    let totalTax = 0;
    const preparedItems = [];

    for (const it of items) {
      const qty = Number(it.quantity || 0);
      if (qty <= 0) continue;
      const baseRate = Number(it.hq_base_rate ?? it.base_rate ?? it.unit_rate ?? 0);
      const itemMarkupPct = it.markup_percent !== undefined && it.markup_percent !== null && it.markup_percent !== ''
        ? Number(it.markup_percent)
        : (req.body?.markup_percent !== undefined && req.body?.markup_percent !== null && req.body?.markup_percent !== ''
            ? Number(req.body.markup_percent)
            : defaultMarkupPct);
      const unitRate = it.unit_rate !== undefined && Number(it.unit_rate) > 0
        ? Number(it.unit_rate)
        : computeBranchPrice(baseRate, itemMarkupPct);
      const taxRate = Number(it.tax_rate ?? 5);
      const lineSub = qty * unitRate;
      const lineTax = lineSub * (taxRate / 100);
      subtotal += lineSub;
      totalTax += lineTax;

      // Deduct Open Stock from source branch if inventory_balance_id provided
      if (it.inventory_balance_id) {
        const { data: bal } = await supabase
          .from('inventory_balances')
          .select('*')
          .eq('id', Number(it.inventory_balance_id))
          .eq('branch_id', srcBranchId)
          .maybeSingle();
        if (bal) {
          if (Number(bal.open_qty || 0) < qty) {
            return res.status(400).json({ error: `Insufficient open stock for ${bal.item_name} (Available: ${bal.open_qty})` });
          }
          await supabase
            .from('inventory_balances')
            .update({ open_qty: Number(bal.open_qty) - qty, updated_at: new Date().toISOString() })
            .eq('id', bal.id);
        }
      }

      const parseFkId = (v) => {
        if (v === null || v === undefined || v === '') return null;
        return /^\d+$/.test(String(v)) ? Number(v) : String(v);
      };

      preparedItems.push({
        item_type: it.item_type || 'product',
        product_id: parseFkId(it.product_id),
        fabric_id: parseFkId(it.fabric_id),
        trim_id: parseFkId(it.trim_id),
        item_name: it.item_name || 'Transfer Item',
        size: it.size || '',
        quantity: qty,
        hq_base_rate: baseRate,
        unit_rate: unitRate,
        tax_rate: taxRate,
        total_amount: Number((lineSub + lineTax).toFixed(2)),
      });
    }

    if (preparedItems.length === 0) {
      return res.status(400).json({ error: 'No valid items with positive quantity.' });
    }

    const totalAmount = Number((subtotal + totalTax).toFixed(2));

    // Create Stock Transfer Invoice
    const invNo = await generateNextDocumentNumber(supabase, {
      prefix: 'INV',
      table: 'invoices',
      column: 'invoice_number',
      branch: srcBranchId,
      date: todayStr,
    });

    let invoiceId = null;
    try {
      const invPayload = {
        invoice_number: invNo,
        branch_id: srcBranchId,
        customer_name: dstBranch?.name ? `${dstBranch.name} (Stock Transfer)` : `Branch #${dstBranchId}`,
        sale_type: 'stock_transfer',
        status: 'Unpaid',
        subtotal: Number(subtotal.toFixed(2)),
        tax_amount: Number(totalTax.toFixed(2)),
        total_amount: totalAmount,
        is_tax_inclusive: false,
        is_stock_transfer: true,
        from_branch_id: srcBranchId,
        to_branch_id: dstBranchId,
        invoice_date: todayStr,
        due_date: todayStr,
        notes: `Stock Transfer ${transferNo} from ${srcBranch?.name || srcBranchId} to ${dstBranch?.name || dstBranchId}`,
      };
      const { data: invRow } = await supabase.from('invoices').insert([invPayload]).select().single();
      if (invRow) {
        invoiceId = invRow.id;
        await supabase.from('invoice_items').insert(
          preparedItems.map((pi) => ({
            invoice_id: invRow.id,
            description: `${pi.item_name}${pi.size ? ` (${pi.size})` : ''}`,
            quantity: Math.round(pi.quantity),
            unit_price: pi.unit_rate,
            total_price: pi.quantity * pi.unit_rate,
          }))
        );
      }
    } catch (invErr) {
      console.warn('[StockTransfer] Invoice insert warning:', invErr.message);
    }

    const { data: transfer, error: tErr } = await supabase
      .from('stock_transfers')
      .insert([{
        transfer_no: transferNo,
        invoice_id: invoiceId,
        from_branch_id: srcBranchId,
        to_branch_id: dstBranchId,
        status: 'Dispatched',
        subtotal: Number(subtotal.toFixed(2)),
        tax_amount: Number(totalTax.toFixed(2)),
        total_amount: totalAmount,
        notes: notes || null,
        dispatched_at: new Date().toISOString(),
        created_by: req.user?.fullName || req.user?.id || 'System',
      }])
      .select()
      .single();
    if (tErr) throw tErr;

    await supabase.from('stock_transfer_items').insert(
      preparedItems.map((pi) => ({ ...pi, transfer_id: transfer.id }))
    );

    // Post Source Branch accounting entry (Sales / Inter-Branch Receivable)
    try {
      await postJournalEntry({
        branch_id: srcBranchId,
        date: todayStr,
        title: `Stock Transfer Out ${transferNo} -> ${dstBranch?.name || dstBranchId}`,
        reference_no: invNo,
        source_type: 'StockTransferOut',
        source_id: transfer.id,
        lines: [
          { account_code: '1401', debit: totalAmount, credit: 0, description: `Inter-Branch Receivable (${dstBranch?.name || dstBranchId})` },
          { account_code: '4001', debit: 0, credit: Number(subtotal.toFixed(2)), description: `Stock Transfer ${transferNo}` },
          ...(totalTax > 0 ? [{ account_code: '2102', debit: 0, credit: Number(totalTax.toFixed(2)), description: 'Output GST on Stock Transfer' }] : []),
        ],
        created_by: req.user?.id,
      });
    } catch (jErr) {
      console.warn('[StockTransfer] Source journal skipped:', jErr.message);
    }

    res.status(201).json({ ...transfer, invoice_no: invNo, items: preparedItems });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.receiveTransfer = async (req, res) => {
  try {
    const isHq = await isHqOrAdminUser(req.user);
    const { id } = req.params;
    const { data: transfer, error: fErr } = await supabase
      .from('stock_transfers')
      .select('*, stock_transfer_items(*), from_branch:branches!stock_transfers_from_branch_id_fkey(id, name)')
      .eq('id', Number(id))
      .single();
    if (fErr || !transfer) return res.status(404).json({ error: 'Stock transfer not found.' });
    if (transfer.status !== 'Dispatched') {
      return res.status(400).json({ error: 'Only dispatched transfers can be received.' });
    }
    if (!isHq && req.user?.branchId && Number(transfer.to_branch_id) !== Number(req.user.branchId)) {
      return res.status(403).json({ error: 'Only the destination branch can receive this transfer.' });
    }

    // Credit Open Stock to destination branch
    for (const it of transfer.stock_transfer_items || []) {
      let q = supabase
        .from('inventory_balances')
        .select('*')
        .eq('branch_id', transfer.to_branch_id)
        .eq('item_type', it.item_type || 'product')
        .eq('size', it.size || '');
      if (it.product_id) q = q.eq('product_id', it.product_id);
      else if (it.fabric_id) q = q.eq('fabric_id', it.fabric_id);
      else if (it.trim_id) q = q.eq('trim_id', it.trim_id);
      else q = q.eq('item_name', it.item_name);

      const { data: existing } = await q.maybeSingle();
      if (existing) {
        await supabase
          .from('inventory_balances')
          .update({
            open_qty: Number(existing.open_qty || 0) + Number(it.quantity || 0),
            unit_price: Number(it.unit_rate || existing.unit_price || 0),
            updated_at: new Date().toISOString(),
          })
          .eq('id', existing.id);
      } else {
        await supabase.from('inventory_balances').insert([{
          branch_id: transfer.to_branch_id,
          item_type: it.item_type || 'product',
          product_id: it.product_id || null,
          fabric_id: it.fabric_id || null,
          trim_id: it.trim_id || null,
          item_name: it.item_name,
          size: it.size || '',
          open_qty: Number(it.quantity || 0),
          reserved_qty: 0,
          committed_qty: 0,
          unit_price: Number(it.unit_rate || 0),
        }]);
      }
    }

    const { data: updated, error } = await supabase
      .from('stock_transfers')
      .update({
        status: 'Received',
        received_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq('id', transfer.id)
      .select()
      .single();
    if (error) throw error;

    // Post Destination Franchise Branch accounting entry (Purchase / Inter-Branch Payable)
    try {
      await postJournalEntry({
        branch_id: transfer.to_branch_id,
        date: new Date().toISOString().slice(0, 10),
        title: `Stock Transfer In ${transfer.transfer_no} <- ${transfer.from_branch?.name || transfer.from_branch_id}`,
        reference_no: transfer.transfer_no,
        source_type: 'StockTransferIn',
        source_id: transfer.id,
        lines: [
          { account_code: '5000', debit: Number(transfer.subtotal || 0), credit: 0, description: `Stock Transfer Received ${transfer.transfer_no}` },
          ...(Number(transfer.tax_amount || 0) > 0 ? [{ account_code: '2101', debit: Number(transfer.tax_amount || 0), credit: 0, description: 'Input GST on Stock Transfer' }] : []),
          { account_code: '2201', debit: 0, credit: Number(transfer.total_amount || 0), description: `Inter-Branch Payable (${transfer.from_branch?.name || transfer.from_branch_id})` },
        ],
        created_by: req.user?.id,
      });
    } catch (jErr) {
      console.warn('[StockTransfer] Destination journal skipped:', jErr.message);
    }

    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};
