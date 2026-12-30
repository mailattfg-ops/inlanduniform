const supabase = require('../config/supabase');
const { logAction } = require('../utils/logger');
const { invalidateBranchMarkupCache } = require('../utils/branchAccess');

const defaultCompanyData = {
  id: 1,
  company_name: "Forma Apparels",
  address: "63/3608, CD Tower, Arayidathupalam, Kozhikode, Kerala - 673 004, India",
  phone: "(+91) 7902 499 990 | 0495 2 922 992",
  email: "info@formaapparels.com",
  website: "www.formaapparels.com",
  bank_name: "HDFC BANK",
  account_no: "50200076116064",
  branch_name: "MAJESTIC CENTER",
  ifsc_code: "HDFC0001255",
  upi_id: "7902 499 991"
};

exports.getSettings = async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('company_settings')
      .select('*')
      .eq('id', 1)
      .maybeSingle();

    if (error) {
      console.error('❌ [DATABASE ERROR] Table "company_settings" query failed:', error.message);
      return res.status(500).json({ success: false, error: error.message });
    }

    res.json({ success: true, data: data || null });
  } catch (err) {
    console.error('❌ [DATABASE ERROR] getSettings exception:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.updateSettings = async (req, res) => {
  const {
    company_name,
    address,
    phone,
    email,
    website,
    bank_name,
    account_no,
    branch_name,
    ifsc_code,
    upi_id,
    qr_image,
    branch_markup_percent
  } = req.body;

  try {
    const payload = {
      id: 1,
      company_name,
      address,
      phone,
      email,
      website,
      bank_name,
      account_no,
      branch_name,
      ifsc_code,
      upi_id,
      qr_image,
      updated_at: new Date().toISOString()
    };
    if (branch_markup_percent !== undefined && branch_markup_percent !== null && branch_markup_percent !== '') {
      const pct = Number(branch_markup_percent);
      if (Number.isFinite(pct) && pct >= 0) {
        payload.branch_markup_percent = pct;
      }
    }

    let { data, error } = await supabase
      .from('company_settings')
      .upsert(payload)
      .select()
      .single();

    if (error && String(error.message || '').toLowerCase().includes('branch_markup_percent')) {
      delete payload.branch_markup_percent;
      const retry = await supabase.from('company_settings').upsert(payload).select().single();
      data = retry.data;
      error = retry.error;
    }

    if (error) throw error;
    invalidateBranchMarkupCache();

    try {
      if (req.user?.id) {
        await logAction(req.user.id, 'UPDATE', 'company_settings', 1, { company_name });
      }
    } catch (e) {
      console.warn('Logger failed:', e.message);
    }

    res.json({ success: true, data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};
