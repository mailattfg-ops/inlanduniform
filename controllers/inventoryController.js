const supabase = require("../config/supabase");
const { columnsExcept, omitKeys, isColumnError } = require("../utils/columnsExcept");
const { generateNextDocumentNumber } = require("../utils/documentNumberGenerator");

const createInventoryHandler = (tableName) => {
  return {
    list: async (req, res) => {
      try {
        const { data, error } = await supabase
          .from(tableName)
          .select("*")
          .order("code", { ascending: true });
        if (error) throw error;
        res.json(data);
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    },
    create: async (req, res) => {
      const { code, name } = req.body;
      try {
        const { data, error } = await supabase
          .from(tableName)
          .insert([{ code, name }])
          .select()
          .single();
        if (error) throw error;
        res.json(data);
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    },
    update: async (req, res) => {
      const { id } = req.params;
      const { code, name } = req.body;
      try {
        const { data, error } = await supabase
          .from(tableName)
          .update({ code, name })
          .eq("id", id)
          .select()
          .single();
        if (error) throw error;
        res.json(data);
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    },
    delete: async (req, res) => {
      const { id } = req.params;
      try {
        const { error } = await supabase.from(tableName).delete().eq("id", id);
        if (error) throw error;
        res.json({ success: true });
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    },
  };
};

// Helper to generate the next fabric code (FAB-0001, FAB-0002, etc.)
async function generateNextFabricCodeLocal() {
  try {
    const { data, error } = await supabase
      .from("fabrics")
      .select("code")
      .not("code", "is", null);

    if (error) {
      console.error("Error fetching fabrics codes:", error.message);
      return "FAB-0001";
    }

    let maxNum = 0;
    if (data && data.length > 0) {
      data.forEach((item) => {
        const c = item.code;
        if (c && c.startsWith("FAB-")) {
          const numPart = c.substring(4);
          const num = parseInt(numPart, 10);
          if (!isNaN(num) && num > maxNum) {
            maxNum = num;
          }
        }
      });
    }

    const nextNum = maxNum + 1;
    const padded = String(nextNum).padStart(4, "0");
    return `FAB-${padded}`;
  } catch (err) {
    console.error("Exception in generateNextFabricCodeLocal:", err.message);
    return "FAB-0001";
  }
}

// Fabrics get a dedicated handler with extra fields (brand_name, quantity, shade, width, latest_sam, vendors, images)
exports.fabrics = {
  list: async (req, res) => {
    try {
      // ?lite=1 leaves out the embedded pictures, for pages that only need fabric details
      const lite = req.query.lite === "1" || req.query.lite === "true";
      const EXCLUDE = lite ? ["image", "images"] : [];
      const run = (cols) => supabase.from("fabrics").select(cols).order("code", { ascending: true });
      let r = await run(lite ? columnsExcept("fabrics", EXCLUDE) : "*");
      if (r.error && lite && isColumnError(r.error)) r = await run("*");
      if (r.error) throw r.error;
      res.json(lite ? omitKeys(r.data, EXCLUDE) : r.data);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  },
  create: async (req, res) => {
    const {
      code,
      name,
      brand_name,
      quantity,
      shade,
      width,
      description,
      brand_type,
      quality,
      image,
      images,
      latest_sam,
      vendors,
      garment_category,
      hsn_code,
    } = req.body;
    try {
      let finalCode = code;
      if (!finalCode || finalCode.trim() === "") {
        finalCode = await generateNextFabricCodeLocal();
      }

      // Standard fabric format: Brand Quality Shade /width
      let finalName = name;
      const bqs = [brand_name, quality, shade]
        .map((s) => (s || "").toString().trim())
        .filter(Boolean)
        .join(" ");
      let standardName = bqs;
      if (width && width.toString().trim()) {
        const w = width.toString().trim();
        const widthStr = w.endsWith('"') ? w : `${w}"`;
        standardName = standardName ? `${standardName} /${widthStr}` : `/${widthStr}`;
      }
      if (standardName) {
        finalName = standardName;
      } else if (!finalName || finalName.trim() === "") {
        finalName = finalCode || "Unnamed Fabric";
      }

      const { data, error } = await supabase
        .from("fabrics")
        .insert([
          {
            code: finalCode,
            name: finalName,
            brand_name: brand_name || null,
            quantity: quantity || 0,
            shade: shade || null,
            width: width || null,
            description: description || null,
            brand_type: brand_type || null,
            quality: quality || null,
            image: image || null,
            images: images || [],
            latest_sam:
              latest_sam !== undefined &&
                latest_sam !== null &&
                latest_sam !== ""
                ? parseFloat(latest_sam)
                : 0,
            vendors: vendors || [],
            garment_category: garment_category || null,
            hsn_code: hsn_code || null,
          },
        ])
        .select()
        .single();
      if (error) throw error;
      res.json(data);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  },
  update: async (req, res) => {
    const { id } = req.params;
    const {
      code,
      name,
      brand_name,
      quantity,
      shade,
      width,
      description,
      brand_type,
      quality,
      image,
      images,
      latest_sam,
      vendors,
      garment_category,
      hsn_code,
    } = req.body;
    try {
      // Standard fabric format: Brand Quality Shade /width
      let finalName = name;
      const bqs = [brand_name, quality, shade]
        .map((s) => (s || "").toString().trim())
        .filter(Boolean)
        .join(" ");
      let standardName = bqs;
      if (width && width.toString().trim()) {
        const w = width.toString().trim();
        const widthStr = w.endsWith('"') ? w : `${w}"`;
        standardName = standardName ? `${standardName} /${widthStr}` : `/${widthStr}`;
      }
      if (standardName) {
        finalName = standardName;
      }

      const { data, error } = await supabase
        .from("fabrics")
        .update({
          code,
          name: finalName,
          brand_name: brand_name || null,
          ...(quantity !== undefined && quantity !== null && quantity !== "" ? { quantity: parseFloat(quantity) || 0 } : {}),
          shade: shade || null,
          width: width || null,
          description: description || null,
          brand_type: brand_type || null,
          quality: quality || null,
          image: image || null,
          images: images || [],
          latest_sam:
            latest_sam !== undefined && latest_sam !== null && latest_sam !== ""
              ? parseFloat(latest_sam)
              : 0,
          vendors: vendors || [],
          garment_category: garment_category || null,
          ...(hsn_code !== undefined ? { hsn_code: hsn_code || null } : {}),
        })
        .eq("id", id)
        .select()
        .single();
      if (error) throw error;
      res.json(data);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  },
  delete: async (req, res) => {
    const { id } = req.params;
    try {
      const { error } = await supabase.from("fabrics").delete().eq("id", id);
      if (error) throw error;
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  },
};
// Helper to generate the next button code (BTN-0001, BTN-0002, etc.)
async function generateNextButtonCodeLocal() {
  try {
    const { data, error } = await supabase
      .from("buttons")
      .select("code")
      .not("code", "is", null);

    if (error) {
      console.error("Error fetching buttons codes:", error.message);
      return "BTN-0001";
    }

    let maxNum = 0;
    if (data && data.length > 0) {
      data.forEach((item) => {
        const c = item.code;
        if (c && c.startsWith("BTN-")) {
          const numPart = c.substring(4);
          const num = parseInt(numPart, 10);
          if (!isNaN(num) && num > maxNum) {
            maxNum = num;
          }
        }
      });
    }

    const nextNum = maxNum + 1;
    const padded = String(nextNum).padStart(4, "0");
    return `BTN-${padded}`;
  } catch (err) {
    console.error("Exception in generateNextButtonCodeLocal:", err.message);
    return "BTN-0001";
  }
}

exports.buttons = {
  list: async (req, res) => {
    try {
      const { data, error } = await supabase
        .from("buttons")
        .select("*")
        .order("code", { ascending: true });
      if (!error && data && data.length > 0) {
        return res.json(data);
      }
      // Fallback to trims table for Button category
      const { data: trimButtons, error: trimError } = await supabase
        .from("trims")
        .select("*, trim_categories(name)");
      if (!trimError && trimButtons && trimButtons.length > 0) {
        const filtered = trimButtons.filter(t =>
          (t.trim_categories?.name || '').toLowerCase() === 'button' ||
          (t.name || '').toLowerCase().includes('button')
        );
        return res.json(filtered.length > 0 ? filtered : trimButtons);
      }
      res.json([]);
    } catch (err) {
      console.warn('[InventoryController] buttons.list error, returning empty list:', err.message);
      res.json([]);
    }
  },
  create: async (req, res) => {
    const {
      code,
      name,
      description,
      unit_price,
      quantity,
      low_stock_threshold,
      images,
      vendors,
    } = req.body;
    try {
      let finalCode = code;
      if (!finalCode || finalCode.trim() === "") {
        finalCode = await generateNextButtonCodeLocal();
      }

      const { data, error } = await supabase
        .from("buttons")
        .insert([
          {
            code: finalCode,
            name,
            description: description || null,
            unit_price:
              unit_price !== undefined &&
                unit_price !== "" &&
                unit_price !== null
                ? parseFloat(unit_price)
                : null,
            quantity:
              quantity !== undefined && quantity !== "" && quantity !== null
                ? parseFloat(quantity)
                : 0,
            low_stock_threshold:
              low_stock_threshold !== undefined &&
                low_stock_threshold !== "" &&
                low_stock_threshold !== null
                ? parseFloat(low_stock_threshold)
                : 10,
            images: images || [],
            vendors: vendors || [],
          },
        ])
        .select()
        .single();
      if (error) throw error;
      res.json(data);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  },
  update: async (req, res) => {
    const { id } = req.params;
    const {
      code,
      name,
      description,
      unit_price,
      quantity,
      low_stock_threshold,
      images,
      vendors,
    } = req.body;
    try {
      const { data, error } = await supabase
        .from("buttons")
        .update({
          code,
          name,
          description: description || null,
          unit_price:
            unit_price !== undefined && unit_price !== "" && unit_price !== null
              ? parseFloat(unit_price)
              : null,
          quantity:
            quantity !== undefined && quantity !== "" && quantity !== null
              ? parseFloat(quantity)
              : 0,
          low_stock_threshold:
            low_stock_threshold !== undefined &&
              low_stock_threshold !== "" &&
              low_stock_threshold !== null
              ? parseFloat(low_stock_threshold)
              : 10,
          images: images || [],
          vendors: vendors || [],
        })
        .eq("id", id)
        .select()
        .single();
      if (error) throw error;
      res.json(data);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  },
  delete: async (req, res) => {
    const { id } = req.params;
    try {
      const { error } = await supabase.from("buttons").delete().eq("id", id);
      if (error) throw error;
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  },
};

// Helper to generate the next thread code (THR-0001, THR-0002, etc.)
async function generateNextThreadCodeLocal() {
  try {
    const { data, error } = await supabase
      .from("threads")
      .select("code")
      .not("code", "is", null);

    if (error) {
      console.error("Error fetching threads codes:", error.message);
      return "THR-0001";
    }

    let maxNum = 0;
    if (data && data.length > 0) {
      data.forEach((item) => {
        const c = item.code;
        if (c && c.startsWith("THR-")) {
          const numPart = c.substring(4);
          const num = parseInt(numPart, 10);
          if (!isNaN(num) && num > maxNum) {
            maxNum = num;
          }
        }
      });
    }

    const nextNum = maxNum + 1;
    const padded = String(nextNum).padStart(4, "0");
    return `THR-${padded}`;
  } catch (err) {
    console.error("Exception in generateNextThreadCodeLocal:", err.message);
    return "THR-0001";
  }
}

exports.threads = {
  list: async (req, res) => {
    try {
      const { data, error } = await supabase
        .from("threads")
        .select("*")
        .order("code", { ascending: true });
      if (!error && data && data.length > 0) {
        return res.json(data.map(t => ({
          ...t,
          uom: t.uom || 'Cones'
        })));
      }
      // Fallback to trims table for Thread category
      const { data: trimThreads, error: trimError } = await supabase
        .from("trims")
        .select("*, trim_categories(name, default_uom)");
      if (!trimError && trimThreads && trimThreads.length > 0) {
        const filtered = trimThreads.filter(t =>
          (t.trim_categories?.name || '').toLowerCase() === 'thread' ||
          (t.name || '').toLowerCase().includes('thread')
        );
        const listToReturn = filtered.length > 0 ? filtered : trimThreads;
        return res.json(listToReturn.map(t => ({
          ...t,
          uom: t.uom || t.trim_categories?.default_uom || 'Cones'
        })));
      }
      res.json([]);
    } catch (err) {
      console.warn('[InventoryController] threads.list error, returning empty list:', err.message);
      res.json([]);
    }
  },
  create: async (req, res) => {
    const {
      code,
      name,
      type,
      description,
      unit_price,
      quantity,
      low_stock_threshold,
      images,
      vendors,
    } = req.body;
    try {
      let finalCode = code;
      if (!finalCode || finalCode.trim() === "") {
        finalCode = await generateNextThreadCodeLocal();
      }

      const { data, error } = await supabase
        .from("threads")
        .insert([
          {
            code: finalCode,
            name,
            type: type || null,
            description: description || null,
            unit_price:
              unit_price !== undefined &&
                unit_price !== "" &&
                unit_price !== null
                ? parseFloat(unit_price)
                : null,
            quantity:
              quantity !== undefined && quantity !== "" && quantity !== null
                ? parseFloat(quantity)
                : 0,
            low_stock_threshold:
              low_stock_threshold !== undefined &&
                low_stock_threshold !== "" &&
                low_stock_threshold !== null
                ? parseFloat(low_stock_threshold)
                : 10,
            images: images || [],
            vendors: vendors || [],
          },
        ])
        .select()
        .single();
      if (error) throw error;
      res.json(data);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  },
  update: async (req, res) => {
    const { id } = req.params;
    const {
      code,
      name,
      type,
      description,
      unit_price,
      quantity,
      low_stock_threshold,
      images,
      vendors,
    } = req.body;
    try {
      const { data, error } = await supabase
        .from("threads")
        .update({
          code,
          name,
          type: type || null,
          description: description || null,
          unit_price:
            unit_price !== undefined && unit_price !== "" && unit_price !== null
              ? parseFloat(unit_price)
              : null,
          quantity:
            quantity !== undefined && quantity !== "" && quantity !== null
              ? parseFloat(quantity)
              : 0,
          low_stock_threshold:
            low_stock_threshold !== undefined &&
              low_stock_threshold !== "" &&
              low_stock_threshold !== null
              ? parseFloat(low_stock_threshold)
              : 10,
          images: images || [],
          vendors: vendors || [],
        })
        .eq("id", id)
        .select()
        .single();
      if (error) throw error;
      res.json(data);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  },
  delete: async (req, res) => {
    const { id } = req.params;
    try {
      const { error } = await supabase.from("threads").delete().eq("id", id);
      if (error) throw error;
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  },
};
// Helper to generate the next trim code (e.g. ZIP-0001, ELA-0002, etc.)
async function generateNextTrimCodeLocal(prefix = "TRM") {
  try {
    const cleanPrefix = (prefix || "TRM").trim().toUpperCase();
    const { data, error } = await supabase
      .from("trims")
      .select("code")
      .ilike("code", `${cleanPrefix}-%`);

    if (error) {
      console.error("Error fetching trims codes:", error.message);
      return `${cleanPrefix}-0001`;
    }

    let maxNum = 0;
    if (data && data.length > 0) {
      data.forEach((item) => {
        const c = item.code;
        if (c && c.toUpperCase().startsWith(`${cleanPrefix}-`)) {
          const numPart = c.substring(cleanPrefix.length + 1);
          const num = parseInt(numPart, 10);
          if (!isNaN(num) && num > maxNum) {
            maxNum = num;
          }
        }
      });
    }

    const nextNum = maxNum + 1;
    const padded = String(nextNum).padStart(4, "0");
    return `${cleanPrefix}-${padded}`;
  } catch (err) {
    console.error("Exception in generateNextTrimCodeLocal:", err.message);
    return `${(prefix || "TRM").trim().toUpperCase()}-0001`;
  }
}

exports.trimCategories = {
  list: async (req, res) => {
    try {
      const { data, error } = await supabase
        .from("trim_categories")
        .select("*")
        .order("is_system", { ascending: false })
        .order("name", { ascending: true });

      if (error) {
        console.error('❌ [DATABASE ERROR] Table "trim_categories" query failed:');
        console.error('  Code:', error.code, '| Message:', error.message);
        if (error.code === "42P01") {
          console.error('  Hint: Table public.trim_categories does not exist in database.');
          return res.status(404).json({
            error: "SCHEMA_MISSING",
            message: "trim_categories table not created yet.",
          });
        }
        return res.status(500).json({ error: error.message, code: error.code });
      }
      // Live data directly from database! If table is blank, returns []
      res.json(data || []);
    } catch (err) {
      console.error('❌ [DATABASE ERROR] trimCategories.list exception:', err.message);
      res.status(500).json({ error: err.message });
    }
  },
  create: async (req, res) => {
    const { name, code_prefix, default_uom } = req.body;
    try {
      if (!name || !name.trim()) {
        return res
          .status(400)
          .json({ error: "Trim category name is required." });
      }
      const cleanName = name.trim();
      const cleanPrefix = (code_prefix || cleanName.substring(0, 3))
        .trim()
        .toUpperCase();
      const cleanUom = (default_uom || "Pcs").trim();

      const { data, error } = await supabase
        .from("trim_categories")
        .insert([
          {
            name: cleanName,
            code_prefix: cleanPrefix,
            default_uom: cleanUom,
            is_system: false,
          },
        ])
        .select()
        .single();

      if (error) throw error;
      res.json(data);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  },
  update: async (req, res) => {
    const { id } = req.params;
    const { name, code_prefix, default_uom } = req.body;
    try {
      const updates = {};
      if (name !== undefined) updates.name = name.trim();
      if (code_prefix !== undefined)
        updates.code_prefix = code_prefix.trim().toUpperCase();
      if (default_uom !== undefined) updates.default_uom = default_uom.trim();

      const { data, error } = await supabase
        .from("trim_categories")
        .update(updates)
        .eq("id", id)
        .select()
        .single();

      if (error) throw error;
      res.json(data);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  },
  delete: async (req, res) => {
    const { id } = req.params;
    try {
      const { data: cat } = await supabase
        .from("trim_categories")
        .select("is_system, name")
        .eq("id", id)
        .single();

      if (cat && cat.is_system) {
        return res
          .status(400)
          .json({
            error: `Cannot delete default system category "${cat.name}".`,
          });
      }

      const { count } = await supabase
        .from("trims")
        .select("*", { count: "exact", head: true })
        .eq("category_id", id);

      if (count && count > 0) {
        return res
          .status(400)
          .json({
            error: `Cannot delete category because it contains ${count} trim item(s).`,
          });
      }

      const { error } = await supabase
        .from("trim_categories")
        .delete()
        .eq("id", id);

      if (error) throw error;
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  },
};

const DEFAULT_ACCESSORY_CATEGORIES = [
  { id: 'cat-tie', name: 'Tie', code_prefix: 'TIE', is_system: true },
  { id: 'cat-belt', name: 'Belt', code_prefix: 'BLT', is_system: true },
  { id: 'cat-socks', name: 'Socks', code_prefix: 'SCK', is_system: true },
  { id: 'cat-badge', name: 'Badge / Crest', code_prefix: 'BDG', is_system: true },
  { id: 'cat-cap', name: 'Cap / Hat', code_prefix: 'CAP', is_system: true },
  { id: 'cat-lanyard', name: 'Lanyard / ID Card', code_prefix: 'LAN', is_system: true },
  { id: 'cat-scarf', name: 'Scarf / Dupatta', code_prefix: 'SCF', is_system: true },
  { id: 'cat-bottle', name: 'Water Bottle / Lunchbox', code_prefix: 'BOT', is_system: true },
  { id: 'cat-other', name: 'Other Accessory', code_prefix: 'ACC', is_system: true }
];

let inMemoryCustomAccessoryCategories = [];

exports.accessoryCategories = {
  list: async (req, res) => {
    try {
      const { data, error } = await supabase
        .from("accessory_categories")
        .select("*")
        .order("is_system", { ascending: false })
        .order("name", { ascending: true });

      if (!error && Array.isArray(data) && data.length > 0) {
        return res.json(data);
      }

      // Return default list merged with in-memory custom categories
      return res.json([...DEFAULT_ACCESSORY_CATEGORIES, ...inMemoryCustomAccessoryCategories]);
    } catch (err) {
      console.warn("accessoryCategories.list fallback:", err.message);
      return res.json([...DEFAULT_ACCESSORY_CATEGORIES, ...inMemoryCustomAccessoryCategories]);
    }
  },
  create: async (req, res) => {
    const { name, code_prefix } = req.body;
    try {
      if (!name || !name.trim()) {
        return res.status(400).json({ error: "Accessory category name is required." });
      }
      const cleanName = name.trim();
      const cleanPrefix = (code_prefix || cleanName.substring(0, 3)).trim().toUpperCase();

      // Try database insert first
      try {
        const { data, error } = await supabase
          .from("accessory_categories")
          .insert([
            {
              name: cleanName,
              code_prefix: cleanPrefix,
              is_system: false,
            },
          ])
          .select()
          .single();

        if (!error && data) {
          return res.json(data);
        }
      } catch (dbErr) {
        // Table not present yet, fallback
      }

      const newCategory = {
        id: `cat-${Date.now()}`,
        name: cleanName,
        code_prefix: cleanPrefix,
        is_system: false,
        created_at: new Date().toISOString()
      };
      inMemoryCustomAccessoryCategories.push(newCategory);
      return res.json(newCategory);
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  },
  update: async (req, res) => {
    const { id } = req.params;
    const { name, code_prefix } = req.body;
    try {
      const cleanName = name?.trim();
      const cleanPrefix = code_prefix?.trim()?.toUpperCase();

      try {
        const { data, error } = await supabase
          .from("accessory_categories")
          .update({
            ...(cleanName ? { name: cleanName } : {}),
            ...(cleanPrefix ? { code_prefix: cleanPrefix } : {})
          })
          .eq("id", id)
          .select()
          .single();

        if (!error && data) {
          return res.json(data);
        }
      } catch (dbErr) {
        // Fallback
      }

      // Check in-memory custom categories
      const inMemIndex = inMemoryCustomAccessoryCategories.findIndex(c => String(c.id) === String(id));
      if (inMemIndex >= 0) {
        if (cleanName) inMemoryCustomAccessoryCategories[inMemIndex].name = cleanName;
        if (cleanPrefix) inMemoryCustomAccessoryCategories[inMemIndex].code_prefix = cleanPrefix;
        return res.json(inMemoryCustomAccessoryCategories[inMemIndex]);
      }

      // Check default categories
      const defIndex = DEFAULT_ACCESSORY_CATEGORIES.findIndex(c => String(c.id) === String(id));
      if (defIndex >= 0) {
        if (cleanName) DEFAULT_ACCESSORY_CATEGORIES[defIndex].name = cleanName;
        if (cleanPrefix) DEFAULT_ACCESSORY_CATEGORIES[defIndex].code_prefix = cleanPrefix;
        return res.json(DEFAULT_ACCESSORY_CATEGORIES[defIndex]);
      }

      return res.status(404).json({ error: "Category not found" });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  },
  delete: async (req, res) => {
    const { id } = req.params;
    try {
      try {
        const { error } = await supabase
          .from("accessory_categories")
          .delete()
          .eq("id", id);

        if (!error) return res.json({ success: true });
      } catch (dbErr) {
        // Fallback
      }

      inMemoryCustomAccessoryCategories = inMemoryCustomAccessoryCategories.filter(
        c => String(c.id) !== String(id)
      );
      return res.json({ success: true });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }
};

function parseTrimMetadata(item) {
  if (!item) return item;
  let brand_name = item.brand_name || '';
  let specification = item.specification || '';
  let color = item.color || '';
  let shade_no = item.shade_no || '';
  let size = item.size || '';
  let size_uom = item.size_uom || '';
  let desc = item.description || '';

  if (desc) {
    const jsonMatch = desc.match(/<!--TRIM_META:(\{.*?\})-->/);
    if (jsonMatch) {
      try {
        const meta = JSON.parse(jsonMatch[1]);
        if (!brand_name && meta.brand_name) brand_name = meta.brand_name;
        if (!specification && meta.specification) specification = meta.specification;
        if (!color && meta.color) color = meta.color;
        if (!shade_no && meta.shade_no) shade_no = meta.shade_no;
        if (!size && meta.size) size = meta.size;
        if (!size_uom && meta.size_uom) size_uom = meta.size_uom;
        desc = desc.replace(/<!--TRIM_META:\{.*?\}-->/, '').trim();
      } catch (e) { }
    } else {
      const bMatch = desc.match(/\[Brand:\s*([^\]]+)\]/i);
      if (bMatch && !brand_name) brand_name = bMatch[1].trim();
      const sMatch = desc.match(/\[(?:Spec|Specification):\s*([^\]]+)\]/i);
      if (sMatch && !specification) specification = sMatch[1].trim();
      const cMatch = desc.match(/\[(?:Color|Colour):\s*([^\]]+)\]/i);
      if (cMatch && !color) color = cMatch[1].trim();
      const shMatch = desc.match(/\[Shade(?:\s*No)?:\s*([^\]]+)\]/i);
      if (shMatch && !shade_no) shade_no = shMatch[1].trim();
      const szMatch = desc.match(/\[Size:\s*([^\]]+)\]/i);
      if (szMatch && !size) {
        const szVal = szMatch[1].trim();
        const parts = szVal.split(/\s+/);
        if (parts.length > 1 && isNaN(Number(parts[parts.length - 1]))) {
          size_uom = parts[parts.length - 1];
          size = parts.slice(0, -1).join(' ');
        } else {
          size = szVal;
        }
      }
      desc = desc
        .replace(/\[Brand:\s*[^\]]+\]/gi, '')
        .replace(/\[(?:Spec|Specification):\s*[^\]]+\]/gi, '')
        .replace(/\[(?:Color|Colour):\s*[^\]]+\]/gi, '')
        .replace(/\[Shade(?:\s*No)?:\s*[^\]]+\]/gi, '')
        .replace(/\[Size:\s*[^\]]+\]/gi, '')
        .trim();
    }
  }

  if (!color && item.type && !item.type.toLowerCase().includes('button') && !item.type.toLowerCase().includes('thread')) {
    color = item.type;
  }

  return {
    ...item,
    brand_name: brand_name || '',
    specification: specification || '',
    color: color || '',
    shade_no: shade_no || '',
    size: size || '',
    size_uom: size_uom || '',
    description: desc || ''
  };
}

exports.trims = {
  list: async (req, res) => {
    try {
      const { category_id } = req.query;
      // ?lite=1 leaves out the embedded pictures, for pages that only need trim details
      const lite = req.query.lite === "1" || req.query.lite === "true";
      const EXCLUDE = lite ? ["images"] : [];
      const run = (cols) => {
        let query = supabase
          .from("trims")
          .select(`${cols}, category:trim_categories(id, name, code_prefix, default_uom)`)
          .order("code", { ascending: true });
        if (category_id) query = query.eq("category_id", category_id);
        return query;
      };

      let { data, error } = await run(lite ? columnsExcept("trims", EXCLUDE) : "*");
      if (error && lite && isColumnError(error)) ({ data, error } = await run("*"));
      if (!error && lite) data = omitKeys(data, EXCLUDE);
      if (error) {
        console.error('❌ [DATABASE ERROR] Table "trims" query failed:');
        console.error('  Code:', error.code, '| Message:', error.message);
        if (error.code === "42P01") {
          console.error('  Hint: Table public.trims does not exist in database.');
          return res.status(404).json({
            error: "SCHEMA_MISSING",
            message: "trims table not created yet.",
          });
        }
        return res.status(500).json({ error: error.message, code: error.code });
      }
      // Live data directly from database! Enrich thread UOM with 'Cones' if not specified and parse structured metadata
      const enriched = (data || []).map(t => {
        const catName = (t.category?.name || t.trim_categories?.name || '').toLowerCase();
        const isThread = catName.includes('thread') || (t.name || '').toLowerCase().includes('thread') || (t.code || '').toUpperCase().startsWith('THR-');
        const defaultUom = t.category?.default_uom || (isThread ? 'Cones' : 'Pcs');
        const parsed = parseTrimMetadata(t);
        return {
          ...parsed,
          uom: (isThread && (!parsed.uom || parsed.uom.toLowerCase() === 'pcs')) ? defaultUom : (parsed.uom || defaultUom)
        };
      });
      res.json(enriched);
    } catch (err) {
      console.error('❌ [DATABASE ERROR] trims.list exception:', err.message);
      res.status(500).json({ error: err.message });
    }
  },
  create: async (req, res) => {
    const {
      category_id,
      code,
      name,
      type,
      uom,
      description,
      unit_price,
      quantity,
      low_stock_threshold,
      images,
      vendors,
      brand_name,
      specification,
      color,
      shade_no,
      size,
      size_uom,
    } = req.body;
    try {
      if (!category_id) {
        return res.status(400).json({ error: "Trim category is required." });
      }
      if (!name || !name.trim()) {
        return res.status(400).json({ error: "Trim name is required." });
      }

      const { data: category } = await supabase
        .from("trim_categories")
        .select("*")
        .eq("id", category_id)
        .single();

      let finalCode = code;
      if (!finalCode || finalCode.trim() === "") {
        const prefix = category?.code_prefix || "TRM";
        finalCode = await generateNextTrimCodeLocal(prefix);
      }

      const finalUom = uom || category?.default_uom || "Pcs";
      const cleanDesc = description ? description.trim() : "";
      const metaBlock = `<!--TRIM_META:${JSON.stringify({
        brand_name: brand_name ? String(brand_name).trim() : '',
        specification: specification ? String(specification).trim() : '',
        color: color ? String(color).trim() : '',
        shade_no: shade_no ? String(shade_no).trim() : '',
        size: size ? String(size).trim() : '',
        size_uom: size_uom ? String(size_uom).trim() : ''
      })}-->`;
      const combinedDescription = cleanDesc ? `${metaBlock}\n${cleanDesc}` : metaBlock;

      const basePayload = {
        category_id,
        code: finalCode.trim(),
        name: name.trim(),
        type: type ? type.trim() : null,
        uom: finalUom,
        unit_price:
          unit_price !== undefined &&
            unit_price !== "" &&
            unit_price !== null
            ? parseFloat(unit_price)
            : 0,
        quantity:
          quantity !== undefined && quantity !== "" && quantity !== null
            ? parseFloat(quantity)
            : 0,
        low_stock_threshold:
          low_stock_threshold !== undefined &&
            low_stock_threshold !== "" &&
            low_stock_threshold !== null
            ? parseFloat(low_stock_threshold)
            : 10,
        images: images || [],
        vendors: vendors || [],
      };

      // Try inserting with native columns first
      let result = null;
      const { data: colData, error: colError } = await supabase
        .from("trims")
        .insert([
          {
            ...basePayload,
            description: cleanDesc || null,
            brand_name: brand_name ? String(brand_name).trim() : null,
            specification: specification ? String(specification).trim() : null,
            color: color ? String(color).trim() : null,
            shade_no: shade_no ? String(shade_no).trim() : null,
            size: size ? String(size).trim() : null,
            size_uom: size_uom ? String(size_uom).trim() : null,
          },
        ])
        .select(
          "*, category:trim_categories(id, name, code_prefix, default_uom)",
        )
        .single();

      if (colError) {
        // Fallback to storing structured meta in description if columns do not exist
        const isMissingCol = colError.code === "42703" || colError.code === "PGRST204" || (colError.message && (colError.message.includes("Could not find the") || colError.message.includes("column") || colError.message.includes("schema cache")));
        if (isMissingCol) {
          const { data: fbData, error: fbError } = await supabase
            .from("trims")
            .insert([
              {
                ...basePayload,
                description: combinedDescription,
              },
            ])
            .select(
              "*, category:trim_categories(id, name, code_prefix, default_uom)",
            )
            .single();
          if (fbError) {
            const { data: simpleData, error: simpleErr } = await supabase
              .from("trims")
              .insert([
                {
                  ...basePayload,
                  description: combinedDescription,
                },
              ])
              .select("*")
              .single();
            if (simpleErr) throw simpleErr;
            result = simpleData;
          } else {
            result = fbData;
          }
        } else {
          throw colError;
        }
      } else {
        result = colData;
      }

      res.json(parseTrimMetadata(result));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  },
  update: async (req, res) => {
    const { id } = req.params;
    const {
      category_id,
      code,
      name,
      type,
      uom,
      description,
      unit_price,
      quantity,
      low_stock_threshold,
      images,
      vendors,
      brand_name,
      specification,
      color,
      shade_no,
      size,
      size_uom,
    } = req.body;
    try {
      const cleanDesc = description !== undefined ? (description ? description.trim() : "") : undefined;
      const metaBlock = `<!--TRIM_META:${JSON.stringify({
        brand_name: brand_name ? String(brand_name).trim() : '',
        specification: specification ? String(specification).trim() : '',
        color: color ? String(color).trim() : '',
        shade_no: shade_no ? String(shade_no).trim() : '',
        size: size ? String(size).trim() : '',
        size_uom: size_uom ? String(size_uom).trim() : ''
      })}-->`;
      const combinedDescription = cleanDesc !== undefined
        ? (cleanDesc ? `${metaBlock}\n${cleanDesc}` : metaBlock)
        : undefined;

      const baseUpdates = {
        updated_at: new Date(),
      };
      if (category_id !== undefined) baseUpdates.category_id = category_id;
      if (code !== undefined) baseUpdates.code = code.trim();
      if (name !== undefined) baseUpdates.name = name.trim();
      if (type !== undefined) baseUpdates.type = type ? type.trim() : null;
      if (uom !== undefined) baseUpdates.uom = uom;
      if (unit_price !== undefined && unit_price !== "" && unit_price !== null)
        baseUpdates.unit_price = parseFloat(unit_price);
      if (quantity !== undefined && quantity !== "" && quantity !== null)
        baseUpdates.quantity = parseFloat(quantity);
      if (
        low_stock_threshold !== undefined &&
        low_stock_threshold !== "" &&
        low_stock_threshold !== null
      )
        baseUpdates.low_stock_threshold = parseFloat(low_stock_threshold);
      if (images !== undefined) baseUpdates.images = images || [];
      if (vendors !== undefined) baseUpdates.vendors = vendors || [];

      // Attempt update with direct columns
      let result = null;
      const colUpdates = { ...baseUpdates };
      if (cleanDesc !== undefined) colUpdates.description = cleanDesc || null;
      if (brand_name !== undefined) colUpdates.brand_name = brand_name ? String(brand_name).trim() : null;
      if (specification !== undefined) colUpdates.specification = specification ? String(specification).trim() : null;
      if (color !== undefined) colUpdates.color = color ? String(color).trim() : null;
      if (shade_no !== undefined) colUpdates.shade_no = shade_no ? String(shade_no).trim() : null;
      if (size !== undefined) colUpdates.size = size ? String(size).trim() : null;
      if (size_uom !== undefined) colUpdates.size_uom = size_uom ? String(size_uom).trim() : null;

      const { data: colData, error: colError } = await supabase
        .from("trims")
        .update(colUpdates)
        .eq("id", id)
        .select(
          "*, category:trim_categories(id, name, code_prefix, default_uom)",
        )
        .single();

      if (colError) {
        const isMissingCol = colError.code === "42703" || colError.code === "PGRST204" || (colError.message && (colError.message.includes("Could not find the") || colError.message.includes("column") || colError.message.includes("schema cache")));
        if (isMissingCol) {
          const fbUpdates = { ...baseUpdates };
          if (combinedDescription !== undefined) fbUpdates.description = combinedDescription;
          const { data: fbData, error: fbError } = await supabase
            .from("trims")
            .update(fbUpdates)
            .eq("id", id)
            .select(
              "*, category:trim_categories(id, name, code_prefix, default_uom)",
            )
            .single();
          if (fbError) {
            const { data: simpleData, error: simpleErr } = await supabase
              .from("trims")
              .update(fbUpdates)
              .eq("id", id)
              .select("*")
              .single();
            if (simpleErr) throw simpleErr;
            result = simpleData;
          } else {
            result = fbData;
          }
        } else {
          throw colError;
        }
      } else {
        result = colData;
      }

      res.json(parseTrimMetadata(result));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  },
  delete: async (req, res) => {
    const { id } = req.params;
    try {
      const { error } = await supabase.from("trims").delete().eq("id", id);

      if (error) throw error;
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  },
};

// Stocks Controller
// Helper to upsert branch_inventory per (branch_id, item_type, item_id, size)
async function upsertBranchInventoryRow({
  branchId,
  itemType,
  itemId,
  itemName,
  itemCode,
  size,
  unit,
  quantityDelta,
  lowStockThreshold,
}) {
  if (!branchId || !itemType || !itemId) return null;
  let query = supabase
    .from("branch_inventory")
    .select("*")
    .eq("branch_id", Number(branchId))
    .eq("item_type", itemType)
    .eq("item_id", String(itemId));

  if (size) {
    query = query.eq("size", String(size));
  }

  let { data: existing } = await query.maybeSingle();
  if (!existing && itemName && !size) {
    const fallback = await supabase
      .from("branch_inventory")
      .select("*")
      .eq("branch_id", Number(branchId))
      .eq("item_type", itemType)
      .eq("item_name", itemName)
      .maybeSingle();
    existing = fallback.data || null;
  }

  const delta = parseFloat(quantityDelta || 0) || 0;
  if (existing) {
    const payload = {
      item_id: String(itemId),
      updated_at: new Date().toISOString(),
    };
    if (quantityDelta !== undefined) {
      payload.quantity = Math.max(0, parseFloat(existing.quantity || 0) + delta);
    }
    if (lowStockThreshold !== undefined) {
      payload.low_stock_threshold = Math.max(0, parseFloat(lowStockThreshold || 0));
    }
    if (size) payload.size = String(size);
    const { data } = await supabase
      .from("branch_inventory")
      .update(payload)
      .eq("id", existing.id)
      .select()
      .single();
    return data;
  }

  const { data } = await supabase
    .from("branch_inventory")
    .insert([
      {
        branch_id: Number(branchId),
        item_type: itemType,
        item_id: String(itemId),
        item_name: itemName || "Item",
        item_code: itemCode || "",
        size: size || null,
        quantity: Math.max(0, delta),
        unit: unit || "units",
        low_stock_threshold:
          lowStockThreshold !== undefined ? Math.max(0, parseFloat(lowStockThreshold || 0)) : 10,
        updated_at: new Date().toISOString(),
      },
    ])
    .select()
    .single();
  return data;
}

exports.stocks = {
  list: async (req, res) => {
    try {
      const requestedBranch = req.query.branch_id;
      const effectiveBranchId =
        requestedBranch && requestedBranch !== "all" && requestedBranch !== "ALL"
          ? Number(requestedBranch)
          : null;

      // Parallelize queries across product, stock, fabric, trims, branches, branch stock, and 3-tier inventory_balances
      const [productsRes, stockRes, fabricsRes, trimsRes, branchesRes, branchInvRes, branchBatchesRes, invBalRes] =
        await Promise.all([
          supabase
            .from("products")
            .select("*, product_types(id, name)")
            .order("created_at", { ascending: false }),
          supabase.from("product_stocks").select("*"),
          supabase.from("fabrics").select("*").order("code", { ascending: true }),
          supabase
            .from("trims")
            .select("*, category:trim_categories(id, name, code_prefix, default_uom)")
            .order("code", { ascending: true }),
          supabase.from("branches").select("id, code, name, tier, is_active, is_hq, is_factory").eq("is_active", true).order("id", { ascending: true }),
          supabase.from("branch_inventory").select("*"),
          supabase.from("branch_stock_batches").select("id, branch_id, item_type, item_id, batch_no, lump_no, pack_mode, uom, remaining_qty, initial_qty, status").neq("status", "Depleted"),
          supabase.from("inventory_balances").select("id, branch_id, item_type, product_id, fabric_id, trim_id, item_name, size, open_qty, reserved_qty, committed_qty, uom, updated_at"),
        ]);

      if (productsRes.error) throw productsRes.error;
      if (stockRes.error) throw stockRes.error;
      if (fabricsRes.error) throw fabricsRes.error;

      const products = productsRes.data || [];
      const stockRecords = stockRes.data || [];
      const fabrics = fabricsRes.data || [];
      const trims = trimsRes.data || [];
      const branches = (branchesRes?.data || []).filter((b) => !b.is_factory);
      const branchInvRows = branchInvRes?.error ? [] : (branchInvRes?.data || []);
      const branchBatchRows = branchBatchesRes?.error ? [] : (branchBatchesRes?.data || []);
      const invBalRows = invBalRes?.error ? [] : (invBalRes?.data || []);

      const branchMap = new Map(branches.map((b) => [Number(b.id), b]));

      const matchesBalItem = (bal, itemType, itemId, itemName) => {
        const bType = String(bal.item_type || "").toLowerCase();
        if (itemType === "product" || itemType === "accessory") {
          if (bType !== "product" && bType !== "accessory") return false;
          if (bal.product_id != null && String(bal.product_id) === String(itemId)) return true;
          if (bal.product_id == null && itemName && String(bal.item_name || "").trim().toLowerCase() === String(itemName).trim().toLowerCase()) return true;
          return false;
        }
        if (itemType === "fabric") {
          if (bType !== "fabric") return false;
          if (bal.fabric_id != null && String(bal.fabric_id) === String(itemId)) return true;
          if (bal.fabric_id == null && itemName && String(bal.item_name || "").trim().toLowerCase() === String(itemName).trim().toLowerCase()) return true;
          return false;
        }
        if (itemType === "trim") {
          if (bType !== "trim") return false;
          if (bal.trim_id != null && String(bal.trim_id) === String(itemId)) return true;
          if (bal.trim_id == null && itemName && String(bal.item_name || "").trim().toLowerCase() === String(itemName).trim().toLowerCase()) return true;
          return false;
        }
        return false;
      };

      const buildBreakdown = (itemType, itemId, itemName) => {
        const matchedInv = branchInvRows.filter(
          (bi) =>
            (itemType === "product" || itemType === "accessory"
              ? bi.item_type === "product" || bi.item_type === "accessory"
              : bi.item_type === itemType) &&
            (String(bi.item_id || "") === String(itemId) ||
              (!bi.item_id && itemName && String(bi.item_name || "").toLowerCase() === String(itemName).toLowerCase()))
        );
        const matchedBal = invBalRows.filter((bal) => matchesBalItem(bal, itemType, itemId, itemName));

        // Key by branch_id -> sizeKey to merge branch_inventory and inventory_balances without double-counting
        const byBranch = new Map();
        const ensureBranchEntry = (bId) => {
          if (!byBranch.has(bId)) {
            byBranch.set(bId, {
              branch_id: bId,
              branch_name: branchMap.get(bId)?.name || `Branch #${bId}`,
              branch_code: branchMap.get(bId)?.code || "",
              _sizeMap: new Map(),
            });
          }
          return byBranch.get(bId);
        };

        for (const row of matchedInv) {
          const bId = Number(row.branch_id);
          if (!branchMap.has(bId)) continue;
          const entry = ensureBranchEntry(bId);
          const szKey = String(row.size || "").trim();
          const curSz = entry._sizeMap.get(szKey) || {
            id: row.id,
            size: szKey,
            quantity: 0,
            open_qty: 0,
            reserved_quantity: 0,
            committed_quantity: 0,
            low_stock_threshold: parseFloat(row.low_stock_threshold || 5),
            created_at: row.created_at,
            updated_at: row.updated_at,
          };
          curSz.quantity += parseFloat(row.quantity || 0);
          curSz.open_qty = curSz.quantity;
          curSz.reserved_quantity += parseFloat(row.reserved_quantity || 0);
          entry._sizeMap.set(szKey, curSz);
        }

        for (const bal of matchedBal) {
          const bId = Number(bal.branch_id);
          if (!branchMap.has(bId)) continue;
          const entry = ensureBranchEntry(bId);
          const szKey = String(bal.size || "").trim();
          const openQty = parseFloat(bal.open_qty || 0);
          const resQty = parseFloat(bal.reserved_qty || 0);
          const comQty = parseFloat(bal.committed_qty || 0);
          const existing = entry._sizeMap.get(szKey);
          entry._sizeMap.set(szKey, {
            id: existing?.id || bal.id,
            size: szKey,
            quantity: openQty,
            open_qty: openQty,
            reserved_quantity: resQty,
            committed_quantity: comQty,
            low_stock_threshold: existing?.low_stock_threshold || 5,
            created_at: existing?.created_at || bal.updated_at,
            updated_at: bal.updated_at || existing?.updated_at,
          });
        }

        return Array.from(byBranch.values()).map((entry) => {
          const sizeEntries = Array.from(entry._sizeMap.values());
          const quantity = sizeEntries.reduce((s, x) => s + Number(x.quantity || 0), 0);
          const open_qty = sizeEntries.reduce((s, x) => s + Number(x.open_qty || 0), 0);
          const reserved_qty = sizeEntries.reduce((s, x) => s + Number(x.reserved_quantity || 0), 0);
          const committed_qty = sizeEntries.reduce((s, x) => s + Number(x.committed_quantity || 0), 0);
          return {
            branch_id: entry.branch_id,
            branch_name: entry.branch_name,
            branch_code: entry.branch_code,
            quantity,
            open_qty,
            reserved_qty,
            committed_qty,
            sizes: sizeEntries.filter((x) => x.size !== "" || sizeEntries.length > 0),
          };
        });
      };

      const { parseProductMetadata } = require("./productController");
      const enrichedProducts = products.map((p) => {
        const matchedGlobalStocks = stockRecords.filter(
          (s) => String(s.product_id) === String(p.id),
        );
        const meta = parseProductMetadata(p) || {};
        const isAcc =
          String(p.product_type || "").toLowerCase() === "accessory" ||
          String(p.category || "").toLowerCase() === "accessories";
        const itemTypeKey = isAcc ? "accessory" : "product";
        const branchBreakdown = buildBreakdown(itemTypeKey, p.id, p.name);

        let finalStocks = matchedGlobalStocks || [];
        if (effectiveBranchId) {
          const branchEntry = branchBreakdown.find((b) => Number(b.branch_id) === effectiveBranchId);
          finalStocks = (branchEntry?.sizes || []).map((sz) => ({
            id: sz.id,
            product_id: p.id,
            size: sz.size || p.base_size || "Standard",
            quantity: parseFloat(sz.quantity || 0),
            reserved_quantity: parseFloat(sz.reserved_quantity || 0),
            committed_quantity: parseFloat(sz.committed_quantity || 0),
            low_stock_threshold: parseFloat(sz.low_stock_threshold || 5),
            created_at: sz.created_at,
            updated_at: sz.updated_at,
          }));
        }

        return {
          ...p,
          ...meta,
          materials: p.materials,
          stocks: finalStocks,
          global_stocks: matchedGlobalStocks || [],
          branch_breakdown: branchBreakdown,
        };
      });

      const enrichedFabrics = fabrics.map((f) => {
        const breakdown = buildBreakdown("fabric", f.id, f.name);
        const batches = branchBatchRows.filter(
          (b) =>
            b.item_type === "fabric" &&
            String(b.item_id) === String(f.id) &&
            (!effectiveBranchId || Number(b.branch_id) === effectiveBranchId)
        );
        const branchQty = effectiveBranchId
          ? breakdown.find((x) => x.branch_id === effectiveBranchId)?.quantity ?? 0
          : parseFloat(f.quantity || 0);
        return {
          ...f,
          global_quantity: parseFloat(f.quantity || 0),
          quantity: effectiveBranchId ? branchQty : parseFloat(f.quantity || 0),
          branch_lump_count: batches.length,
          branch_batches: batches,
          branch_breakdown: breakdown,
        };
      });

      const enrichedTrims = trims.map((t) => {
        const breakdown = buildBreakdown("trim", t.id, t.name);
        const batches = branchBatchRows.filter(
          (b) =>
            b.item_type === "trim" &&
            String(b.item_id) === String(t.id) &&
            (!effectiveBranchId || Number(b.branch_id) === effectiveBranchId)
        );
        const branchQty = effectiveBranchId
          ? breakdown.find((x) => x.branch_id === effectiveBranchId)?.quantity ?? 0
          : parseFloat(t.quantity || 0);
        return {
          ...t,
          global_quantity: parseFloat(t.quantity || 0),
          quantity: effectiveBranchId ? branchQty : parseFloat(t.quantity || 0),
          branch_batch_count: batches.length,
          branch_batches: batches,
          branch_breakdown: breakdown,
        };
      });

      // Filter or populate legacy threads and buttons from trims for backwards compatibility
      const threads = enrichedTrims.filter((t) => {
        const catName = (t.category?.name || "").toLowerCase();
        return catName === "thread" || (t.code || "").toUpperCase().startsWith("THR-");
      });

      const buttons = enrichedTrims.filter((t) => {
        const catName = (t.category?.name || "").toLowerCase();
        return catName === "button" || (t.code || "").toUpperCase().startsWith("BTN-");
      });

      res.json({
        products: enrichedProducts,
        fabrics: enrichedFabrics,
        threads: threads,
        buttons: buttons,
        trims: enrichedTrims,
        branches,
        branch_inventory: branchInvRows,
        branch_batches: branchBatchRows,
      });
    } catch (err) {
      console.error("❌ [INVENTORY ERROR] stocks.list failed:", err.message);
      res.status(500).json({ error: err.message });
    }
  },
  adjust: async (req, res) => {
    const {
      product_id,
      size,
      fabric_id,
      thread_id,
      button_id,
      branch_id,
      quantity_delta,
      low_stock_threshold,
    } = req.body;
    try {
      const {
        ensureStockRecord,
        checkAndTriggerFabricAutoPO,
      } = require("../services/inventoryService");

      // Case 1: Fabric Stock/Threshold Adjustment
      if (fabric_id) {
        const { data: fabric, error: fetchErr } = await supabase
          .from("fabrics")
          .select("*")
          .eq("id", fabric_id)
          .single();

        if (fetchErr || !fabric) {
          return res.status(404).json({ error: "Fabric record not found." });
        }

        const updates = {
          created_at: fabric.created_at,
        };

        if (quantity_delta !== undefined) {
          updates.quantity = Math.max(
            0.0,
            parseFloat(fabric.quantity || 0) + parseFloat(quantity_delta),
          );
        }

        if (low_stock_threshold !== undefined) {
          updates.low_stock_threshold = Math.max(
            0.0,
            parseFloat(low_stock_threshold),
          );
        }

        const { data: updatedFabric, error: updateErr } = await supabase
          .from("fabrics")
          .update(updates)
          .eq("id", fabric_id)
          .select()
          .single();

        if (updateErr) throw updateErr;

        if (branch_id && branch_id !== "all") {
          await upsertBranchInventoryRow({
            branchId: branch_id,
            itemType: "fabric",
            itemId: fabric_id,
            itemName: fabric.name,
            itemCode: fabric.code,
            unit: "Meters",
            quantityDelta: quantity_delta,
            lowStockThreshold: low_stock_threshold,
          });
        }

        // Check fabric threshold and trigger auto-PO if needed
        await checkAndTriggerFabricAutoPO(fabric_id);

        return res.json(updatedFabric);
      }

      // Case 2 & 3: Trims / Buttons / Threads Stock/Threshold Adjustment
      const { trim_id } = req.body;
      const effectiveTrimId = trim_id || button_id || thread_id;
      if (effectiveTrimId) {
        const { data: trim, error: fetchErr } = await supabase
          .from("trims")
          .select("*")
          .eq("id", effectiveTrimId)
          .maybeSingle();

        if (trim) {
          const updates = {
            updated_at: new Date(),
          };

          if (quantity_delta !== undefined) {
            updates.quantity = Math.max(
              0.0,
              parseFloat(trim.quantity || 0) + parseFloat(quantity_delta),
            );
          }

          if (low_stock_threshold !== undefined) {
            updates.low_stock_threshold = Math.max(
              0.0,
              parseFloat(low_stock_threshold),
            );
          }

          const { data: updatedTrim, error: updateErr } = await supabase
            .from("trims")
            .update(updates)
            .eq("id", effectiveTrimId)
            .select(
              "*, category:trim_categories(id, name, code_prefix, default_uom)",
            )
            .single();

          if (updateErr) throw updateErr;

          if (branch_id && branch_id !== "all") {
            await upsertBranchInventoryRow({
              branchId: branch_id,
              itemType: "trim",
              itemId: effectiveTrimId,
              itemName: trim.name,
              itemCode: trim.code,
              unit: trim.uom || "Pcs",
              quantityDelta: quantity_delta,
              lowStockThreshold: low_stock_threshold,
            });
          }

          return res.json(updatedTrim);
        }

        return res.status(404).json({ error: "Trim, button, or thread item not found." });
      }

      // Case 4: Product Sizing Stock/Threshold Adjustment
      if (product_id && size) {
        const stock = await ensureStockRecord(product_id, size);
        if (!stock) {
          return res
            .status(404)
            .json({
              error: "Product stock record could not be created or found.",
            });
        }

        const updates = {
          updated_at: new Date(),
        };

        if (quantity_delta !== undefined) {
          updates.quantity = Math.max(
            0,
            (stock.quantity || 0) + parseInt(quantity_delta),
          );
        }

        if (low_stock_threshold !== undefined) {
          updates.low_stock_threshold = Math.max(
            0,
            parseInt(low_stock_threshold),
          );
        }

        const { data: updatedStock, error: updateErr } = await supabase
          .from("product_stocks")
          .update(updates)
          .eq("id", stock.id)
          .select()
          .single();

        if (updateErr) throw updateErr;

        if (branch_id && branch_id !== "all") {
          const { data: prodRow } = await supabase
            .from("products")
            .select("id, name, art_number, product_type, category")
            .eq("id", product_id)
            .maybeSingle();
          const isAcc =
            String(prodRow?.product_type || "").toLowerCase() === "accessory" ||
            String(prodRow?.category || "").toLowerCase() === "accessories";
          await upsertBranchInventoryRow({
            branchId: branch_id,
            itemType: isAcc ? "accessory" : "product",
            itemId: product_id,
            itemName: prodRow?.name || `Product #${product_id}`,
            itemCode: prodRow?.art_number || "",
            size,
            unit: "pcs",
            quantityDelta: quantity_delta,
            lowStockThreshold: low_stock_threshold,
          });
        }

        return res.json(updatedStock);
      }

      return res
        .status(400)
        .json({
          error:
            "Either fabric_id, thread_id, button_id, OR product_id and size must be provided.",
        });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  },
};

// Purchase Orders Controller
exports.purchaseOrders = {
  list: async (req, res) => {
    try {
      const { data, error } = await supabase
        .from("purchase_orders")
        .select("*")
        .order("created_at", { ascending: false });
      if (error) throw error;
      res.json(data);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  },
  getDetails: async (req, res) => {
    const { id } = req.params;
    try {
      const { data: po, error: poErr } = await supabase
        .from("purchase_orders")
        .select("*")
        .eq("id", id)
        .single();

      if (poErr) throw poErr;
      if (!po)
        return res.status(404).json({ error: "Purchase order not found" });

      // Fetch items with fabric and trim metadata
      const { data: rawItems, error: itemsErr } = await supabase
        .from("purchase_order_items")
        .select("*")
        .eq("purchase_order_id", id);

      if (itemsErr) throw itemsErr;

      // Populate fabric, trim, and product references safely
      const fabricIds = (rawItems || []).map(i => i.fabric_id).filter(Boolean);
      const trimIds = (rawItems || []).map(i => i.trim_id).filter(Boolean);

      // Extract product IDs
      const productItemMap = new Map();
      const productIds = [];
      (rawItems || []).forEach(item => {
        let pId = null;
        let pSize = null;
        let pName = null;
        let pArt = null;

        if (item.item_name) {
          if (item.item_name.startsWith('{')) {
            try {
              const parsed = JSON.parse(item.item_name);
              pId = parsed.product_id;
              pSize = parsed.size;
              pName = parsed.name;
              pArt = parsed.art_number;
            } catch (e) { }
          } else if (item.item_name.startsWith('PRODUCT:')) {
            const parts = item.item_name.split(':');
            pId = parts[1];
            pSize = parts[2] || 'M';
            pName = parts.slice(3).join(':');
          }
        }

        if (pId) {
          productIds.push(pId);
          productItemMap.set(item.id, { product_id: pId, size: pSize, name: pName, art_number: pArt });
        }
      });

      const fabricsMap = new Map();
      if (fabricIds.length > 0) {
        const { data: fabData } = await supabase
          .from("fabrics")
          .select("id, name, code, brand_name, shade, width, unit_price")
          .in("id", fabricIds);
        (fabData || []).forEach(f => fabricsMap.set(String(f.id), f));
      }

      const trimsMap = new Map();
      if (trimIds.length > 0) {
        const { data: trimData } = await supabase
          .from("trims")
          .select("id, name, code, uom, unit_price")
          .in("id", trimIds);
        (trimData || []).forEach(t => trimsMap.set(String(t.id), t));

        // Fallback to buttons and threads tables for legacy or specialized items
        const missingTrimIds = trimIds.filter(id => !trimsMap.has(String(id)));
        if (missingTrimIds.length > 0) {
          try {
            const { data: btnData } = await supabase
              .from("buttons")
              .select("id, name, code, unit_price")
              .in("id", missingTrimIds);
            (btnData || []).forEach(b => trimsMap.set(String(b.id), { ...b, uom: 'pcs' }));
          } catch (e) { }

          const stillMissing = missingTrimIds.filter(id => !trimsMap.has(String(id)));
          if (stillMissing.length > 0) {
            try {
              const { data: thrdData } = await supabase
                .from("threads")
                .select("id, name, code, unit_price, uom")
                .in("id", stillMissing);
              (thrdData || []).forEach(th => trimsMap.set(String(th.id), { ...th, uom: th.uom || 'cones' }));
            } catch (e) { }
          }
        }
      }

      const productsMap = new Map();
      if (productIds.length > 0) {
        const { data: prodData } = await supabase
          .from("products")
          .select("id, name, art_number, category, base_size")
          .in("id", productIds);
        (prodData || []).forEach(p => productsMap.set(String(p.id), p));
      }

      const populatedItems = (rawItems || []).map(item => {
        const pMeta = productItemMap.get(item.id);
        const productFromDb = pMeta ? productsMap.get(String(pMeta.product_id)) : null;

        let productObj = null;
        if (pMeta || item.item_type === 'product') {
          productObj = {
            id: pMeta?.product_id || null,
            name: productFromDb?.name || pMeta?.name || item.item_name || 'Finished Product',
            art_number: productFromDb?.art_number || pMeta?.art_number || 'N/A',
            size: pMeta?.size || productFromDb?.base_size || 'M',
            category: productFromDb?.category || 'Product'
          };
        }

        return {
          ...item,
          fabrics: item.fabric_id ? fabricsMap.get(String(item.fabric_id)) : null,
          trims: item.trim_id ? trimsMap.get(String(item.trim_id)) : null,
          products: productObj
        };
      });

      res.json({
        ...po,
        items: populatedItems,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  },
  create: async (req, res) => {
    const { supplier_name, notes, items } = req.body;
    try {
      const isUUID = (str) => typeof str === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(str.trim());
      const poNumber = await generateNextDocumentNumber(supabase, {
        prefix: 'PO',
        table: 'purchase_orders',
        column: 'po_number',
        branch: req.user?.branchId || 1,
        date: new Date()
      });

      // Insert PO Header
      const { data: po, error: poErr } = await supabase
        .from("purchase_orders")
        .insert([
          {
            po_number: poNumber,
            status: "Draft",
            supplier_name: supplier_name || "Default Supplier",
            notes: notes || "",
            is_auto_triggered: false,
          },
        ])
        .select()
        .single();

      if (poErr) {
        console.error("❌ [PO CREATE ERROR] Header insert failed:", poErr.message);
        throw poErr;
      }

      // Insert PO Items
      if (items && items.length > 0) {
        const itemsToInsert = items.map((item) => {
          const itemType = item.item_type || (item.fabric_id ? 'fabric' : (item.trim_id ? 'trim' : (item.product_id ? 'product' : 'fabric')));

          let itemName = item.item_name || '';
          if (itemType === 'product' && !itemName) {
            itemName = JSON.stringify({
              product_id: item.product_id,
              size: item.size || 'M',
              name: item.name || item.product_name || '',
              art_number: item.art_number || ''
            });
          } else if (!itemName) {
            itemName = item.name || (itemType === 'fabric' ? 'Fabric' : (itemType === 'trim' ? 'Trim' : 'Item'));
          }

          const basePayload = {
            purchase_order_id: po.id,
            item_type: itemType,
            quantity: parseFloat(item.quantity || 0),
            unit: item.unit || (itemType === 'fabric' ? 'meters' : 'pcs'),
            unit_price: parseFloat(item.unit_price || 0),
            status: "Pending",
            item_name: itemName,
            hsn_code: item.hsn_code ? String(item.hsn_code).trim() : null,
          };

          if (itemType === 'fabric' && isUUID(item.fabric_id)) {
            basePayload.fabric_id = item.fabric_id.trim();
          }
          if (itemType === 'trim' && isUUID(item.trim_id)) {
            basePayload.trim_id = item.trim_id.trim();
          }

          return basePayload;
        });

        // Insert items, handling fallback if some columns aren't accepted
        const { error: itemsErr } = await supabase
          .from("purchase_order_items")
          .insert(itemsToInsert);

        if (itemsErr) {
          console.warn("Standard PO items insert warning, attempting sanitized insert:", itemsErr.message);
          // Fallback with minimal columns including mandatory unit_price
          const fallbackItems = itemsToInsert.map(i => ({
            purchase_order_id: i.purchase_order_id,
            fabric_id: isUUID(i.fabric_id) ? i.fabric_id : null,
            trim_id: isUUID(i.trim_id) ? i.trim_id : null,
            item_type: i.item_type || 'fabric',
            item_name: i.item_name || '',
            quantity: parseFloat(i.quantity || 0),
            unit_price: parseFloat(i.unit_price || 0),
            unit: i.unit || 'pcs',
            status: "Pending"
          }));

          const { error: fbErr } = await supabase.from("purchase_order_items").insert(fallbackItems);
          if (fbErr) {
            console.error("❌ [PO CREATE ERROR] Fallback items insert failed:", fbErr.message);
            await supabase.from("purchase_orders").delete().eq("id", po.id);
            throw fbErr;
          }
        }
      }

      res.json({ success: true, purchaseOrderId: po.id });
    } catch (err) {
      console.error("❌ [PO CREATE ERROR] Caught exception:", err.message);
      res.status(500).json({ error: err.message });
    }
  },
  updateStatus: async (req, res) => {
    const { id } = req.params;
    const { status } = req.body;
    try {
      const { ensureStockRecord } = require("../services/inventoryService");

      // Fetch current PO
      const { data: po, error: fetchErr } = await supabase
        .from("purchase_orders")
        .select("*")
        .eq("id", id)
        .single();

      if (fetchErr || !po)
        return res.status(404).json({ error: "Purchase order not found" });

      const updates = {
        status,
        updated_at: new Date(),
      };

      const { data: updatedPO, error: updateErr } = await supabase
        .from("purchase_orders")
        .update(updates)
        .eq("id", id)
        .select()
        .single();

      if (updateErr) throw updateErr;

      // If PO is received, credit raw fabric, trim, and product quantities and close items
      if (status === "Received" && po.status !== "Received") {
        const { data: items } = await supabase
          .from("purchase_order_items")
          .select("*")
          .eq("purchase_order_id", id);

        for (const item of items || []) {
          // Close item
          await supabase
            .from("purchase_order_items")
            .update({ status: "Received", updated_at: new Date() })
            .eq("id", item.id);

          const itemQty = parseFloat(item.quantity || 0);
          if (itemQty <= 0) continue;

          // 1. FABRICS: Add physical stock quantity
          if (item.fabric_id || item.item_type === 'fabric') {
            const targetFabricId = item.fabric_id;
            if (targetFabricId) {
              const { data: fabric } = await supabase
                .from("fabrics")
                .select("id, quantity, meters")
                .eq("id", targetFabricId)
                .maybeSingle();

              if (fabric) {
                const newQty = parseFloat(fabric.quantity || 0) + itemQty;
                const updatePayload = {
                  quantity: newQty,
                  updated_at: new Date(),
                };
                if (fabric.meters !== undefined && fabric.meters !== null) {
                  updatePayload.meters = parseFloat(fabric.meters || 0) + itemQty;
                }
                await supabase
                  .from("fabrics")
                  .update(updatePayload)
                  .eq("id", targetFabricId);

                console.log(`[Inventory] PO #${id} Received: Credited ${itemQty}m to Fabric #${targetFabricId} (New Qty: ${newQty})`);
              }
            }
          }

          // 2. TRIMS / ACCESSORIES: Add physical stock quantity
          if (item.trim_id || item.item_type === 'trim') {
            const targetTrimId = item.trim_id;
            if (targetTrimId) {
              const { data: trim } = await supabase
                .from("trims")
                .select("id, quantity")
                .eq("id", targetTrimId)
                .maybeSingle();

              if (trim) {
                const newQty = parseFloat(trim.quantity || 0) + itemQty;
                await supabase
                  .from("trims")
                  .update({
                    quantity: newQty,
                    updated_at: new Date(),
                  })
                  .eq("id", targetTrimId);

                console.log(`[Inventory] PO #${id} Received: Credited ${itemQty} to Trim #${targetTrimId} (New Qty: ${newQty})`);
              } else {
                // Check buttons table
                const { data: btn } = await supabase
                  .from("buttons")
                  .select("id, stock_quantity")
                  .eq("id", targetTrimId)
                  .maybeSingle();

                if (btn) {
                  const newQty = parseFloat(btn.stock_quantity || 0) + itemQty;
                  await supabase
                    .from("buttons")
                    .update({ stock_quantity: newQty, updated_at: new Date() })
                    .eq("id", targetTrimId);

                  console.log(`[Inventory] PO #${id} Received: Credited ${itemQty} to Button #${targetTrimId}`);
                } else {
                  // Check threads table
                  const { data: thr } = await supabase
                    .from("threads")
                    .select("id, stock_quantity")
                    .eq("id", targetTrimId)
                    .maybeSingle();

                  if (thr) {
                    const newQty = parseFloat(thr.stock_quantity || 0) + itemQty;
                    await supabase
                      .from("threads")
                      .update({ stock_quantity: newQty, updated_at: new Date() })
                      .eq("id", targetTrimId);

                    console.log(`[Inventory] PO #${id} Received: Credited ${itemQty} to Thread #${targetTrimId}`);
                  }
                }
              }
            }
          }

          // 3. FINISHED PRODUCTS: Add physical stock quantity into product_stocks
          let productId = null;
          let productSize = 'M';

          if (item.item_name) {
            if (item.item_name.startsWith('{')) {
              try {
                const parsed = JSON.parse(item.item_name);
                productId = parsed.product_id;
                if (parsed.size) productSize = parsed.size;
              } catch (e) { }
            } else if (item.item_name.startsWith('PRODUCT:')) {
              const parts = item.item_name.split(':');
              productId = parts[1];
              if (parts[2]) productSize = parts[2];
            }
          }

          if (item.item_type === 'product' && !productId && item.item_name) {
            const rawId = item.item_name.trim();
            if (/^\d+$/.test(rawId)) {
              productId = rawId;
            } else {
              const { data: pByArt } = await supabase
                .from("products")
                .select("id, base_size")
                .or(`art_number.eq.${rawId},name.eq.${rawId}`)
                .maybeSingle();
              if (pByArt) {
                productId = pByArt.id;
                productSize = pByArt.base_size || 'M';
              }
            }
          }

          if (productId) {
            try {
              const stock = await ensureStockRecord(productId, productSize);
              if (stock) {
                const newQty = (parseFloat(stock.quantity) || 0) + itemQty;
                await supabase
                  .from("product_stocks")
                  .update({
                    quantity: newQty,
                    updated_at: new Date(),
                  })
                  .eq("id", stock.id);

                console.log(`[Inventory] PO #${id} Received: Credited ${itemQty} to Product #${productId} (Size: ${productSize}) -> New Stock: ${newQty}`);
              }
            } catch (stockErr) {
              console.error(`[Inventory] Failed to credit product stock for Product #${productId}:`, stockErr.message);
            }
          }
        }
      }

      res.json(updatedPO);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  },
};

// PRD M7.6 & M12.5: Barcode & Item Code Real-Time Lookup for Counter Sales & Invoicing
exports.lookupItem = async (req, res) => {
  try {
    const { code, branch_id, type, id, batch_id, viewer_branch_id } = req.query;
    const viewerBranchId = req.user?.branchId
      ? Number(req.user.branchId)
      : (viewer_branch_id ? Number(viewer_branch_id) : null);

    // 0. Direct Inventory Batch QR lookup (?batch_id=...)
    if (batch_id) {
      const { data: b } = await supabase
        .from("branch_stock_batches")
        .select("*, branches(id, code, name), grns(grn_number, vendor_name, vendor_invoice_no)")
        .eq("id", batch_id)
        .maybeSingle();
      if (b) {
        return res.json({
          found: true,
          scan_kind: "stock_barcode",
          source: "branch_stock_batches",
          batch: b,
          item_description: b.item_name,
          design_number: b.item_code || b.batch_no,
          barcode: b.unit_batch_code || b.lump_no,
          available_stock: parseFloat(b.remaining_qty || 0),
          unit: b.uom || "units",
          unit_price: parseFloat(b.unit_price || 0),
          tax_rate: 5,
        });
      }
      return res.json({ found: false });
    }

    // 0A. Direct Display QR Code lookup (?type=fabric|readymade|accessory|trim&id=...)
    if (type && id) {
      const cleanType = String(type).toLowerCase();
      const mergeBranchStock = (bInvRows = [], invBalRows = []) => {
        const byBranch = new Map();
        for (const r of bInvRows || []) {
          const bId = Number(r.branch_id);
          const canSeeRes = Boolean(viewerBranchId && bId === viewerBranchId);
          const key = `${r.branch_id}::${r.size || ""}`;
          byBranch.set(key, {
            branch_id: r.branch_id,
            size: r.size || "",
            quantity: Number(r.quantity || 0),
            open_qty: Number(r.quantity || 0),
            reserved_qty: canSeeRes ? Number(r.reserved_quantity || 0) : 0,
            branches: r.branches || null,
          });
        }
        for (const b of invBalRows || []) {
          if (b.branches?.is_factory) continue;
          const bId = Number(b.branch_id);
          const canSeeRes = Boolean(viewerBranchId && bId === viewerBranchId);
          const key = `${b.branch_id}::${b.size || ""}`;
          byBranch.set(key, {
            branch_id: b.branch_id,
            size: b.size || "",
            quantity: Number(b.open_qty || 0),
            open_qty: Number(b.open_qty || 0),
            reserved_qty: canSeeRes ? Number(b.reserved_qty || 0) : 0,
            branches: b.branches || null,
          });
        }
        return Array.from(byBranch.values());
      };

      if (cleanType === "fabric") {
        const { data: fab } = await supabase.from("fabrics").select("*").eq("id", id).maybeSingle();
        if (fab) {
          const [{ data: bInv }, { data: invBal }] = await Promise.all([
            supabase.from("branch_inventory").select("branch_id, quantity, branches:branches(name, code)").eq("item_type", "fabric").eq("item_id", String(fab.id)),
            supabase.from("inventory_balances").select("branch_id, size, open_qty, reserved_qty, committed_qty, branches:branches(name, code, is_factory)").eq("item_type", "fabric").eq("fabric_id", fab.id),
          ]);
          return res.json({ found: true, scan_kind: "display_qr", item_type: "fabric", item: fab, branch_stock: mergeBranchStock(bInv, invBal) });
        }
      } else if (cleanType === "trim") {
        const { data: trm } = await supabase.from("trims").select("*, category:trim_categories(name)").eq("id", id).maybeSingle();
        if (trm) {
          const [{ data: bInv }, { data: invBal }] = await Promise.all([
            supabase.from("branch_inventory").select("branch_id, quantity, branches:branches(name, code)").eq("item_type", "trim").eq("item_id", String(trm.id)),
            supabase.from("inventory_balances").select("branch_id, size, open_qty, reserved_qty, committed_qty, branches:branches(name, code, is_factory)").eq("item_type", "trim").eq("trim_id", trm.id),
          ]);
          return res.json({ found: true, scan_kind: "display_qr", item_type: "trim", item: trm, branch_stock: mergeBranchStock(bInv, invBal) });
        }
      } else if (cleanType === "readymade" || cleanType === "accessory" || cleanType === "product") {
        const { data: prod } = await supabase.from("products").select("*, product_types(id, name)").eq("id", id).maybeSingle();
        if (prod) {
          const [{ data: pStocks }, { data: bInv }, { data: invBal }] = await Promise.all([
            supabase.from("product_stocks").select("*").eq("product_id", prod.id),
            supabase.from("branch_inventory").select("branch_id, size, quantity, branches:branches(name, code)").in("item_type", ["product", "accessory"]).eq("item_id", String(prod.id)),
            supabase.from("inventory_balances").select("branch_id, size, open_qty, reserved_qty, committed_qty, branches:branches(name, code, is_factory)").in("item_type", ["product", "accessory"]).eq("product_id", prod.id),
          ]);
          return res.json({ found: true, scan_kind: "display_qr", item_type: cleanType, item: prod, stocks: pStocks || [], branch_stock: mergeBranchStock(bInv, invBal) });
        }
      }
      return res.json({ found: false });
    }

    if (!code) {
      return res
        .status(400)
        .json({ error: "Barcode or item code query parameter is required." });
    }

    const cleanCode = code.trim();

    // 0B. Search in branch_stock_batches (Warehouse 1D Stock Barcode or QR unit_batch_code / lump_no / batch_no)
    let batchQuery = supabase
      .from("branch_stock_batches")
      .select("*, branches(id, code, name), grns(grn_number, vendor_name, vendor_invoice_no)")
      .or(`unit_batch_code.ilike.${cleanCode},lump_no.ilike.${cleanCode},batch_no.ilike.${cleanCode}`);
    if (branch_id) batchQuery = batchQuery.eq("branch_id", Number(branch_id));
    const { data: batchHits } = await batchQuery.limit(1);
    if (batchHits && batchHits.length > 0) {
      const b = batchHits[0];
      return res.json({
        found: true,
        scan_kind: "stock_barcode",
        source: "branch_stock_batches",
        batch: b,
        item_description: b.item_name,
        design_number: b.item_code || b.batch_no,
        barcode: b.unit_batch_code,
        available_stock: parseFloat(b.remaining_qty || 0),
        unit: b.uom || "units",
        unit_price: parseFloat(b.unit_price || 0),
        tax_rate: 5,
      });
    }

    // 1. Search in branch_inventory first (check item_code or item_name)
    let branchQuery = supabase
      .from("branch_inventory")
      .select("*")
      .or(`item_code.ilike.%${cleanCode}%,item_name.ilike.%${cleanCode}%`);

    if (branch_id) {
      branchQuery = branchQuery.eq("branch_id", branch_id);
    }

    const { data: branchItems } = await branchQuery.limit(1);
    if (branchItems && branchItems.length > 0) {
      const bItem = branchItems[0];
      return res.json({
        found: true,
        source: "branch_inventory",
        item_description: bItem.item_name,
        design_number: bItem.item_code || cleanCode,
        barcode: bItem.item_code || cleanCode,
        available_stock: parseFloat(bItem.quantity || 0),
        unit: bItem.unit || "units",
        unit_price: 850, // Default ready-made apparel counter price
        tax_rate: 5,
      });
    }

    // 2. Search in products catalog by design_number or name
    const { data: products } = await supabase
      .from("products")
      .select("id, name, design_number")
      .or(`design_number.ilike.%${cleanCode}%,name.ilike.%${cleanCode}%`)
      .limit(1);

    if (products && products.length > 0) {
      const prod = products[0];
      return res.json({
        found: true,
        source: "products_catalog",
        item_description: prod.name,
        design_number: prod.design_number || cleanCode,
        barcode: cleanCode,
        available_stock: 50,
        unit: "units",
        unit_price: 950,
        tax_rate: 5,
      });
    }

    // 3. Search in design_numbers table
    const { data: dns } = await supabase
      .from("design_numbers")
      .select("id, design_number, garment_category")
      .ilike("design_number", `%${cleanCode}%`)
      .limit(1);

    if (dns && dns.length > 0) {
      const dn = dns[0];
      return res.json({
        found: true,
        source: "design_numbers",
        item_description: `${dn.garment_category || "Apparel"} (${dn.design_number})`,
        design_number: dn.design_number,
        barcode: cleanCode,
        available_stock: 25,
        unit: "units",
        unit_price: 850,
        tax_rate: 5,
      });
    }

    // Not found in database — return fallback format for custom entry
    return res.json({
      found: false,
      item_description: `Scanned Item (${cleanCode})`,
      design_number: cleanCode,
      barcode: cleanCode,
      available_stock: 0,
      unit_price: 500,
      tax_rate: 5,
    });
  } catch (err) {
    console.error("[InventoryController] lookupItem error:", err.message);
    res.status(500).json({ error: err.message });
  }
};
