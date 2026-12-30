const crypto = require('crypto');
const supabase = require('../config/supabase');

const DOC_SECRET = process.env.DOC_VERIFY_SECRET || process.env.SUPABASE_KEY || 'uniform-system-secret-2024';
const SUPPORTED_TYPES = ['quotation', 'proforma', 'invoice', 'challan', 'jobcard'];

function signDoc(docType, docId) {
  const payload = `${String(docType).toLowerCase()}:${String(docId)}`;
  return crypto.createHmac('sha256', DOC_SECRET).update(payload).digest('hex').slice(0, 16);
}

function verifySig(docType, docId, sig) {
  if (!sig || typeof sig !== 'string') return false;
  const expected = signDoc(docType, docId);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(sig.trim(), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function buildVerifyPath(docType, docId) {
  const t = String(docType).toLowerCase();
  const i = String(docId);
  const s = signDoc(t, i);
  return `/doc?t=${encodeURIComponent(t)}&i=${encodeURIComponent(i)}&s=${encodeURIComponent(s)}`;
}

// GET /api/doc-verify/sign?type=...&id=... (authenticated)
exports.getSignUrl = async (req, res) => {
  try {
    const docType = String(req.query.type || '').toLowerCase();
    const docId = String(req.query.id || '').trim();
    if (!SUPPORTED_TYPES.includes(docType) || !docId) {
      return res.status(400).json({ error: 'Valid document type and id are required.' });
    }
    const sig = signDoc(docType, docId);
    res.json({
      type: docType,
      id: docId,
      sig,
      verify_path: buildVerifyPath(docType, docId),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// GET /api/doc-verify/:type/:id?sig=... (public verification endpoint)
exports.verifyAndFetchDocument = async (req, res) => {
  try {
    const docType = String(req.params.type || '').toLowerCase();
    const docId = String(req.params.id || '').trim();
    const sig = String(req.query.sig || req.query.s || '').trim();

    if (!SUPPORTED_TYPES.includes(docType) || !docId) {
      return res.status(400).json({ error: 'Invalid document reference.' });
    }

    const [{ data: company }] = await Promise.all([
      supabase.from('company_settings').select('*').limit(1).maybeSingle(),
    ]);

    if (docType === 'quotation') {
      const { data: quote, error } = await supabase
        .from('quotations')
        .select('*, organizations(*), quotation_items(*), branches(id, name, code, address, contact_number, email)')
        .eq('id', docId)
        .maybeSingle();
      if (error || !quote) return res.status(404).json({ error: 'Quotation not found.' });

      const shareToken = quote.metrics_summary?.share_token;
      const valid = verifySig(docType, docId, sig) || (shareToken && sig === String(shareToken));
      if (!valid) return res.status(403).json({ error: 'Invalid or expired document verification signature.' });

      return res.json({
        verified: true,
        doc_type: 'quotation',
        doc_no: quote.quotation_no,
        doc_date: quote.quotation_date || quote.created_at,
        status: quote.status || 'Draft',
        company: company || {},
        document: quote,
        items: quote.quotation_items || [],
      });
    }

    if (!verifySig(docType, docId, sig)) {
      return res.status(403).json({ error: 'Invalid or expired document verification signature.' });
    }

    if (docType === 'proforma' || docType === 'invoice') {
      let { data: inv, error } = await supabase
        .from('invoices')
        .select('*, invoice_items(*), organizations(*), orders(id, order_no, quotations(id, quotation_no, organizations(*)))')
        .eq('id', docId)
        .maybeSingle();

      // Fallback for quote-derived proformas whose docId is the quotation ID
      if ((!inv || error) && docType === 'proforma') {
        const { data: quoteFallback } = await supabase
          .from('quotations')
          .select('*, organizations(*), quotation_items(*), branches(id, name, code, address, contact_number, email)')
          .eq('id', docId)
          .maybeSingle();
        if (quoteFallback) {
          return res.json({
            verified: true,
            doc_type: 'proforma',
            doc_no: quoteFallback.proforma_no || quoteFallback.quotation_no,
            doc_date: quoteFallback.quotation_date || quoteFallback.created_at,
            status: quoteFallback.status || 'Proforma',
            company: company || {},
            document: quoteFallback,
            items: quoteFallback.quotation_items || [],
          });
        }
      }

      if (error || !inv) return res.status(404).json({ error: 'Invoice document not found.' });

      let fromBranch = null;
      let toBranch = null;
      if (inv.is_stock_transfer || inv.sale_type === 'stock_transfer' || inv.from_branch_id || inv.to_branch_id) {
        const branchIds = [inv.from_branch_id, inv.to_branch_id].filter(Boolean);
        if (branchIds.length > 0) {
          const { data: bRows } = await supabase
            .from('branches')
            .select('id, name, code, address, contact_number, email')
            .in('id', branchIds);
          const bMap = new Map((bRows || []).map((b) => [Number(b.id), b]));
          if (inv.from_branch_id) fromBranch = bMap.get(Number(inv.from_branch_id)) || null;
          if (inv.to_branch_id) toBranch = bMap.get(Number(inv.to_branch_id)) || null;
        }
      }

      const resolvedType = inv.sale_type === 'proforma' ? 'proforma' : 'invoice';
      return res.json({
        verified: true,
        doc_type: resolvedType,
        doc_no: inv.invoice_number || inv.invoice_no,
        doc_date: inv.invoice_date || inv.created_at,
        status: inv.status || (resolvedType === 'proforma' ? 'Active PI' : 'Unpaid'),
        company: company || {},
        document: {
          ...inv,
          from_branch: fromBranch,
          to_branch: toBranch,
          order_no: inv.orders?.order_no || null,
        },
        items: inv.invoice_items || [],
      });
    }

    if (docType === 'challan') {
      const { data: dc, error } = await supabase
        .from('delivery_challans')
        .select('*, orders(*, branches(id, name, code, address, contact_number, email), quotations(quotation_no, organizations(*)))')
        .eq('id', docId)
        .maybeSingle();
      if (error || !dc) return res.status(404).json({ error: 'Delivery Challan not found.' });

      let items = [];
      if (dc.orders?.quotation_id) {
        const { data: qItems } = await supabase
          .from('quotation_items')
          .select('*')
          .eq('quotation_id', dc.orders.quotation_id);
        items = (qItems || []).map((it) => {
          const { unit_price, total_price, ...noPrice } = it;
          return noPrice;
        });
      }

      return res.json({
        verified: true,
        doc_type: 'challan',
        doc_no: dc.challan_no,
        doc_date: dc.dispatch_date || dc.created_at,
        status: dc.status || 'Dispatched',
        company: company || {},
        document: dc,
        items,
      });
    }

    if (docType === 'jobcard') {
      const { data: jc, error } = await supabase
        .from('job_cards')
        .select('*, products(id, name, art_number), orders(id, order_no, delivery_date, quotations(quotation_no, organizations(name, address, contact_number)))')
        .eq('id', docId)
        .maybeSingle();
      if (error || !jc) return res.status(404).json({ error: 'Job Card not found.' });

      return res.json({
        verified: true,
        doc_type: 'jobcard',
        doc_no: jc.job_card_no || `JC-${jc.id}`,
        doc_date: jc.created_at,
        status: jc.status || 'Pending',
        company: company || {},
        document: jc,
        items: [],
      });
    }

    res.status(400).json({ error: 'Unsupported document type.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.signDoc = signDoc;
exports.verifySig = verifySig;
exports.buildVerifyPath = buildVerifyPath;
