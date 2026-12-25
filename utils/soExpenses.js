const { formatDocumentNumber, parseDocumentNumber, resolveBranchNo } = require('./documentNumberGenerator');

const FINAL_SO_STATUSES = [
  'Corporate Accepted',
  'Placed',
  'In Production',
  'Shipped',
  'Delivered'
];

function isFinalSalesOrderStatus(status) {
  return FINAL_SO_STATUSES.includes(String(status || '').trim());
}

/**
 * Builds the EXP voucher base from the SO number so the vouchers share its
 * branch, period and serial:
 *   SO01-261203       -> EXP01-261203      (vouchers /01../03)
 *   SO-IU01-26/1203   -> EXP-IU01-26/1203  (legacy orders keep the legacy style)
 */
async function buildExpenseBase(supabase, order, quotation, refDate) {
  const parsed = parseDocumentNumber(order.order_no);
  const seq2 = parsed ? String(parsed.seq).padStart(2, '0') : '';
  if (parsed && parsed.format === 'new') {
    return `EXP${parsed.branchNo}-${parsed.yy}${parsed.mm}${seq2}`;
  }
  if (parsed && parsed.format === 'legacy') {
    return `EXP-IU${parsed.branchNo}-${parsed.yy}/${parsed.mm}${seq2}`;
  }
  const branch = order.branch_id || quotation?.branch_id || null;
  const branchNo = await resolveBranchNo(supabase, branch);
  return formatDocumentNumber({ prefix: 'EXP', branchNo, date: refDate, seq: order.id || 1 });
}

/**
 * Idempotently records allocated expenses against a final Sales Order
 * when the order reaches an approved/active SO status. Never runs for quotations
 * or unapproved / draft / rejected / cancelled orders.
 */
async function recordFinalSalesOrderExpenses({ supabase, order, quotation = null, performedBy = null }) {
  try {
    if (!supabase || !order || !order.id || !order.order_no) return { created: false, reason: 'missing_order' };
    if (!isFinalSalesOrderStatus(order.status)) {
      return { created: false, reason: 'non_final_status' };
    }

    let q = quotation;
    if (!q || !q.organization_id || q.final_quote_value === undefined) {
      const qId = q?.id || order.quotation_id;
      if (qId) {
        const { data: fetchedQuote } = await supabase
          .from('quotations')
          .select('*')
          .eq('id', qId)
          .maybeSingle();
        if (fetchedQuote) q = fetchedQuote;
      }
    }

    const orgId = q?.organization_id;
    if (!orgId) return { created: false, reason: 'missing_org' };

    // Prevent duplicate expense creation if this final SO was already recorded
    const { data: existingLogs } = await supabase
      .from('record_activity_logs')
      .select('id, details')
      .eq('entity_type', 'OrganizationExpense')
      .eq('entity_id', parseInt(orgId, 10));

    const alreadyRecorded = (existingLogs || []).some((row) => {
      const d = row.details || {};
      if (d.auto_generated !== true) return false;
      return String(d.order_id || '') === String(order.id) || String(d.so_no || '') === String(order.order_no);
    });
    if (alreadyRecorded) {
      return { created: false, reason: 'already_recorded' };
    }

    const ordVal = parseFloat(q?.final_quote_value || order.total_amount || 0) || 0;
    const totalExp = parseFloat(
      (q?.estimated_expenses !== undefined && q?.estimated_expenses !== null
        ? q.estimated_expenses
        : q?.metrics_summary?.estimated_expenses) || 0
    ) || 0;

    if (ordVal <= 0 && totalExp <= 0) {
      return { created: false, reason: 'zero_value' };
    }

    let orgName = null;
    let salesPerson = q?.metrics_summary?.created_by_name || null;
    try {
      const { data: orgRow } = await supabase
        .from('organizations')
        .select('name, branch_id, relationship_manager:employees!organizations_relationship_manager_id_fkey(full_name)')
        .eq('id', orgId)
        .maybeSingle();
      if (orgRow) {
        orgName = orgRow.name || null;
        if (!salesPerson) {
          salesPerson = orgRow.relationship_manager?.full_name || null;
        }
      }
    } catch (_) {}

    const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
    const fabricExp = round2(totalExp > 0 ? totalExp * 0.65 : ordVal * 0.45);
    const trimExp = round2(totalExp > 0 ? totalExp * 0.20 : ordVal * 0.12);
    const opsExp = round2(totalExp > 0 ? totalExp * 0.15 : ordVal * 0.08);

    const refDate = order.created_at || new Date().toISOString();
    const baseExpNo = await buildExpenseBase(supabase, order, q, refDate);

    const quoteTitle = q?.title || 'Client Uniforms';
    const baseDetails = {
      date: refDate,
      so_no: order.order_no,
      order_id: order.id,
      quotation_id: q?.id || order.quotation_id || null,
      customer_name: orgName,
      sales_person: salesPerson || 'Unassigned',
      payment_mode: 'Allocated',
      status: 'Allocated',
      auto_generated: true
    };

    const entries = [
      {
        voucher_no: `${baseExpNo}/01`,
        category: 'Fabric & Raw Materials',
        description: `Textile & milling procurement for ${order.order_no} (${quoteTitle})`,
        amount: fabricExp
      },
      {
        voucher_no: `${baseExpNo}/02`,
        category: 'Trims, Buttons & Labels',
        description: `Custom branded trims, embroidery & accessories for ${order.order_no}`,
        amount: trimExp
      },
      {
        voucher_no: `${baseExpNo}/03`,
        category: 'Sampling & Pattern Development',
        description: `CAD sizing, grade digitisation & pre-production sample for ${order.order_no}`,
        amount: opsExp
      }
    ].filter((e) => e.amount > 0);

    if (entries.length === 0) {
      return { created: false, reason: 'zero_entries' };
    }

    const rowsToInsert = entries.map((entry) => ({
      entity_type: 'OrganizationExpense',
      entity_id: parseInt(orgId, 10),
      action: 'EXPENSE_RECORDED',
      performed_by: performedBy ? String(performedBy) : '1',
      details: {
        ...baseDetails,
        ...entry
      },
      attachments: []
    }));

    const { error: insertErr } = await supabase
      .from('record_activity_logs')
      .insert(rowsToInsert);

    if (insertErr) {
      console.warn('[soExpenses] Failed to insert SO expense entries:', insertErr.message);
      return { created: false, reason: insertErr.message };
    }

    return { created: true, count: rowsToInsert.length };
  } catch (err) {
    console.warn('[soExpenses] Exception recording final SO expenses:', err.message);
    return { created: false, reason: err.message };
  }
}

module.exports = {
  FINAL_SO_STATUSES,
  isFinalSalesOrderStatus,
  recordFinalSalesOrderExpenses
};
