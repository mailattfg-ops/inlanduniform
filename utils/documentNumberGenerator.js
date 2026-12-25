/**
 * Unified Document Number Generator
 *
 * Format (from 24 Dec 2026):
 *   [PREFIX][Branch No]-[FY YY][MM][nth document]
 *   Quotation and Proforma add the version: /01 (initial), /02 (first revision) ...
 *
 *   e.g. QT01-261206/01   PR00-261203/01   INV01-261205   SO02-261201
 *
 * Branch No:
 *   - Headquarters (is_hq / tier Corporate) -> 00
 *   - Branches use the digits of their code: BR01 -> 01, BR02 -> 02 ...
 *   - The factory issues none of these documents; if it ever does, it falls under HQ (00).
 *
 * Financial Year: starts 1 April. Nov 2026, Jan 2027 and Mar 2027 -> 26; Apr 2027 -> 27.
 *
 * Older records keep their original numbers (legacy format):
 *   [PREFIX]-IU[branch id]-[FY]/[MM][nth](/rev)   e.g. QT-IU01-26/1206/01
 * The serial continues across both formats within the same branch + month.
 *
 * Prefixes: QT, CP, SO, PK, DC, PR, INV, EXP, JV, CN, PO, STI
 */

const DOCUMENT_PREFIXES = {
    QUOTATION: 'QT',
    CUSTOMER_PAYMENT: 'CP',
    SALES_ORDER: 'SO',
    PACKING: 'PK',
    SHIPPING: 'DC',
    PROFORMA: 'PR',
    INVOICE: 'INV',
    EXPENSES: 'EXP',
    JOURNAL: 'JV',
    CREDIT_NOTE: 'CN',
    PURCHASE_ORDER: 'PO',
    STOCK_TRANSFER: 'STI'
};

const HQ_BRANCH_NO = '00';
const REVISION_PREFIXES = new Set(['QT', 'PR']);

const pad2 = (n) => String(n).padStart(2, '0');

/**
 * LEGACY: 2-digit branch number from the numeric branch id (used by the old -IU format).
 * Kept so old numbers can still be matched and parsed. Defaults to '01'.
 */
function extractBranchNo(branch) {
    if (!branch && branch !== 0) return '01';
    if (typeof branch === 'object' && branch !== null) {
        return extractBranchNo(branch.id || branch.branch_id || branch.code);
    }
    const digits = String(branch).replace(/\D/g, '');
    if (!digits) return '01';
    const num = parseInt(digits, 10);
    if (isNaN(num) || num <= 0) return '01';
    return pad2(num);
}

/** Branch number for the NEW format from a branch record, or null if it can't be decided. */
function branchNoFromRecord(b) {
    if (!b || typeof b !== 'object') return null;
    const tier = String(b.tier || '').toLowerCase();
    if (b.is_hq === true || tier === 'corporate') return HQ_BRANCH_NO;
    if (b.is_factory === true || tier === 'factory') return HQ_BRANCH_NO;
    const m = String(b.code || '').trim().toUpperCase().match(/^BR-?0*(\d+)$/);
    if (m) return pad2(parseInt(m[1], 10));
    return null;
}

function branchIdOf(branch) {
    if (branch && typeof branch === 'object') return branch.id || branch.branch_id || null;
    if (branch === null || branch === undefined || branch === '') return null;
    const n = parseInt(String(branch).replace(/\D/g, ''), 10);
    return Number.isFinite(n) && n > 0 ? n : null;
}

// branch id -> { no, at }
const branchNoCache = new Map();
const BRANCH_CACHE_MS = 5 * 60 * 1000;

/**
 * Resolves the NEW-format branch number (HQ -> 00, BRnn -> nn).
 * Accepts a branch id, a branch object, or nothing (nothing -> HQ).
 */
async function resolveBranchNo(supabase, branch) {
    const direct = branchNoFromRecord(branch);
    if (direct) return direct;

    const id = branchIdOf(branch);
    if (!id) return HQ_BRANCH_NO;

    const cached = branchNoCache.get(id);
    if (cached && Date.now() - cached.at < BRANCH_CACHE_MS) return cached.no;

    let no = null;
    if (supabase) {
        try {
            const { data } = await supabase
                .from('branches')
                .select('id, code, tier, is_hq, is_factory')
                .eq('id', id)
                .maybeSingle();
            no = branchNoFromRecord(data);
        } catch (err) {
            console.warn('[documentNumberGenerator] Could not look up branch', id, err.message);
        }
    }
    if (!no) no = extractBranchNo(id); // unknown code pattern: fall back to the id
    branchNoCache.set(id, { no, at: Date.now() });
    return no;
}

/** Sync best-effort branch number (uses the lookup cache when available). */
function branchNoSync(branch) {
    const direct = branchNoFromRecord(branch);
    if (direct) return direct;
    const id = branchIdOf(branch);
    if (!id) return HQ_BRANCH_NO;
    const cached = branchNoCache.get(id);
    return cached ? cached.no : extractBranchNo(id);
}

/**
 * Indian Financial Year last 2 digits (changes on 1 April).
 */
function getFinancialYearYY(dateInput = new Date()) {
    const d = new Date(dateInput);
    const validDate = isNaN(d.getTime()) ? new Date() : d;
    const month = validDate.getMonth() + 1;
    const fullYear = validDate.getFullYear();
    const fyStartYear = month >= 4 ? fullYear : fullYear - 1;
    return String(fyStartYear).slice(-2);
}

