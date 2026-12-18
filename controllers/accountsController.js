const supabase = require('../config/supabase');
const { postJournalEntry } = require('../services/accountingService');
const { resolveEffectiveBranchId } = require('../utils/branchAccess');

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

async function fetchHeadsAndLines({ branch_id, from_date, to_date } = {}) {
  const { data: heads, error: hErr } = await supabase
    .from('account_heads')
    .select('*')
    .order('code', { ascending: true });
  if (hErr) throw hErr;

  let resolvedHeads = heads || [];

  // Scope opening balances per branch when a specific branch_id is active
  if (branch_id && branch_id !== 'all' && branch_id !== 'ALL') {
    try {
      const { data: branchBals, error: bErr } = await supabase
        .from('account_head_branch_balances')
        .select('account_head_id, opening_balance, opening_balance_type')
        .eq('branch_id', Number(branch_id));
      if (!bErr && Array.isArray(branchBals)) {
        const balMap = new Map(branchBals.map((b) => [b.account_head_id, b]));
        resolvedHeads = resolvedHeads.map((h) => {
          const b = balMap.get(h.id);
          return {
            ...h,
            opening_balance: b ? Number(b.opening_balance || 0) : 0,
            opening_balance_type: b ? b.opening_balance_type : h.normal_balance,
          };
        });
      }
    } catch (_) {
      // ignore if account_head_branch_balances table not migrated yet
    }
  }

  let jQuery = supabase
    .from('journal_entry_lines')
    .select('id, journal_id, account_head_id, account, debit, credit, branch_id, description, contact, created_at, journal_entries!inner(id, journal_no, date, title, reference_no, source_type, branch_id, status)');

  if (branch_id && branch_id !== 'all' && branch_id !== 'ALL') {
    jQuery = jQuery.eq('journal_entries.branch_id', Number(branch_id));
  }
  if (from_date) jQuery = jQuery.gte('journal_entries.date', from_date);
  if (to_date) jQuery = jQuery.lte('journal_entries.date', to_date);

  const { data: lines, error: lErr } = await jQuery;
  if (lErr) throw lErr;

  return { heads: resolvedHeads, lines: lines || [] };
}

function computeHeadBalances(heads, lines, includeOpening = true) {
  const headByName = new Map(heads.map((h) => [h.name.toLowerCase(), h]));
  const stats = new Map();
  for (const h of heads) {
    stats.set(h.id, { debit_total: 0, credit_total: 0 });
  }

  for (const ln of lines) {
    let hid = ln.account_head_id;
    if (!hid && ln.account) {
      const matched = headByName.get(String(ln.account).trim().toLowerCase());
      if (matched) hid = matched.id;
    }
    if (!hid || !stats.has(hid)) continue;
    const st = stats.get(hid);
    st.debit_total = round2(st.debit_total + (parseFloat(ln.debit || 0) || 0));
    st.credit_total = round2(st.credit_total + (parseFloat(ln.credit || 0) || 0));
  }

  return heads.map((h) => {
    const st = stats.get(h.id) || { debit_total: 0, credit_total: 0 };
    let openDr = 0;
    let openCr = 0;
    if (includeOpening && Number(h.opening_balance || 0) > 0) {
      if (h.opening_balance_type === 'CREDIT') openCr = Number(h.opening_balance);
      else openDr = Number(h.opening_balance);
    }
    const netDr = round2(openDr + st.debit_total);
    const netCr = round2(openCr + st.credit_total);
    const balance =
      h.normal_balance === 'CREDIT'
        ? round2(netCr - netDr)
        : round2(netDr - netCr);

    return {
      ...h,
      debit_total: netDr,
      credit_total: netCr,
      balance,
    };
  });
}

exports.listHeads = async (req, res) => {
  try {
    const { to_date } = req.query;
    const { branchId } = await resolveEffectiveBranchId(req, req.query.branch_id);
    const { heads, lines } = await fetchHeadsAndLines({ branch_id: branchId, to_date });
    const enriched = computeHeadBalances(heads, lines, true);
    res.json(enriched);
  } catch (err) {
    console.error('[Accounts] listHeads error:', err.message);
    res.status(500).json({ error: err.message });
  }
};

