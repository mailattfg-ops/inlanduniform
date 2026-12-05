const supabase = require('../config/supabase');
const { getAssignableSubordinates } = require('../utils/staffDirectory');

const getUserId = (req) => (req.user?.id != null ? String(req.user.id) : null);

const PRIORITY_RANK = {
  urgent: 0,
  high: 1,
  normal: 2,
};

function sortActiveTasks(tasks) {
  return [...tasks].sort((a, b) => {
    const hasA = Boolean(a.due_date);
    const hasB = Boolean(b.due_date);
    if (hasA && hasB) {
      const cmp = String(a.due_date).localeCompare(String(b.due_date));
      if (cmp !== 0) return cmp;
    } else if (hasA !== hasB) {
      return hasA ? -1 : 1;
    }

    const pA = PRIORITY_RANK[String(a.priority || 'normal').toLowerCase()] ?? 2;
    const pB = PRIORITY_RANK[String(b.priority || 'normal').toLowerCase()] ?? 2;
    if (pA !== pB) return pA - pB;

    return String(b.created_at || '').localeCompare(String(a.created_at || ''));
  });
}

async function syncCalendarDeliveriesForUser(req, userId) {
  try {
    const roleLower = String(req.user?.role || '').toLowerCase();
    const isAdmin =
      ['admin', 'super admin', 'superadmin', 'administrator'].includes(roleLower) ||
      (Array.isArray(req.user?.permissions) && req.user.permissions.includes('all'));

    // Sync upcoming / active quotation delivery dates within -14 to +60 days
    const now = new Date();
    const minDate = new Date(now.getTime() - 14 * 86400000).toISOString().split('T')[0];
    const maxDate = new Date(now.getTime() + 60 * 86400000).toISOString().split('T')[0];

    let qQuery = supabase
      .from('quotations')
      .select('id, quotation_no, title, status, expected_delivery_date, branch_id, organization_id')
      .not('expected_delivery_date', 'is', null)
      .gte('expected_delivery_date', minDate)
      .lte('expected_delivery_date', maxDate)
      .in('status', [
        'Approved',
        'Ops Approved',
        'Pending Customer Approval',
        'BM Approved',
        'Pending Ops Approval',
      ]);

    if (!isAdmin && req.user?.branch_id) {
      qQuery = qQuery.eq('branch_id', req.user.branch_id);
    }

    const { data: quotes, error: qErr } = await qQuery;
    if (qErr || !quotes || quotes.length === 0) return;

    const rowsToInsert = quotes.map((q) => {
      const dueStr = String(q.expected_delivery_date).split('T')[0];
      return {
        user_id: userId,
        title: `Delivery: ${q.quotation_no || `Quote #${q.id}`}${q.title ? ` — ${q.title}` : ''}`,
        description: `Scheduled delivery milestone (${q.status})`,
        category: 'delivery',
        priority: q.status === 'Approved' ? 'high' : 'normal',
        due_date: dueStr,
        source_type: 'quotation_delivery',
        source_key: `quotation_delivery:${q.id}`,
        link: `/marketing/quotations?id=${q.id}`,
        is_completed: false,
      };
    });

    // Check existing source_keys for this user so we never duplicate or overwrite completed state
    const sourceKeys = rowsToInsert.map((r) => r.source_key);
    const { data: existing } = await supabase
      .from('user_tasks')
      .select('source_key')
      .eq('user_id', userId)
      .in('source_key', sourceKeys);

    const existingSet = new Set((existing || []).map((e) => e.source_key));
    const missing = rowsToInsert.filter((r) => !existingSet.has(r.source_key));

    if (missing.length > 0) {
      await supabase.from('user_tasks').insert(missing);
    }
  } catch (err) {
    // Non-fatal: personal tasks still load even if delivery sync fails
    console.warn('Calendar delivery task sync warning:', err.message);
  }
}