/** 2-digit calendar month (01 - 12). */
function getMonthNumber(dateInput = new Date()) {
    const d = new Date(dateInput);
    const validDate = isNaN(d.getTime()) ? new Date() : d;
    return pad2(validDate.getMonth() + 1);
}

/**
 * Formats a document number in the NEW format.
 * Pass `branchNo` ('00', '01' ...) when known; otherwise `branch` (id or record).
 */
function formatDocumentNumber({ prefix, branch, branchNo, date = new Date(), seq = 1, rev = 1 }) {
    const cleanPrefix = (prefix || 'DOC').toUpperCase();
    const bn = branchNo ? pad2(String(branchNo).replace(/\D/g, '') || '0') : branchNoSync(branch);
    const fyYY = getFinancialYearYY(date);
    const monthNo = getMonthNumber(date);
    const nth = Math.max(1, parseInt(String(seq).replace(/\D/g, '') || '1', 10));
    const base = `${cleanPrefix}${bn}-${fyYY}${monthNo}${pad2(nth)}`;

    if (REVISION_PREFIXES.has(cleanPrefix)) {
        const revNum = Math.max(1, parseInt(String(rev).replace(/\D/g, '') || '1', 10));
        return `${base}/${pad2(revNum)}`;
    }
    return base;
}

/**
 * Parses a document number in either format.
 * Returns { prefix, branchNo, yy, mm, seq, rev, format: 'new'|'legacy' } or null.
 */
function parseDocumentNumber(docNo) {
    const s = String(docNo || '').trim().toUpperCase();
    let m = s.match(/^([A-Z]+)(\d{2})-(\d{2})(\d{2})(\d{2,})(?:\/(\d{2,}))?$/);
    if (m) {
        return { prefix: m[1], branchNo: m[2], yy: m[3], mm: m[4], seq: parseInt(m[5], 10), rev: m[6] ? parseInt(m[6], 10) : null, format: 'new' };
    }
    m = s.match(/^([A-Z]+)-IU(\d{2,})-(\d{2})\/(\d{2})(\d{2,})(?:\/(\d{2,}))?$/);
    if (m) {
        return { prefix: m[1], branchNo: m[2], yy: m[3], mm: m[4], seq: parseInt(m[5], 10), rev: m[6] ? parseInt(m[6], 10) : null, format: 'legacy' };
    }
    return null;
}

/** Highest serial among rows whose column starts with `base`. */
async function maxSerialFor(supabase, table, column, base) {
    const { data, error } = await supabase.from(table).select(column).like(column, `${base}%`);
    if (error) {
        console.warn(`[documentNumberGenerator] Error querying ${table}.${column}:`, error.message);
        return 0;
    }
    let max = 0;
    for (const row of data || []) {
        const rest = String(row[column] || '').slice(base.length);
        const m = rest.match(/^(\d{2,})/);
        if (m) {
            const n = parseInt(m[1], 10);
            if (!isNaN(n) && n > max) max = n;
        }
    }
    return max;
}

/**
 * Generates the next document number (NEW format).
 * The serial continues from the highest number already used this month by the same
 * branch in either format, and is issued atomically through the next_document_seq()
 * database function when that migration has been applied.
 */
async function generateNextDocumentNumber(supabase, { prefix, table, column, branch, date = new Date() }) {
    const cleanPrefix = (prefix || 'DOC').toUpperCase();
    const fyYY = getFinancialYearYY(date);
    const monthNo = getMonthNumber(date);

    let bn = HQ_BRANCH_NO;
    try {
        bn = await resolveBranchNo(supabase, branch);
    } catch (_) { /* keep HQ default */ }

    let maxSeq = 0;
    try {
        if (supabase && table && column) {
            const newBase = `${cleanPrefix}${bn}-${fyYY}${monthNo}`;
            maxSeq = await maxSerialFor(supabase, table, column, newBase);

            const legacyId = branchIdOf(branch) || 1;
            const legacyBase = `${cleanPrefix}-IU${extractBranchNo(legacyId)}-${fyYY}/${monthNo}`;
            maxSeq = Math.max(maxSeq, await maxSerialFor(supabase, table, column, legacyBase));
        }
    } catch (err) {
        console.warn(`[documentNumberGenerator] Exception scanning ${table}.${column} for ${cleanPrefix}:`, err.message);
    }

    let seq = maxSeq + 1;
    if (supabase && typeof supabase.rpc === 'function') {
        try {
            const { data, error } = await supabase.rpc('next_document_seq', {
                p_key: `${cleanPrefix}|${bn}|${fyYY}|${monthNo}`,
                p_floor: maxSeq
            });
            if (!error && Number(data) > 0) seq = Number(data);
        } catch (_) { /* migration not applied yet: use the scanned serial */ }
    }

    return formatDocumentNumber({ prefix: cleanPrefix, branchNo: bn, date, seq, rev: 1 });
}

module.exports = {
    DOCUMENT_PREFIXES,
    HQ_BRANCH_NO,
    extractBranchNo,
    branchNoFromRecord,
    resolveBranchNo,
    getFinancialYearYY,
    getMonthNumber,
    formatDocumentNumber,
    parseDocumentNumber,
    generateNextDocumentNumber
};
