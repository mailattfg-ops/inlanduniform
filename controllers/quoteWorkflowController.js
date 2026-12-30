// Quotation approval workflow after the BM step:
//   BM Approved --Send to Customer (email / WhatsApp / handed over)--> Pending Customer Approval
// A not-approved draft can be shared with the customer at any earlier status (watermarked, status unchanged).
const supabase = require('../config/supabase');
const { toSafeInt } = require('../utils/sanitize');
const { canSeeQuote } = require('../utils/ownScope');

// Statuses before the quote is cleared for the customer (shared copies carry a NOT APPROVED watermark)
const PRE_APPROVAL_STATUSES = ['Draft', 'Pending Branch Approval'];
const FINAL_SEND_STATUSES = ['BM Approved', 'Pending Customer Approval'];

async function loadQuote(id) {
  const { data, error } = await supabase
    .from('quotations')
    .select('id, quotation_no, status, organization_id, branch_id, metrics_summary')
    .eq('id', id)
    .maybeSingle();
  if (error) throw error;
  return data;
}

async function audit(req, quote, action, details = {}) {
  try {
    await supabase.from('record_activity_logs').insert([{
      entity_type: 'Quotation',
      entity_id: quote.id,
      action,
      performed_by: toSafeInt(req.user?.id),
      performed_by_name: req.user?.fullName || req.user?.email || null,
      details: { quotation_no: quote.quotation_no, ...details },
      created_at: new Date().toISOString(),
    }]);
  } catch (e) {
    console.warn(`[quoteWorkflow] audit ${action} failed:`, e.message);
  }
}

async function setStatus(quote, status, metricsPatch) {
  const { data, error } = await supabase
    .from('quotations')
    .update({ status, metrics_summary: { ...(quote.metrics_summary || {}), ...metricsPatch }, updated_at: new Date().toISOString() })
    .eq('id', quote.id)
    .select('id, quotation_no, status, metrics_summary')
    .single();
  if (error) throw error;
  return data;
}

const who = (req) => ({ id: req.user?.id || null, name: req.user?.fullName || req.user?.email || null });

// PUT /quotations/:id/mark-sent  { channel: 'whatsapp' | 'manual', draft?: boolean, note? }
// Final send (BM Approved) -> Pending Customer Approval. Draft share: logged only, status unchanged.
exports.markSent = async (req, res) => {
  try {
    const { channel, draft, note } = req.body || {};
    if (!['whatsapp', 'manual'].includes(channel)) return res.status(400).json({ error: 'channel must be whatsapp or manual.' });
    const quote = await loadQuote(req.params.id);
    if (!quote) return res.status(404).json({ error: 'Quotation not found.' });
    if (!(await canSeeQuote(req, quote))) return res.status(403).json({ error: 'Access Denied: this quotation is not yours.' });

    const now = new Date().toISOString();
    const by = who(req);
    const ms = quote.metrics_summary || {};
    const entry = { type: draft ? 'draft' : 'proposal', channel, note: note || null, sent_at: now, sent_by: by.id, sent_by_name: by.name };

    if (draft) {
      if (!PRE_APPROVAL_STATUSES.includes(quote.status)) {
        return res.status(400).json({ error: 'This quotation is already approved; use Send to Customer instead.' });
      }
      const updated = await setStatus(quote, quote.status, { draft_shares: [...(ms.draft_shares || []), entry] });
      await audit(req, quote, 'DRAFT_SHARED_WITH_CUSTOMER', { channel });
      return res.json({ success: true, message: 'Draft share recorded (not approved).', quotation: updated });
    }

    if (!FINAL_SEND_STATUSES.includes(quote.status)) {
      return res.status(400).json({ error: `Only BM-approved quotations can be sent to the customer (status: ${quote.status || 'Draft'}).` });
    }
    const nextStatus = quote.status === 'BM Approved' ? 'Pending Customer Approval' : quote.status;
    const updated = await setStatus(quote, nextStatus, {
      sent_to_customer: true, sent_to_customer_at: ms.sent_to_customer_at || now, sent_to_customer_by_name: ms.sent_to_customer_by_name || by.name,
      customer_sends: [...(ms.customer_sends || []), entry],
    });
    await audit(req, quote, 'SENT_TO_CUSTOMER', { channel, status: nextStatus });
    try {
      let leadQ = supabase.from('leads').select('id, remarks').order('id', { ascending: false }).limit(5);
      if (quote.lead_id) leadQ = leadQ.eq('id', quote.lead_id);
      else if (quote.organization_id) leadQ = leadQ.eq('organization_id', quote.organization_id);
      const { data: matchedLeads } = (quote.lead_id || quote.organization_id) ? await leadQ : { data: [] };
      const dateStr = new Date().toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
      const timeStr = new Date().toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
      const channelLabel = channel === 'manual' ? 'Handed Over to Customer' : 'Sent via WhatsApp';
      for (const ml of matchedLeads || []) {
        const curRemarks = Array.isArray(ml.remarks) ? [...ml.remarks] : [];
        curRemarks.push({
          date: dateStr,
          time: timeStr,
          text: `Proposal ${channelLabel}: Quotation #${quote.quotation_no || quote.id}${note ? ` (${note})` : ''}.`,
          stage: 'Quotations',
          response_type: 'positive',
          author: {
            name: by.name || 'Sales Representative',
            designation: req.user?.designation || req.user?.role || 'Staff',
            department: req.user?.department || 'Sales & Marketing',
          },
        });
        await supabase.from('leads').update({ remarks: curRemarks, updated_at: now }).eq('id', ml.id);
      }
    } catch (remErr) {
      console.warn('[markSent] Lead remark warning:', remErr.message);
    }
    res.json({ success: true, message: channel === 'manual' ? 'Marked as handed to the customer.' : 'Marked as sent on WhatsApp.', quotation: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

module.exports.PRE_APPROVAL_STATUSES = PRE_APPROVAL_STATUSES;
module.exports.FINAL_SEND_STATUSES = FINAL_SEND_STATUSES;
