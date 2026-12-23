const supabase = require('../config/supabase');

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

async function resolveAccountHead(identifier) {
  if (!identifier) return null;
  const raw = String(identifier).trim();
  let query = supabase.from('account_heads').select('*');
  if (/^\d+$/.test(raw)) {
    // Check code first, then id
    const { data: byCode } = await supabase.from('account_heads').select('*').eq('code', raw).maybeSingle();
    if (byCode) return byCode;
    const { data: byId } = await supabase.from('account_heads').select('*').eq('id', Number(raw)).maybeSingle();
    if (byId) return byId;
  }
  const { data: byName } = await query.ilike('name', raw).limit(1).maybeSingle();
  return byName || null;
}

async function generateJournalNo() {
  const d = new Date();
  const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  const prefix = `JE-${ymd}-`;
  const { data } = await supabase
    .from('journal_entries')
    .select('journal_no')
    .ilike('journal_no', `${prefix}%`)
    .order('id', { ascending: false })
    .limit(1);

  let seq = 1;
  if (data && data.length > 0) {
    const last = String(data[0].journal_no || '');
    const n = parseInt(last.replace(prefix, ''), 10);
    if (!Number.isNaN(n)) seq = n + 1;
  }
  return `${prefix}${String(seq).padStart(4, '0')}`;
}

async function postJournalEntry({
  organization_id = null,
  branch_id = null,
  date,
  title,
  reference_no = null,
  source_type = 'Manual',
  source_id = null,
  notes = null,
  lines = [],
  created_by = null,
}) {
  if (!Array.isArray(lines) || lines.length < 2) {
    throw new Error('At least two journal lines (debit and credit) are required.');
  }

  // Idempotency guard for automated postings
  if (source_type && source_id !== null && source_id !== undefined) {
    const { data: existing } = await supabase
      .from('journal_entries')
      .select('id, journal_no')
      .eq('source_type', source_type)
      .eq('source_id', String(source_id))
      .maybeSingle();
    if (existing) return existing;
  }

  const resolvedLines = [];
  let totalDebit = 0;
  let totalCredit = 0;

  for (const ln of lines) {
    const debit = round2(parseFloat(ln.debit || 0));
    const credit = round2(parseFloat(ln.credit || 0));
    if (debit <= 0 && credit <= 0) continue;

    let head = null;
    if (ln.account_head_id) head = await resolveAccountHead(ln.account_head_id);
    if (!head && ln.account_code) head = await resolveAccountHead(ln.account_code);
    if (!head && ln.account) head = await resolveAccountHead(ln.account);

    totalDebit = round2(totalDebit + debit);
    totalCredit = round2(totalCredit + credit);

    resolvedLines.push({
      account_head_id: head?.id || null,
      account: head?.name || String(ln.account || 'Unmapped Account').trim(),
      description: ln.description || null,
      contact: ln.contact || null,
      branch_id: ln.branch_id || branch_id || null,
      debit,
      credit,
    });
  }

  if (resolvedLines.length < 2) {
    throw new Error('At least two non-zero journal lines are required.');
  }
  if (Math.abs(totalDebit - totalCredit) > 0.05) {
    throw new Error(`Journal entry is unbalanced (Debit ${totalDebit} != Credit ${totalCredit}).`);
  }

  const journalNo = await generateJournalNo();
  const createdByNum = created_by && /^\d+$/.test(String(created_by)) ? parseInt(created_by, 10) : null;

  const { data: header, error: hErr } = await supabase
    .from('journal_entries')
    .insert([
      {
        organization_id: organization_id ? Number(organization_id) : null,
        branch_id: branch_id ? Number(branch_id) : null,
        journal_no: journalNo,
        reference_no,
        title,
        date: date || new Date().toISOString().slice(0, 10),
        notes,
        total_debit: totalDebit,
        total_credit: totalCredit,
        status: 'Posted',
        source_type,
        source_id: source_id !== null && source_id !== undefined ? String(source_id) : null,
        created_by: createdByNum,
      },
    ])
    .select()
    .single();

  if (hErr) throw hErr;

  const { error: lErr } = await supabase
    .from('journal_entry_lines')
    .insert(resolvedLines.map((rl) => ({ ...rl, journal_id: header.id })));

  if (lErr) {
    await supabase.from('journal_entries').delete().eq('id', header.id);
    throw lErr;
  }

  return header;
}

