const supabase = require("../config/supabase");

// Fallback seed list in case table is querying before migration is executed
const DEFAULT_HSN_SEEDS = [
  { id: 1, hsn_code: '6203', tax_percentage: 5.0, description: "Men's or boys' trousers, suits, jackets, blazers, and shorts", is_active: true },
  { id: 2, hsn_code: '6204', tax_percentage: 5.0, description: "Women's or girls' suits, jackets, dresses, skirts, trousers", is_active: true },
  { id: 3, hsn_code: '6205', tax_percentage: 5.0, description: "Men's or boys' shirts of cotton or blended fabrics", is_active: true },
  { id: 4, hsn_code: '6206', tax_percentage: 5.0, description: "Women's or girls' blouses, shirts and shirt-blouses", is_active: true },
  { id: 5, hsn_code: '5208', tax_percentage: 5.0, description: "Woven fabrics of cotton (containing 85% or more cotton)", is_active: true },
  { id: 6, hsn_code: '5407', tax_percentage: 5.0, description: "Woven fabrics of synthetic filament yarn", is_active: true },
  { id: 7, hsn_code: '5512', tax_percentage: 5.0, description: "Woven fabrics of synthetic staple fibres", is_active: true },
  { id: 8, hsn_code: '6217', tax_percentage: 12.0, description: "Clothing accessories: ties, bow ties, cravats, epaulettes, badges", is_active: true },
  { id: 9, hsn_code: '5401', tax_percentage: 12.0, description: "Sewing thread of man-made filaments or staple fibres", is_active: true },
  { id: 10, hsn_code: '9606', tax_percentage: 18.0, description: "Buttons, press-fasteners, snap-fasteners and button moulds", is_active: true },
  { id: 11, hsn_code: '9988', tax_percentage: 18.0, description: "Manufacturing & tailoring job work services", is_active: true },
];

/**
 * List all HSN master codes with optional search query
 */
exports.listHsn = async (req, res) => {
  try {
    const { search, active_only } = req.query;

    let query = supabase
      .from("hsn_masters")
      .select("*")
      .order("hsn_code", { ascending: true });

    if (active_only === 'true' || active_only === true) {
      query = query.eq("is_active", true);
    }

    if (search && String(search).trim()) {
      const term = String(search).trim();
      query = query.or(`hsn_code.ilike.%${term}%,description.ilike.%${term}%`);
    }

    const { data, error } = await query;

    if (error) {
      console.warn("hsn_masters query error, returning fallback seeds:", error.message);
      let filtered = DEFAULT_HSN_SEEDS;
      if (search && String(search).trim()) {
        const t = String(search).trim().toLowerCase();
        filtered = filtered.filter(
          item => item.hsn_code.toLowerCase().includes(t) || item.description.toLowerCase().includes(t)
        );
      }
      return res.json(filtered);
    }

    // If table exists but is empty, return seed list
    if (!data || data.length === 0) {
      return res.json(DEFAULT_HSN_SEEDS);
    }

    return res.json(data);
  } catch (err) {
    console.error("listHsn caught exception:", err);
    return res.json(DEFAULT_HSN_SEEDS);
  }
};

/**
 * Create a new HSN master code entry
 */
exports.createHsn = async (req, res) => {
  try {
    const { hsn_code, tax_percentage, description, is_active } = req.body;

    if (!hsn_code || !String(hsn_code).trim()) {
      return res.status(400).json({ error: "HSN code is required" });
    }
    if (tax_percentage === undefined || tax_percentage === null || isNaN(Number(tax_percentage))) {
      return res.status(400).json({ error: "Valid tax percentage is required" });
    }
    if (!description || !String(description).trim()) {
      return res.status(400).json({ error: "Description is required" });
    }

    const cleanCode = String(hsn_code).trim();
    const cleanTax = parseFloat(Number(tax_percentage).toFixed(2));
    const cleanDesc = String(description).trim();

    const { data, error } = await supabase
      .from("hsn_masters")
      .insert([
        {
          hsn_code: cleanCode,
          tax_percentage: cleanTax,
          description: cleanDesc,
          is_active: is_active !== undefined ? Boolean(is_active) : true,
          updated_at: new Date().toISOString()
        }
      ])
      .select()
      .single();

    if (error) {
      if (error.code === '23505') {
        return res.status(409).json({ error: `HSN Code '${cleanCode}' already exists.` });
      }
      return res.status(400).json({ error: error.message });
    }

    return res.status(201).json(data);
  } catch (err) {
    console.error("createHsn caught exception:", err);
    return res.status(500).json({ error: err.message });
  }
};

/**
 * Update an existing HSN master code entry
 */
exports.updateHsn = async (req, res) => {
  try {
    const { id } = req.params;
    const { hsn_code, tax_percentage, description, is_active } = req.body;

    const updates = { updated_at: new Date().toISOString() };
    if (hsn_code !== undefined) updates.hsn_code = String(hsn_code).trim();
    if (tax_percentage !== undefined) updates.tax_percentage = parseFloat(Number(tax_percentage).toFixed(2));
    if (description !== undefined) updates.description = String(description).trim();
    if (is_active !== undefined) updates.is_active = Boolean(is_active);

    const { data, error } = await supabase
      .from("hsn_masters")
      .update(updates)
      .eq("id", id)
      .select()
      .single();

    if (error) {
      return res.status(400).json({ error: error.message });
    }

    return res.json(data);
  } catch (err) {
    console.error("updateHsn caught exception:", err);
    return res.status(500).json({ error: err.message });
  }
};

/**
 * Delete an HSN master code entry
 */
exports.deleteHsn = async (req, res) => {
  try {
    const { id } = req.params;

    const { error } = await supabase
      .from("hsn_masters")
      .delete()
      .eq("id", id);

    if (error) {
      return res.status(400).json({ error: error.message });
    }

    return res.json({ success: true, message: "HSN code deleted successfully" });
  } catch (err) {
    console.error("deleteHsn caught exception:", err);
    return res.status(500).json({ error: err.message });
  }
};