exports.createHead = async (req, res) => {
  try {
    const {
      parent_id,
      name,
      code,
      opening_balance = 0,
      opening_balance_type,
      description,
    } = req.body || {};

    if (!parent_id || !String(name || '').trim()) {
      return res.status(400).json({ error: 'Parent Account Group and Account Name are required.' });
    }

    const { data: parent, error: pErr } = await supabase
      .from('account_heads')
      .select('*')
      .eq('id', Number(parent_id))
      .single();

    if (pErr || !parent) {
      return res.status(404).json({ error: 'Selected parent account group not found.' });
    }

    let finalCode = String(code || '').trim();
    if (!finalCode) {
      const { data: siblings } = await supabase
        .from('account_heads')
        .select('code')
        .eq('parent_id', parent.id);
      const baseNum = parseInt(parent.code, 10) || 9000;
      const used = new Set((siblings || []).map((s) => s.code));
      let candidate = baseNum + 1;
      while (used.has(String(candidate))) candidate += 1;
      finalCode = String(candidate);
    }

    const { data, error } = await supabase
      .from('account_heads')
      .insert([
        {
          code: finalCode,
          name: String(name).trim(),
          statement_type: parent.statement_type,
          primary_category: parent.primary_category,
          account_group: parent.account_group,
          zoho_account_type: parent.zoho_account_type,
          normal_balance: parent.normal_balance,
          parent_id: parent.id,
          is_group: false,
          is_system: false,
          is_active: true,
          opening_balance: Math.max(0, round2(parseFloat(opening_balance || 0) || 0)),
          opening_balance_type: opening_balance_type || parent.normal_balance,
          description: description ? String(description).trim() : null,
        },
      ])
      .select()
      .single();

    if (error) throw error;
    res.status(201).json(data);
  } catch (err) {
    console.error('[Accounts] createHead error:', err.message);
    res.status(500).json({ error: err.message });
  }
};

