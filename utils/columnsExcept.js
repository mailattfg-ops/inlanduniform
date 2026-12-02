// Column lists for "every column except these", so list endpoints can skip heavy
// columns (embedded images, stored PDF HTML) inside the database instead of
// shipping them over the network.
//
// - KNOWN holds each table's columns as of 2 Dec 2026, so no request waits on a lookup.
// - On first use, a background refresh reads the live column names from the
//   Supabase API description and replaces KNOWN, so columns added later are
//   picked up without editing this file.
// - If a select still fails (e.g. a column was dropped), callers retry with '*'
//   and strip the excluded keys with omitKeys, so the response shape never changes.
const KNOWN = {
  products: 'id,name,art_number,product_type_id,gender,measurements,materials,base_price,retail_sam_value,created_at,updated_at,base_size,fit,other_sizes,other_fits,measurement_type,class_fabric_consumption,remarks,images,sam_value,design_number_id,product_type,category,is_active,attachment_fabric1,attachment_fabric2,allowance,item_id,specification_id,is_dual_measurement,size_matrix,hsn_code',
  fabrics: 'id,code,name,brand_name,brand_type,quality,shade,width,quantity,low_stock_threshold,unit_price,garment_category,description,image,images,vendors,created_at,updated_at,meters,sam_value,latest_sam,hsn_code',
  trims: 'id,category_id,code,name,type,uom,description,unit_price,quantity,low_stock_threshold,images,vendors,created_at,updated_at',
  quotations: 'id,quotation_no,title,organization_id,lead_id,branch_id,created_by,status,total_amount,final_quote_value,tax_percent,notes,created_at,updated_at,pdf_html,group_design_number_id,estimated_expenses,total_estimated_time,production_days_estimate,expected_delivery_date,profit_margin_percent,metrics_summary,payment_status,paid_amount',
};
const live = {};
let refreshStarted = false;

function refreshInBackground() {
  if (refreshStarted || typeof fetch !== 'function' || !process.env.SUPABASE_URL) return;
  refreshStarted = true;
  const key = process.env.SUPABASE_KEY;
  fetch(`${process.env.SUPABASE_URL}/rest/v1/`, {
    headers: { apikey: key, Authorization: `Bearer ${key}`, Accept: 'application/openapi+json' },
  })
    .then((r) => (r.ok ? r.json() : null))
    .then((spec) => {
      const defs = spec && spec.definitions;
      if (!defs) return;
      for (const t of Object.keys(KNOWN)) {
        const props = defs[t] && defs[t].properties;
        if (props) live[t] = Object.keys(props);
      }
    })
    .catch(() => { refreshStarted = false; }); // try again on a later request
}

function columnsExcept(table, exclude) {
  refreshInBackground();
  const all = live[table] || (KNOWN[table] ? KNOWN[table].split(',') : null);
  if (!all) return '*';
  return all.filter((c) => !exclude.includes(c)).join(',');
}

function omitKeys(rows, keys) {
  return (rows || []).map((r) => {
    if (!r || typeof r !== 'object') return r;
    const o = { ...r };
    for (const k of keys) delete o[k];
    return o;
  });
}

// Missing/unknown column errors from PostgREST or Postgres
function isColumnError(err) {
  return !!err && (err.code === '42703' || err.code === 'PGRST204' || /column/i.test(err.message || ''));
}

module.exports = { columnsExcept, omitKeys, isColumnError };
