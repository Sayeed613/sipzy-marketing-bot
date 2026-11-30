import { Router } from 'express';
import { listConversations, readConversation } from '../services/conversations.js';
import { buildContextForPhone, getRecentInboundMessages, hasExistingConversation } from '../services/customer-context.js';
import { listTasks, readTask } from '../services/task-engine.js';
import { listApprovalRequests } from '../services/task-engine.js';
import { runInboundSalesAgent } from '../services/inbound-sales-agent.js';

const router = Router();

// Helper: build a dashboard view for a conversation
async function buildDashboardView(conversation, phone) {
  const context = buildContextForPhone(phone);
  const agentResult = await runInboundSalesAgent({ phone, context });

  // Find the latest task for this conversation
  const tasks = listTasks({ targetType: 'conversation', targetId: conversation.id, limit: 1 });
  const latestTask = tasks[0] || null;

  // Find pending approval requests for this conversation's tasks
  const approvalRequests = listApprovalRequests({})
    .filter(r => r.task_id === latestTask?.id);

  return {
    conversation,
    customerContext: context,
    agentClassification: {
      intent: agentResult.intent,
      classification: agentResult.classification,
      reason: agentResult.reason,
    },
    extractedRequirements: agentResult.requirements,
    productInfo: agentResult.productInfo,
    suggestedReply: agentResult.reply,
    proposedNextActions: agentResult.proposedActions,
    nextTasks: agentResult.nextTasks,
    taskStatus: latestTask ? {
      id: latestTask.id,
      status: latestTask.status,
      agentType: latestTask.agent_type,
      taskSubtype: latestTask.task_subtype,
      outcome: latestTask.result?.outcome,
      proposedActions: latestTask.proposal?.proposedActions,
      createdAt: latestTask.created_at,
      updatedAt: latestTask.updated_at,
    } : null,
    pendingApprovals: approvalRequests.map(r => ({
      id: r.id,
      taskId: r.task_id,
      status: r.response_at ? 'resolved' : 'pending',
      responseAt: r.response_at,
      summary: r.proposal_summary,
      requestedBy: r.requested_by,
    })),
  };
}


// GET /api/v3/inbound-conversations?status=&limit=&page=
router.get('/conversations', (req, res) => {
  try {
    const { status, limit, page } = req.query;
    const filter = {};
    if (status) filter.status = String(status);
    if (limit) filter.limit = Number(limit);
    const conversations = listConversations(filter);
    return res.json({ success: true, data: conversations, meta: { count: conversations.length } });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/v3/inbound-conversations/:id
router.get('/conversations/:id', (req, res) => {
  try {
    const conversation = readConversation(req.params.id);
    if (!conversation) return res.status(404).json({ success: false, error: 'Conversation not found' });
    return res.json({ success: true, data: conversation });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/v3/inbound/dashboard/:conversationId — full Control Centre view
router.get('/dashboard/:conversationId', async (req, res) => {
  try {
    const conversation = readConversation(req.params.conversationId);
    if (!conversation) return res.status(404).json({ success: false, error: 'Conversation not found' });
    const dashboard = await buildDashboardView(conversation, conversation.phone);
    return res.json({ success: true, data: dashboard });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/v3/inbound/dashboard?phone= — dashboard for the latest conversation of a phone
router.get('/dashboard', async (req, res) => {
  try {
    const { phone } = req.query;
    if (!phone) return res.status(400).json({ success: false, error: 'phone is required' });
    const conversations = listConversations({ phone, limit: 1 });
    if (!conversations.length) return res.status(404).json({ success: false, error: 'No conversations found for this phone' });
    const dashboard = await buildDashboardView(conversations[0], phone);
    return res.json({ success: true, data: dashboard });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/v3/customer-context?phone=
router.get('/customer-context', (req, res) => {
  try {
    const { phone } = req.query;
    if (!phone) return res.status(400).json({ success: false, error: 'phone is required' });
    const context = buildContextForPhone(String(phone));
    if (!context) return res.status(404).json({ success: false, error: 'No customer context found for this phone' });
    return res.json({ success: true, data: context });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/v3/tasks?status=&agent_type=&limit=
router.get('/tasks', (req, res) => {
  try {
    const { status, agent_type, limit } = req.query;
    const filter = {};
    if (status) filter.status = String(status);
    if (agent_type) filter.agent_type = String(agent_type);
    if (limit) filter.limit = Number(limit);
    const tasks = listTasks(filter);
    return res.json({ success: true, data: tasks, meta: { count: tasks.length } });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/v3/tasks/:id
router.get('/tasks/:id', (req, res) => {
  try {
    const task = readTask(req.params.id);
    if (!task) return res.status(404).json({ success: false, error: 'Task not found' });
    return res.json({ success: true, data: task });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/v3/approval-requests?status=
router.get('/approval-requests', (req, res) => {
  try {
    const { status } = req.query;
    const filter = {};
    if (status) filter.status = String(status);
    const requests = listApprovalRequests(filter);
    return res.json({ success: true, data: requests, meta: { count: requests.length } });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

export default router;
