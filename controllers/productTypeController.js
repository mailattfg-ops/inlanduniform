const supabase = require('../config/supabase');

function sortProductTypes(list) {
    return [...(list || [])].sort((a, b) => {
        const oa = a.display_order != null ? Number(a.display_order) : Number.MAX_SAFE_INTEGER;
        const ob = b.display_order != null ? Number(b.display_order) : Number.MAX_SAFE_INTEGER;
        if (oa !== ob) return oa - ob;
        return Number(a.id || 0) - Number(b.id || 0);
    });
}

exports.listProductTypes = async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('product_types')
            .select('*');

        if (error) throw error;
        res.json(sortProductTypes(data || []));
    } catch (err) {
        console.error('[ProductTypes] listProductTypes error:', err.message);
        res.status(500).json({ error: err.message });
    }
};

exports.createProductType = async (req, res) => {
    try {
        const { name } = req.body;
        if (!name || !name.trim()) {
            return res.status(400).json({ error: 'Product type name is required' });
        }

        const { data: existingRows } = await supabase
            .from('product_types')
            .select('display_order');
        const maxOrder = (existingRows || []).reduce(
            (max, r) => Math.max(max, Number(r.display_order) || 0),
            0
        );

        let { data, error } = await supabase
            .from('product_types')
            .insert([{ name: name.trim(), display_order: maxOrder + 1 }])
            .select()
            .single();

        if (error && (error.code === '42703' || String(error.message || '').includes('display_order'))) {
            const retry = await supabase
                .from('product_types')
                .insert([{ name: name.trim() }])
                .select()
                .single();
            data = retry.data;
            error = retry.error;
        }

        if (error) {
            if (error.code === '23505') {
                return res.status(400).json({ error: 'A product type with this name already exists' });
            }
            throw error;
        }

        // Log the action if logger is available
        try {
            const { logAction } = require('../utils/logger');
            await logAction(req.user?.id, 'CREATE', 'product_type', data.id, { name: data.name });
        } catch (logErr) {
            console.error('Logging failed:', logErr.message);
        }

        res.json({ success: true, data });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

exports.updateProductType = async (req, res) => {
    try {
        const { id } = req.params;
        const { name } = req.body;
        if (!name || !name.trim()) {
            return res.status(400).json({ error: 'Product type name is required' });
        }

        const updatePayload = { name: name.trim() };
        if (req.body.description !== undefined) {
            updatePayload.description = req.body.description;
        }

        const { data, error } = await supabase
            .from('product_types')
            .update(updatePayload)
            .eq('id', id)
            .select()
            .single();

        if (error) {
            if (error.code === '23505') {
                return res.status(400).json({ error: 'A product type with this name already exists' });
            }
            throw error;
        }

        // Log the action if logger is available
        try {
            const { logAction } = require('../utils/logger');
            await logAction(req.user?.id, 'UPDATE', 'product_type', id, { name: data.name });
        } catch (logErr) {
            console.error('Logging failed:', logErr.message);
        }

        res.json({ success: true, data });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

exports.deleteProductType = async (req, res) => {
    try {
        const { id } = req.params;
        const { error } = await supabase
            .from('product_types')
            .delete()
            .eq('id', id);

        if (error) throw error;

        // Log the action if logger is available
        try {
            const { logAction } = require('../utils/logger');
            await logAction(req.user.id, 'DELETE', 'product_type', id, { product_type_id: id });
        } catch (logErr) {
            console.error('Logging failed:', logErr.message);
        }

        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

exports.reorderProductTypes = async (req, res) => {
    try {
        const { orderedIds } = req.body;
        if (!Array.isArray(orderedIds) || orderedIds.length === 0) {
            return res.status(400).json({ error: 'orderedIds array is required' });
        }

        for (let i = 0; i < orderedIds.length; i++) {
            const id = orderedIds[i];
            const { error } = await supabase
                .from('product_types')
                .update({ display_order: i + 1 })
                .eq('id', id);

            if (error) {
                if (error.code === '42703' || String(error.message || '').includes('display_order')) {
                    return res.status(400).json({
                        error: 'display_order column missing on product_types. Please run update_product_types_and_display_order.sql migration.'
                    });
                }
                throw error;
            }
        }

        res.json({ success: true });
    } catch (err) {
        console.error('[ProductTypes] reorderProductTypes error:', err.message);
        res.status(500).json({ error: err.message });
    }
};