exports.updateHead = async (req, res) => {
  try {
    const { id } = req.params;
    const { data: existing, error: fErr } = await supabase
      .from('account_heads')
      .select('*')
      .eq('id', id)
      .single();
    if (fErr || !existing) return res.status(404).json({ error: 'Account head not found.' });

    const { name, code, opening_balance, opening_balance_type, description, is_active } = req.body || {};
    const updates = { updated_at: new Date().toISOString() };
    if (name !== undefined && String(name).trim()) updates.name = String(name).trim();
    if (code !== undefined && String(code).trim() && !existing.is_system) updates.code = String(code).trim();
    if (opening_balance !== undefined) updates.opening_balance = Math.max(0, round2(parseFloat(opening_balance || 0) || 0));
    if (opening_balance_type !== undefined) updates.opening_balance_type = opening_balance_type;
    if (description !== undefined) updates.description = description || null;
    if (is_active !== undefined && !existing.is_system) updates.is_active = Boolean(is_active);

    const { data, error } = await supabase
      .from('account_heads')
      .update(updates)
      .eq('id', id)
      .select()
      .single();
    if (error) throw error;
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.deleteHead = async (req, res) => {
  try {
    const { id } = req.params;
    const { data: existing } = await supabase.from('account_heads').select('*').eq('id', id).single();
    if (!existing) return res.status(404).json({ error: 'Account head not found.' });
    if (existing.is_system || existing.is_group) {
      return res.status(400).json({ error: 'System and primary group accounts cannot be deleted.' });
    }

    const { count: childCount } = await supabase
      .from('account_heads')
      .select('id', { count: 'exact', head: true })
      .eq('parent_id', id);
    if ((childCount || 0) > 0) {
      return res.status(400).json({ error: 'Cannot delete an account with sub-accounts.' });
    }

    const { count: lineCount } = await supabase
      .from('journal_entry_lines')
      .select('id', { count: 'exact', head: true })
      .eq('account_head_id', id);
    if ((lineCount || 0) > 0) {
      return res.status(400).json({ error: 'Account has posted transactions. Deactivate it instead.' });
    }

    const { error } = await supabase.from('account_heads').delete().eq('id', id);
    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.getHeadLedger = async (req, res) => {
  try {
    const { id } = req.params;
    const { from_date, to_date } = req.query;
    const { branchId } = await resolveEffectiveBranchId(req, req.query.branch_id);

    const { data: head, error: hErr } = await supabase
      .from('account_heads')
      .select('*')
      .eq('id', id)
      .single();
    if (hErr || !head) return res.status(404).json({ error: 'Account head not found.' });

    let effectiveOpeningBal = Number(head.opening_balance || 0);
    let effectiveOpeningType = head.opening_balance_type || head.normal_balance;
    if (branchId) {
      try {
        const { data: bBal } = await supabase
          .from('account_head_branch_balances')
          .select('opening_balance, opening_balance_type')
          .eq('account_head_id', head.id)
          .eq('branch_id', branchId)
          .maybeSingle();
        effectiveOpeningBal = bBal ? Number(bBal.opening_balance || 0) : 0;
        effectiveOpeningType = bBal ? (bBal.opening_balance_type || head.normal_balance) : head.normal_balance;
      } catch (_) {}
    }

    // Signed opening balance: positive = DEBIT, negative = CREDIT
    let signedOpening = effectiveOpeningType === 'CREDIT' ? -effectiveOpeningBal : effectiveOpeningBal;

    // If from_date is provided, fold all transactions strictly before from_date into Opening Balance
    if (from_date) {
      let priorQ = supabase
        .from('journal_entry_lines')
        .select('debit, credit, journal_entries!inner(date, branch_id)')
        .or(`account_head_id.eq.${head.id},account.ilike.${head.name}`)
        .lt('journal_entries.date', from_date);
      if (branchId) priorQ = priorQ.eq('journal_entries.branch_id', Number(branchId));
      const { data: priorLines, error: pErr } = await priorQ;
      if (pErr) throw pErr;
      for (const pl of priorLines || []) {
        signedOpening = round2(signedOpening + round2(pl.debit) - round2(pl.credit));
      }
    }

    const openingBalOut = round2(Math.abs(signedOpening));
    const openingTypeOut = signedOpening === 0
      ? (effectiveOpeningType || head.normal_balance || 'DEBIT')
      : (signedOpening < 0 ? 'CREDIT' : 'DEBIT');

    let q = supabase
      .from('journal_entry_lines')
      .select('*, journal_entries!inner(id, journal_no, date, title, reference_no, source_type, branch_id, notes)')
      .or(`account_head_id.eq.${head.id},account.ilike.${head.name}`)
      .order('id', { ascending: true });

    if (branchId) {
      q = q.eq('journal_entries.branch_id', Number(branchId));
    }
    if (from_date) q = q.gte('journal_entries.date', from_date);
    if (to_date) q = q.lte('journal_entries.date', to_date);

    const { data: lines, error: lErr } = await q;
    if (lErr) throw lErr;

    let running = head.normal_balance === 'CREDIT' ? -signedOpening : signedOpening;
    let totalDebit = 0;
    let totalCredit = 0;

    const sorted = (lines || []).sort((a, b) => {
      const cmp = String(a.journal_entries?.date || '').localeCompare(String(b.journal_entries?.date || ''));
      return cmp !== 0 ? cmp : Number(a.id) - Number(b.id);
    });

    const entries = sorted.map((ln) => {
      const dr = round2(ln.debit);
      const cr = round2(ln.credit);
      totalDebit = round2(totalDebit + dr);
      totalCredit = round2(totalCredit + cr);
      running = head.normal_balance === 'CREDIT' ? round2(running + cr - dr) : round2(running + dr - cr);
      const runningType =
        running >= 0
          ? head.normal_balance
          : head.normal_balance === 'CREDIT'
            ? 'DEBIT'
            : 'CREDIT';
      return {
        id: ln.id,
        date: ln.journal_entries?.date,
        journal_no: ln.journal_entries?.journal_no,
        reference_no: ln.journal_entries?.reference_no,
        source_type: ln.journal_entries?.source_type || 'Manual',
        title: ln.journal_entries?.title,
        account_name: head.name,
        account_code: head.code,
        contact: ln.contact,
        description: ln.description,
        debit: dr,
        credit: cr,
        running_balance: running,
        running_type: runningType,
      };
    });

    const closingType =
      running >= 0
        ? head.normal_balance
        : head.normal_balance === 'CREDIT'
          ? 'DEBIT'
          : 'CREDIT';

    res.json({
      account: head,
      opening_balance: openingBalOut,
      opening_balance_type: openingTypeOut,
      total_debit: totalDebit,
      total_credit: totalCredit,
      closing_balance: round2(Math.abs(running)),
      closing_balance_type: closingType,
      entries,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.getAggregateLedger = async (req, res) => {
  try {
    const { head_ids, label, from_date, to_date } = req.query;
    const { branchId } = await resolveEffectiveBranchId(req, req.query.branch_id);

    const ids = String(head_ids || '')
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n > 0);

    if (ids.length === 0) {
      return res.json({
        account: { name: label || 'Selected Accounts', code: 'GROUP', account_group: 'Aggregate Ledger' },
        is_aggregate: true,
        opening_balance: 0,
        opening_balance_type: 'DEBIT',
        total_debit: 0,
        total_credit: 0,
        closing_balance: 0,
        closing_balance_type: 'DEBIT',
        entries: [],
      });
    }

    const { data: heads, error: hErr } = await supabase
      .from('account_heads')
      .select('*')
      .in('id', ids);
    if (hErr) throw hErr;

    const headMap = new Map((heads || []).map((h) => [Number(h.id), h]));
    const branchBalMap = new Map();
    if (branchId) {
      try {
        const { data: bBals } = await supabase
          .from('account_head_branch_balances')
          .select('account_head_id, opening_balance, opening_balance_type')
          .in('account_head_id', ids)
          .eq('branch_id', branchId);
        for (const b of bBals || []) {
          branchBalMap.set(Number(b.account_head_id), b);
        }
      } catch (_) {}
    }

    let signedOpening = 0;
    for (const h of heads || []) {
      let bal = Number(h.opening_balance || 0);
      let bType = h.opening_balance_type || h.normal_balance || 'DEBIT';
      if (branchId) {
        const bBal = branchBalMap.get(Number(h.id));
        bal = bBal ? Number(bBal.opening_balance || 0) : 0;
        bType = bBal ? (bBal.opening_balance_type || h.normal_balance || 'DEBIT') : (h.normal_balance || 'DEBIT');
      }
      signedOpening = round2(signedOpening + (bType === 'CREDIT' ? -bal : bal));
    }

    if (from_date) {
      let priorQ = supabase
        .from('journal_entry_lines')
        .select('debit, credit, journal_entries!inner(date, branch_id)')
        .in('account_head_id', ids)
        .lt('journal_entries.date', from_date);
      if (branchId) priorQ = priorQ.eq('journal_entries.branch_id', Number(branchId));
      const { data: priorLines, error: pErr } = await priorQ;
      if (pErr) throw pErr;
      for (const pl of priorLines || []) {
        signedOpening = round2(signedOpening + round2(pl.debit) - round2(pl.credit));
      }
    }

    const openingBalOut = round2(Math.abs(signedOpening));
    const openingTypeOut = signedOpening < 0 ? 'CREDIT' : 'DEBIT';

    let q = supabase
      .from('journal_entry_lines')
      .select('*, journal_entries!inner(id, journal_no, date, title, reference_no, source_type, branch_id, notes)')
      .in('account_head_id', ids)
      .order('id', { ascending: true });

    if (branchId) q = q.eq('journal_entries.branch_id', Number(branchId));
    if (from_date) q = q.gte('journal_entries.date', from_date);
    if (to_date) q = q.lte('journal_entries.date', to_date);

    const { data: lines, error: lErr } = await q;
    if (lErr) throw lErr;

    const sorted = (lines || []).sort((a, b) => {
      const cmp = String(a.journal_entries?.date || '').localeCompare(String(b.journal_entries?.date || ''));
      return cmp !== 0 ? cmp : Number(a.id) - Number(b.id);
    });

    let signedRunning = signedOpening;
    let totalDebit = 0;
    let totalCredit = 0;

    const entries = sorted.map((ln) => {
      const dr = round2(ln.debit);
      const cr = round2(ln.credit);
      totalDebit = round2(totalDebit + dr);
      totalCredit = round2(totalCredit + cr);
      signedRunning = round2(signedRunning + dr - cr);
      const h = headMap.get(Number(ln.account_head_id));
      return {
        id: ln.id,
        date: ln.journal_entries?.date,
        journal_no: ln.journal_entries?.journal_no,
        reference_no: ln.journal_entries?.reference_no,
        source_type: ln.journal_entries?.source_type || 'Manual',
        title: ln.journal_entries?.title,
        account_name: h?.name || ln.account || '',
        account_code: h?.code || '',
        contact: ln.contact,
        description: ln.description,
        debit: dr,
        credit: cr,
        running_balance: round2(Math.abs(signedRunning)),
        running_type: signedRunning < 0 ? 'CREDIT' : 'DEBIT',
      };
    });

    res.json({
      account: {
        name: label || 'Account Group',
        code: `${ids.length} Accounts`,
        account_group: 'Aggregate Ledger',
      },
      is_aggregate: true,
      opening_balance: openingBalOut,
      opening_balance_type: openingTypeOut,
      total_debit: totalDebit,
      total_credit: totalCredit,
      closing_balance: round2(Math.abs(signedRunning)),
      closing_balance_type: signedRunning < 0 ? 'CREDIT' : 'DEBIT',
      entries,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.listJournals = async (req, res) => {
  try {
    const { source_type, from_date, to_date } = req.query;
    const { branchId } = await resolveEffectiveBranchId(req, req.query.branch_id);
    let q = supabase
      .from('journal_entries')
      .select('*, branches(id, code, name), journal_entry_lines(*)')
      .order('date', { ascending: false })
      .order('id', { ascending: false })
      .limit(200);

    if (branchId) q = q.eq('branch_id', Number(branchId));
    if (source_type && source_type !== 'ALL') q = q.eq('source_type', source_type);
    if (from_date) q = q.gte('date', from_date);
    if (to_date) q = q.lte('date', to_date);

    const { data, error } = await q;
    if (error) throw error;
    res.json(data || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.createManualJournal = async (req, res) => {
  try {
    const { organization_id, branch_id, date, title, reference_no, notes, lines } = req.body || {};
    if (!String(title || '').trim()) {
      return res.status(400).json({ error: 'Journal title is required.' });
    }
    const { branchId } = await resolveEffectiveBranchId(req, branch_id);
    const created = await postJournalEntry({
      organization_id: organization_id || null,
      branch_id: branchId || branch_id || req.user?.branchId || null,
      date,
      title: String(title).trim(),
      reference_no: reference_no || null,
      source_type: 'Manual',
      source_id: null,
      notes: notes || null,
      lines,
      created_by: req.user?.id,
    });
    res.status(201).json(created);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

exports.getProfitAndLoss = async (req, res) => {
  try {
    const { from_date, to_date } = req.query;
    const { branchId } = await resolveEffectiveBranchId(req, req.query.branch_id);
    const { heads, lines } = await fetchHeadsAndLines({ branch_id: branchId, from_date, to_date });
    const withBal = computeHeadBalances(heads, lines, false);

    const plHeads = withBal.filter((h) => h.statement_type === 'PL');
    const incomeGroups = ['Sales', 'Direct Income'];
    const expenseGroups = ['Purchase', 'Direct Expense', 'Indirect Expense'];

    const buildSection = (groupNames) =>
      groupNames.map((gName) => {
        const items = plHeads.filter((h) => h.account_group === gName && !h.is_group);
        const groupHead = plHeads.find((h) => h.account_group === gName && h.is_group);
        const total = round2((groupHead?.balance || 0) + items.reduce((s, i) => s + (i.balance || 0), 0));
        return {
          group: gName,
          total,
          accounts: items.filter((i) => Math.abs(i.balance) > 0.001),
        };
      });

    const income = buildSection(incomeGroups);
    const expenses = buildSection(expenseGroups);
    const totalIncome = round2(income.reduce((s, g) => s + g.total, 0));
    const totalExpenses = round2(expenses.reduce((s, g) => s + g.total, 0));
    const netProfit = round2(totalIncome - totalExpenses);

    res.json({
      income,
      expenses,
      total_income: totalIncome,
      total_expenses: totalExpenses,
      net_profit: netProfit,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.getBalanceSheet = async (req, res) => {
  try {
    const { to_date } = req.query;
    const { branchId } = await resolveEffectiveBranchId(req, req.query.branch_id);
    const { heads, lines } = await fetchHeadsAndLines({ branch_id: branchId, to_date });
    const withBal = computeHeadBalances(heads, lines, true);

    const plHeads = computeHeadBalances(heads, lines, false).filter((h) => h.statement_type === 'PL');
    const plIncome = round2(plHeads.filter((h) => h.primary_category === 'Income').reduce((s, h) => s + h.balance, 0));
    const plExpense = round2(plHeads.filter((h) => h.primary_category === 'Expense').reduce((s, h) => s + h.balance, 0));
    const netProfit = round2(plIncome - plExpense);

    const bsHeads = withBal.filter((h) => h.statement_type === 'BS');
    const assetGroups = [
      'Fixed Asset',
      'Closing Stock',
      'Deposit (Asset)',
      'Loans & Advance (Asset)',
      'Sundry Debtor',
      'Cash in Hand',
      'Bank Accounts',
    ];
    const liabilityGroups = [
      'Capital Account',
      'Loan (Liability)',
      'Duties and Taxes',
      'Sundry Creditors',
    ];

    const buildSection = (groupNames) =>
      groupNames.map((gName) => {
        const items = bsHeads.filter((h) => h.account_group === gName && !h.is_group);
        const groupHead = bsHeads.find((h) => h.account_group === gName && h.is_group);
        const total = round2((groupHead?.balance || 0) + items.reduce((s, i) => s + (i.balance || 0), 0));
        return {
          group: gName,
          total,
          accounts: items.filter((i) => Math.abs(i.balance) > 0.001),
        };
      });

    const assets = buildSection(assetGroups);
    const liabilities = buildSection(liabilityGroups);
    const totalAssets = round2(assets.reduce((s, g) => s + g.total, 0));
    const totalLiabilitiesOnly = round2(liabilities.reduce((s, g) => s + g.total, 0));
    const totalLiabilitiesAndEquity = round2(totalLiabilitiesOnly + netProfit);

    res.json({
      assets,
      liabilities,
      net_profit: netProfit,
      total_assets: totalAssets,
      total_liabilities: totalLiabilitiesAndEquity,
      difference: round2(totalAssets - totalLiabilitiesAndEquity),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.getTrialBalance = async (req, res) => {
  try {
    const { from_date, to_date } = req.query;
    const { branchId } = await resolveEffectiveBranchId(req, req.query.branch_id);
    const { heads, lines } = await fetchHeadsAndLines({ branch_id: branchId, from_date, to_date });
    const withBal = computeHeadBalances(heads, lines, true);

    const rows = withBal
      .filter((h) => Math.abs(h.debit_total) > 0.001 || Math.abs(h.credit_total) > 0.001)
      .map((h) => {
        const net = round2(h.debit_total - h.credit_total);
        return {
          id: h.id,
          code: h.code,
          name: h.name,
          account_group: h.account_group,
          statement_type: h.statement_type,
          debit: net > 0 ? net : 0,
          credit: net < 0 ? Math.abs(net) : 0,
        };
      });

    const totalDebit = round2(rows.reduce((s, r) => s + r.debit, 0));
    const totalCredit = round2(rows.reduce((s, r) => s + r.credit, 0));

    res.json({
      rows,
      total_debit: totalDebit,
      total_credit: totalCredit,
      is_balanced: Math.abs(totalDebit - totalCredit) <= 0.05,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};