// GET /api/tasks -> { active, history, counts }
exports.listTasks = async (req, res) => {
  const userId = getUserId(req);
  if (!userId) return res.status(401).json({ error: 'Not signed in' });

  try {
    await syncCalendarDeliveriesForUser(req, userId);

    const { data, error } = await supabase
      .from('user_tasks')
      .select('*')
      .eq('user_id', userId);

    if (error) {
      if (error.code === '42P01') {
        return res.json({
          active: [],
          history: [],
          counts: { active: 0, history: 0, overdue: 0, today: 0 },
        });
      }
      throw error;
    }

    const rows = data || [];
    const active = sortActiveTasks(rows.filter((r) => !r.is_completed));
    const history = [...rows.filter((r) => r.is_completed)].sort((a, b) =>
      String(b.completed_at || b.updated_at || '').localeCompare(
        String(a.completed_at || a.updated_at || '')
      )
    );

    const todayStr = new Date().toISOString().split('T')[0];
    const overdue = active.filter((t) => t.due_date && String(t.due_date).slice(0, 10) < todayStr).length;
    const today = active.filter((t) => t.due_date && String(t.due_date).slice(0, 10) === todayStr).length;

    res.json({
      active,
      history,
      counts: {
        active: active.length,
        history: history.length,
        overdue,
        today,
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// GET /api/tasks/assignable-staff -> subordinates under the signed-in user
exports.listAssignableStaff = async (req, res) => {
  const userId = getUserId(req);
  if (!userId) return res.status(401).json({ error: 'Not signed in' });
  try {
    const staff = await getAssignableSubordinates(req.user);
    res.json({ staff });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// POST /api/tasks -> create a personal task or assign one to a subordinate
exports.createTask = async (req, res) => {
  const userId = getUserId(req);
  if (!userId) return res.status(401).json({ error: 'Not signed in' });

  const { title, description, category, priority, due_date, link, assignee_id, source_type } = req.body || {};
  if (!title || !String(title).trim()) {
    return res.status(400).json({ error: 'Task title is required' });
  }

  try {
    let targetUserId = userId;
    let assignedById = null;
    let assignedByName = null;

    if (assignee_id && String(assignee_id) !== userId) {
      const subordinates = await getAssignableSubordinates(req.user);
      const target = subordinates.find((s) => String(s.id) === String(assignee_id));
      if (!target) {
        return res.status(403).json({
          error: 'You can only assign tasks to lower-hierarchy staff under you.',
        });
      }
      targetUserId = String(target.id);
      assignedById = userId;
      const actorName = req.user?.fullName || req.user?.full_name || req.user?.email || 'Manager';
      const actorDesig = req.user?.designation || req.user?.role || '';
      assignedByName = actorDesig ? `${actorName} (${actorDesig})` : actorName;
    }

    const basePayload = {
      user_id: targetUserId,
      title: String(title).trim(),
      description: description ? String(description).trim() : null,
      category: category || (assignedById ? 'assigned' : 'personal'),
      priority: ['urgent', 'high', 'normal'].includes(String(priority).toLowerCase())
        ? String(priority).toLowerCase()
        : 'normal',
      due_date: due_date ? String(due_date).slice(0, 10) : null,
      source_type: source_type === 'calendar' ? 'calendar' : 'manual',
      link: link || null,
      is_completed: false,
      completed_at: null,
    };

    const fullPayload = assignedById
      ? { ...basePayload, assigned_by_id: assignedById, assigned_by_name: assignedByName }
      : basePayload;

    let { data, error } = await supabase
      .from('user_tasks')
      .insert([fullPayload])
      .select()
      .single();

    if (error && assignedById && String(error.message || '').toLowerCase().includes('assigned_by')) {
      const fallback = await supabase
        .from('user_tasks')
        .insert([basePayload])
        .select()
        .single();
      data = fallback.data;
      error = fallback.error;
    }

    if (error) throw error;

    // Notify assignee when a task is delegated to them
    if (assignedById && targetUserId !== userId) {
      try {
        await supabase.from('notifications').insert([{
          recipient_id: targetUserId,
          type: 'task_assigned',
          title: `New Task Assigned: ${basePayload.title}`,
          message: basePayload.description || `Assigned by ${assignedByName}`,
          link: null,
          entity_type: 'user_task',
          entity_id: String(data.id),
          actor_id: userId,
          actor_name: assignedByName,
        }]);
      } catch (nErr) {
        console.warn('Task assignment notification warning:', nErr.message);
      }
    }

    res.status(201).json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// PATCH /api/tasks/:id/toggle -> mark done (moves to history) or reopen
exports.toggleTask = async (req, res) => {
  const userId = getUserId(req);
  if (!userId) return res.status(401).json({ error: 'Not signed in' });

  try {
    const { data: existing, error: fetchErr } = await supabase
      .from('user_tasks')
      .select('id, is_completed')
      .eq('id', req.params.id)
      .eq('user_id', userId)
      .single();

    if (fetchErr || !existing) {
      return res.status(404).json({ error: 'Task not found' });
    }

    const nextDone = !existing.is_completed;
    const { data, error } = await supabase
      .from('user_tasks')
      .update({
        is_completed: nextDone,
        completed_at: nextDone ? new Date().toISOString() : null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', req.params.id)
      .eq('user_id', userId)
      .select()
      .single();

    if (error) throw error;
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// DELETE /api/tasks/history -> clear completed history for current user
exports.clearHistory = async (req, res) => {
  const userId = getUserId(req);
  if (!userId) return res.status(401).json({ error: 'Not signed in' });

  try {
    const { error } = await supabase
      .from('user_tasks')
      .delete()
      .eq('user_id', userId)
      .eq('is_completed', true);

    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// DELETE /api/tasks/:id -> delete a task belonging to current user
exports.deleteTask = async (req, res) => {
  const userId = getUserId(req);
  if (!userId) return res.status(401).json({ error: 'Not signed in' });

  try {
    const { error } = await supabase
      .from('user_tasks')
      .delete()
      .eq('id', req.params.id)
      .eq('user_id', userId);

    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};
