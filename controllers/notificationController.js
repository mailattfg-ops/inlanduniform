const supabase = require('../config/supabase');
const { getAllowedMessageRecipients, getInternalStaffDirectory } = require('../utils/staffDirectory');

const me = (req) => (req.user?.id != null ? String(req.user.id) : null);

// GET /api/notifications?limit=20 -> { items, unread }
exports.list = async (req, res) => {
  const userId = me(req);
  if (!userId) return res.status(401).json({ error: 'Not signed in' });
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);
  try {
    const [{ data: items, error }, { count, error: cErr }] = await Promise.all([
      supabase.from('notifications')
        .select('id, type, title, message, link, entity_type, entity_id, actor_id, actor_name, read_at, created_at')
        .eq('recipient_id', userId)
        .order('created_at', { ascending: false })
        .limit(limit),
      supabase.from('notifications').select('id', { count: 'exact', head: true }).eq('recipient_id', userId).is('read_at', null),
    ]);
    if (error) throw error;
    if (cErr) throw cErr;
    res.json({ items: items || [], unread: count || 0 });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// GET /api/notifications/unread-count -> { unread }
exports.unreadCount = async (req, res) => {
  const userId = me(req);
  if (!userId) return res.status(401).json({ error: 'Not signed in' });
  try {
    const { count, error } = await supabase.from('notifications')
      .select('id', { count: 'exact', head: true }).eq('recipient_id', userId).is('read_at', null);
    if (error) throw error;
    res.json({ unread: count || 0 });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// PUT /api/notifications/:id/read
exports.markRead = async (req, res) => {
  const userId = me(req);
  if (!userId) return res.status(401).json({ error: 'Not signed in' });
  try {
    const { error } = await supabase.from('notifications')
      .update({ read_at: new Date().toISOString() })
      .eq('id', req.params.id).eq('recipient_id', userId).is('read_at', null); // only your own
    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// GET /api/notifications/recipients -> internal staff list filtered by messaging rules
exports.listRecipients = async (req, res) => {
  const userId = me(req);
  if (!userId) return res.status(401).json({ error: 'Not signed in' });
  try {
    const { recipients, messaging_scope } = await getAllowedMessageRecipients(req.user);
    res.json({ recipients, messaging_scope });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// POST /api/notifications/send -> send a direct message to another staff member
exports.sendMessage = async (req, res) => {
  const actorId = me(req);
  if (!actorId) return res.status(401).json({ error: 'Not signed in' });

  const { recipient_id, title, message, link } = req.body || {};
  if (!recipient_id || String(recipient_id) === actorId) {
    return res.status(400).json({ error: 'Valid recipient is required' });
  }
  if (!message || !String(message).trim()) {
    return res.status(400).json({ error: 'Message text is required' });
  }

  try {
    const { recipients: allowedRecipients } = await getAllowedMessageRecipients(req.user);
    const target = allowedRecipients.find((r) => String(r.id) === String(recipient_id));
    if (!target) {
      const allInternal = await getInternalStaffDirectory(req.user);
      const existsInStaff = allInternal.some((r) => String(r.id) === String(recipient_id));
      if (existsInStaff) {
        return res.status(403).json({ error: 'You do not have permission to message this staff member.' });
      }
      return res.status(404).json({ error: 'Recipient staff member not found' });
    }

    const senderName = req.user?.fullName || req.user?.full_name || req.user?.email || 'Staff';
    const senderDesig = req.user?.designation || req.user?.role || '';
    const actorDisplay = senderDesig ? `${senderName} (${senderDesig})` : senderName;

    const payload = {
      recipient_id: String(target.id),
      type: 'direct_message',
      title: title && String(title).trim() ? String(title).trim() : `Message from ${senderName}`,
      message: String(message).trim(),
      link: link || null,
      entity_type: 'direct_message',
      entity_id: actorId,
      actor_id: actorId,
      actor_name: actorDisplay,
    };

    const { data, error } = await supabase
      .from('notifications')
      .insert([payload])
      .select()
      .single();

    if (error) throw error;
    res.status(201).json({ success: true, item: data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// PUT /api/notifications/read-all
exports.markAllRead = async (req, res) => {
  const userId = me(req);
  if (!userId) return res.status(401).json({ error: 'Not signed in' });
  try {
    const { error } = await supabase.from('notifications')
      .update({ read_at: new Date().toISOString() })
      .eq('recipient_id', userId).is('read_at', null);
    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};