async function postGrnApprovalJournal({ grn, items, userId }) {
  try {
    const subtotal = round2(grn.subtotal_amount);
    const freightAndOther = round2((Number(grn.freight_charges) || 0) + (Number(grn.other_charges) || 0));
    const tax = round2(grn.tax_amount);
    const billTotal = round2(grn.vendor_bill_amount);
    if (billTotal <= 0) return null;

    // Group item subtotal by Purchase sub-account (5001 Fabric, 5002 Trims, 5003 Accessories)
    const purchaseByCode = { '5001': 0, '5002': 0, '5003': 0 };
    for (const it of items || []) {
      const base = round2((Number(it.total_qty) || 0) * (Number(it.unit_price) || 0));
      if (it.item_type === 'trim') purchaseByCode['5002'] = round2(purchaseByCode['5002'] + base);
      else if (it.item_type === 'accessory') purchaseByCode['5003'] = round2(purchaseByCode['5003'] + base);
      else purchaseByCode['5001'] = round2(purchaseByCode['5001'] + base);
    }

    const lines = [];
    for (const [code, amt] of Object.entries(purchaseByCode)) {
      if (amt > 0) {
        lines.push({
          account_code: code,
          debit: amt,
          credit: 0,
          contact: grn.vendor_name,
          description: `${grn.grn_number} (${grn.vendor_invoice_no})`,
        });
      }
    }
    if (lines.length === 0 && subtotal > 0) {
      lines.push({
        account_code: '5000',
        debit: subtotal,
        credit: 0,
        contact: grn.vendor_name,
        description: `${grn.grn_number} (${grn.vendor_invoice_no})`,
      });
    }
    if (freightAndOther > 0) {
      lines.push({
        account_code: '5101',
        debit: freightAndOther,
        credit: 0,
        contact: grn.vendor_name,
        description: `Freight/Other - ${grn.grn_number}`,
      });
    }
    if (tax > 0) {
      lines.push({
        account_code: '2101',
        debit: tax,
        credit: 0,
        contact: grn.vendor_name,
        description: `Input GST - ${grn.vendor_invoice_no}`,
      });
    }

    // Handle any small bill rounding variance between computed total and actual vendor_bill_amount
    const debitSum = round2(lines.reduce((s, l) => s + l.debit, 0));
    const diff = round2(billTotal - debitSum);
    if (diff > 0.01) {
      lines.push({
        account_code: '5101',
        debit: diff,
        credit: 0,
        contact: grn.vendor_name,
        description: `Bill Rounding Adjustment - ${grn.grn_number}`,
      });
    } else if (diff < -0.01) {
      lines.push({
        account_code: '5101',
        debit: 0,
        credit: Math.abs(diff),
        contact: grn.vendor_name,
        description: `Bill Discount / Rounding - ${grn.grn_number}`,
      });
    }

    lines.push({
      account_code: '2201',
      debit: 0,
      credit: billTotal,
      contact: grn.vendor_name,
      description: `Payable to ${grn.vendor_name} (${grn.vendor_invoice_no})`,
    });

    return await postJournalEntry({
      branch_id: grn.branch_id,
      date: grn.vendor_invoice_date || grn.received_date,
      title: `GRN Purchase: ${grn.grn_number}`,
      reference_no: grn.vendor_invoice_no,
      source_type: 'GRN',
      source_id: grn.id,
      notes: `Auto-posted on GRN approval (${grn.vendor_name})`,
      lines,
      created_by: userId,
    });
  } catch (err) {
    console.warn('[Accounting] GRN auto-post skipped:', err.message);
    return null;
  }
}

async function postInvoiceJournal({ invoice, orgName, userId }) {
  try {
    const total = round2(invoice.total_amount);
    const tax = round2(invoice.tax_amount);
    const subtotal = round2(total - tax);
    if (total <= 0) return null;

    const invNo = invoice.invoice_number || invoice.invoice_no || `#${invoice.id}`;

    const lines = [
      {
        account_code: '1401',
        debit: total,
        credit: 0,
        contact: orgName || `Customer #${invoice.organization_id}`,
        description: `Sales Invoice ${invNo}`,
      },
      {
        account_code: '4001',
        debit: 0,
        credit: subtotal > 0 ? subtotal : total,
        contact: orgName || `Customer #${invoice.organization_id}`,
        description: `Sales Revenue - ${invNo}`,
      },
    ];
    if (tax > 0 && subtotal > 0) {
      lines.push({
        account_code: '2102',
        debit: 0,
        credit: tax,
        contact: orgName || `Customer #${invoice.organization_id}`,
        description: `Output GST - ${invNo}`,
      });
    }

    return await postJournalEntry({
      organization_id: invoice.organization_id,
      branch_id: invoice.branch_id || null,
      date: invoice.invoice_date || new Date().toISOString().slice(0, 10),
      title: `Customer Invoice: ${invNo}`,
      reference_no: invNo,
      source_type: 'Invoice',
      source_id: invoice.id,
      notes: 'Auto-posted on Customer Invoice creation',
      lines,
      created_by: userId,
    });
  } catch (err) {
    console.warn('[Accounting] Invoice auto-post skipped:', err.message);
    return null;
  }
}

async function postPaymentJournal({ payment, orgName, userId }) {
  try {
    const amount = round2(payment.amount);
    if (amount <= 0) return null;
    const isCash = String(payment.payment_mode || '').toLowerCase().includes('cash');
    const depositCode = isCash ? '1501' : '1601';

    return await postJournalEntry({
      organization_id: payment.organization_id || null,
      branch_id: payment.branch_id || null,
      date: payment.payment_date || new Date().toISOString().slice(0, 10),
      title: `Customer Receipt: ${payment.receipt_no || payment.reference_no || `#${payment.id}`}`,
      reference_no: payment.receipt_no || payment.reference_no || null,
      source_type: 'Payment',
      source_id: payment.id,
      notes: `Auto-posted on Customer Payment (${payment.payment_mode || 'Bank'})`,
      lines: [
        {
          account_code: depositCode,
          debit: amount,
          credit: 0,
          contact: orgName || 'Customer',
          description: `Receipt via ${payment.payment_mode || 'Bank'}`,
        },
        {
          account_code: '1401',
          debit: 0,
          credit: amount,
          contact: orgName || 'Customer',
          description: `Against Customer Receivable`,
        },
      ],
      created_by: userId,
    });
  } catch (err) {
    console.warn('[Accounting] Payment auto-post skipped:', err.message);
    return null;
  }
}

module.exports = {
  resolveAccountHead,
  postJournalEntry,
  postGrnApprovalJournal,
  postInvoiceJournal,
  postPaymentJournal,
};
