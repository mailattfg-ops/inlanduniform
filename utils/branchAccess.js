const supabase = require('../config/supabase');

const BRANCH_MARKUP_MULTIPLIER = 1.12; // default +12% markup for franchise/branch pricing
const MARKUP_CACHE_TTL_MS = 30 * 1000;
let cachedMarkupPercent = null;
let cachedMarkupAt = 0;

function invalidateBranchMarkupCache() {
  cachedMarkupPercent = null;
  cachedMarkupAt = 0;
}

async function getBranchMarkupPercent() {
  const now = Date.now();
  if (cachedMarkupPercent !== null && now - cachedMarkupAt < MARKUP_CACHE_TTL_MS) {
    return cachedMarkupPercent;
  }
  try {
    const { data, error } = await supabase
      .from('company_settings')
      .select('branch_markup_percent')
      .eq('id', 1)
      .maybeSingle();
    if (!error && data && data.branch_markup_percent !== undefined && data.branch_markup_percent !== null) {
      const pct = Number(data.branch_markup_percent);
      if (Number.isFinite(pct) && pct >= 0) {
        cachedMarkupPercent = pct;
        cachedMarkupAt = now;
        return pct;
      }
    }
  } catch {
    // fallback to default 12
  }
  cachedMarkupPercent = 12;
  cachedMarkupAt = now;
  return 12;
}

/**
 * Determine if the authenticated user has HQ / Admin / Corporate visibility.
 * HQ/Admin users can see all branches' accounts, all 3 stock tiers, and both HQ & +12% branch prices.
 */
async function isHqOrAdminUser(user) {
  if (!user) return false;
  const role = String(user.role || '').trim().toLowerCase();
  if (
    role === 'admin' ||
    role === 'super admin' ||
    role === 'superadmin' ||
    role === 'corporate' ||
    role === 'hq' ||
    role === 'hq staff' ||
    role === 'head office'
  ) {
    return true;
  }

  // If user belongs to a branch explicitly flagged as HQ
  if (user.branchId) {
    try {
      const { data: branch } = await supabase
        .from('branches')
        .select('id, is_hq, is_franchise, name, code')
        .eq('id', user.branchId)
        .maybeSingle();
      if (branch) {
        if (branch.is_hq === true) return true;
        const nameLower = String(branch.name || '').toLowerCase();
        const codeLower = String(branch.code || '').toLowerCase();
        if (nameLower.includes('hq') || nameLower.includes('head office') || codeLower === 'hq') {
          return true;
        }
      }
    } catch (_) {
      // ignore if is_hq column not migrated yet
    }
  }
  return false;
}

/**
 * Resolve the effective branch_id for accounting & private stock queries.
 * - HQ / Admin: honors requestedBranchId (or null for consolidated/'all')
 * - Franchise / Branch user: strictly forced to req.user.branchId
 */
async function resolveEffectiveBranchId(req, requestedBranchId) {
  const isHq = await isHqOrAdminUser(req.user);
  if (isHq) {
    if (!requestedBranchId || requestedBranchId === 'all' || requestedBranchId === 'ALL') {
      return { isHq: true, branchId: null };
    }
    const parsed = Number(requestedBranchId);
    return { isHq: true, branchId: Number.isFinite(parsed) && parsed > 0 ? parsed : null };
  }

  const userBranchId = req.user?.branchId ? Number(req.user.branchId) : null;
  return { isHq: false, branchId: userBranchId };
}

/**
 * Compute branch price from HQ base price using the configured markup % (default 12%).
 */
function computeBranchPrice(basePrice, markupPercent = 12) {
  const n = Number(basePrice);
  if (!Number.isFinite(n) || n <= 0) return 0;
  const pct = Number.isFinite(Number(markupPercent)) && Number(markupPercent) >= 0 ? Number(markupPercent) : 12;
  return Number((n * (1 + pct / 100)).toFixed(2));
}

/**
 * Apply branch markup pricing rules to a product/item payload:
 * - HQ / Admin: returns both `hq_base_price` and `branch_price` (+markupPercent%)
 * - Branch user: replaces price fields with `branch_price` (+markupPercent%) and strips `hq_base_price`
 */
function applyBranchPricingToRecord(record, isHq, priceKeys = ['base_price', 'selling_price', 'unit_price', 'price', 'rate'], markupPercent = 12) {
  if (!record || typeof record !== 'object') return record;
  const copy = { ...record };

  // Find primary base price
  let rawBase = null;
  for (const k of priceKeys) {
    if (copy[k] !== undefined && copy[k] !== null && copy[k] !== '' && Number(copy[k]) > 0) {
      rawBase = Number(copy[k]);
      break;
    }
  }
  if (rawBase === null) return copy;

  const branchPrice = computeBranchPrice(rawBase, markupPercent);

  if (isHq) {
    copy.hq_base_price = rawBase;
    copy.branch_price = branchPrice;
  } else {
    for (const k of priceKeys) {
      if (copy[k] !== undefined && copy[k] !== null && copy[k] !== '') {
        copy[k] = branchPrice;
      }
    }
    copy.branch_price = branchPrice;
    delete copy.hq_base_price;
  }

  return copy;
}

function isFactoryUnit(branch) {
  if (!branch) return false;
  if (branch.is_factory === true || branch.has_warehouse === false) return true;
  const tier = String(branch.tier || '').trim().toLowerCase();
  const name = String(branch.name || '').trim().toLowerCase();
  return tier === 'factory' || name.includes('factory');
}

function isWarehouseLocation(branch) {
  return Boolean(branch) && !isFactoryUnit(branch);
}

async function assertWarehouseBranch(branchId) {
  if (!branchId) return { ok: false, error: 'Branch ID is required.' };
  const { data: branch } = await supabase
    .from('branches')
    .select('*')
    .eq('id', Number(branchId))
    .maybeSingle();
  if (!branch) return { ok: false, error: `Branch #${branchId} not found.` };
  if (isFactoryUnit(branch)) {
    return {
      ok: false,
      error: `${branch.name || 'Central Factory'} is a production unit and does not hold warehouse stock. Use HQ Central Warehouse instead.`,
    };
  }
  return { ok: true, branch };
}

async function getHqWarehouseBranchId() {
  const { data: branches } = await supabase.from('branches').select('*').order('id', { ascending: true });
  const list = branches || [];
  const hq = list.find(
    (b) =>
      !isFactoryUnit(b) &&
      (b.is_hq === true ||
        String(b.tier || '').toLowerCase() === 'corporate' ||
        String(b.name || '').toLowerCase().includes('hq') ||
        String(b.name || '').toLowerCase().includes('head office') ||
        String(b.code || '').toLowerCase() === 'hq')
  );
  if (hq) return hq.id;
  const firstWh = list.find(isWarehouseLocation);
  return firstWh ? firstWh.id : null;
}

module.exports = {
  BRANCH_MARKUP_MULTIPLIER,
  getBranchMarkupPercent,
  invalidateBranchMarkupCache,
  isHqOrAdminUser,
  resolveEffectiveBranchId,
  computeBranchPrice,
  applyBranchPricingToRecord,
  isFactoryUnit,
  isWarehouseLocation,
  assertWarehouseBranch,
  getHqWarehouseBranchId,
};
