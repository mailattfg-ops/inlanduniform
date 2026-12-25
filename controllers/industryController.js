const supabase = require('../config/supabase');

exports.listIndustries = async (req, res) => {
    try {
        let { data, error } = await supabase
            .from('industries')
            .select('*')
            .order('sort_order', { ascending: true })
            .order('created_at', { ascending: false });

        if (error && String(error.message || '').includes('sort_order')) {
            const fallback = await supabase
                .from('industries')
                .select('*')
                .order('created_at', { ascending: false });
            data = fallback.data;
            error = fallback.error;
        }

        if (error) throw error;
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

exports.createIndustry = async (req, res) => {
    try {
        const { name } = req.body;
        const { data: maxRow } = await supabase
            .from('industries')
            .select('sort_order')
            .order('sort_order', { ascending: false })
            .limit(1)
            .maybeSingle();
        const nextOrder = (maxRow?.sort_order || 0) + 1;

        let { data, error } = await supabase
            .from('industries')
            .insert([{ name, sort_order: nextOrder }])
            .select()
            .single();

        if (error && String(error.message || '').includes('sort_order')) {
            const fallback = await supabase
                .from('industries')
                .insert([{ name }])
                .select()
                .single();
            data = fallback.data;
            error = fallback.error;
        }

        if (error) {
            if (error.code === '23505') {
                return res.status(400).json({ error: 'A sector registry with this name already exists' });
            }
            throw error;
        }
        res.json({ success: true, data });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

exports.updateIndustry = async (req, res) => {
    try {
        const { id } = req.params;
        const { name } = req.body;
        
        const { data, error } = await supabase
            .from('industries')
            .update({ name })
            .eq('id', id)
            .select()
            .single();

        if (error) {
            if (error.code === '23505') {
                return res.status(400).json({ error: 'A sector registry with this name already exists' });
            }
            throw error;
        }
        res.json({ success: true, data });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

exports.reorderIndustries = async (req, res) => {
    try {
        const orderedIds = Array.isArray(req.body?.ordered_ids) ? req.body.ordered_ids : [];
        if (orderedIds.length === 0) {
            return res.status(400).json({ error: 'ordered_ids array is required' });
        }
        await Promise.all(
            orderedIds.map((id, idx) =>
                supabase.from('industries').update({ sort_order: idx + 1 }).eq('id', Number(id))
            )
        );
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

exports.deleteIndustry = async (req, res) => {
    try {
        const { id } = req.params;
        const { error } = await supabase
            .from('industries')
            .delete()
            .eq('id', id);

        if (error) throw error;
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};
