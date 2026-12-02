import { Router } from 'express';
import { readTask, listTasks, listExecutions, createApprovalRequest, respondToApproval, listApprovalRequests, readApprovalRequest, resumeTask, holdTask, pauseAll, resumeAll, emergencyStop, startTask, claimTasks } from '../services/task-engine.js';
import { enqueueOutboundPipelineTask, enqueueCampaignRunTask, PIPELINE_AGENT_TYPE, LEAF_AGENT_TYPES } from '../services/sales-manager.js';
import { buildPolicyContext, policyCheckProposal, executeApprovedProposal } from '../services/task-policy.js';
import { listLeads, readLead } from '../services/leads.js';
import { listCustomers } from '../services/customers.js';
import { listRecentDraftQuotations } from '../services/analytics.js';
import { readQuotation } from '../services/quotations.js';
import { readOrder } from '../services/orders.js';
import { readConversation } from '../services/conversations.js';
import { findCustomerByPhone } from '../services/customers.js';
import { createLead } from '../services/leads.js';
import { createEnquiry } from '../services/enquiries.js';
import { buildContextForPhone, getRecentInboundMessages, hasExistingConversation } from '../services/customer-context.js';
import { runInboundSalesAgent } from '../services/inbound-sales-agent.js';
import { createActivity } from '../services/activity.js';
import { listSuppressions, findSuppressionForContact } from '../services/suppressions.js';
import { getResearchForLead } from '../services/market-research-agent.js';
import { getQualificationForLead } from '../services/lead-qualification-agent.js';
import { getFollowupForEnquiry } from '../services/followup-coordination-agent.js';
import { getDiscoveryByPlaceId } from '../services/lead-discovery-agent.js';
import { workerStatus, startWorker, stopWorker, pauseWorker, resumeWorker, emergencyStopWorker } from '../services/worker.js';
import crypto from 'node:crypto';

const router = Router();

// ── Pipeline / task listing ──────────────────────────────────────────────────

/**
 * GET /api/v3/outbound/tasks
 * List outbound tasks (pipelines + leaf tasks) with filters.
 */
router.get('/tasks', (req, res) => {
  try {
    const { status, agentType, targetType, targetId, limit = 100 } = req.query;
    const filters = {};
    if (status) filters.status = String(status);
    if (agentType) filters.agentType = String(agentType);
    if (targetType) filters.targetType = String(targetType);
    if (targetId) filters.targetId = String(targetId);
    const tasks = listTasks(filters);
    const page = tasks.slice(0, Math.max(1, Math.min(500, Number(limit) || 100)));
    return res.json({ tasks: page, total: tasks.length });
  } catch (err) {
    console.error('[sales-manager/tasks] error:', err.message);
    return res.status(500).json({ error: 'Internal error', code: 'internal_error' });
  }
});

// ── Agent statuses (worker + leaf agent health) ────────────────────────────

/**
 * GET /api/v3/outbound/agent-statuses
 * Return the current worker status plus per-agent-type task counts.
 */
router.get('/agent-statuses', (req, res) => {
  try {
    const worker = workerStatus();
    const byAgent = {};
    for (const type of LEAF_AGENT_TYPES) {
      const pending = listTasks({ agentType: type, status: 'pending' }).length;
      const running = listTasks({ agentType: type, status: 'running' }).length;
      const completed = listTasks({ agentType: type, status: 'completed' }).length;
      const hold = listTasks({ agentType: type, status: 'hold' }).length;
      const failed = listTasks({ agentType: type, status: 'dead_letter' }).length;
      byAgent[type] = { pending, running, completed, hold, failed };
    }
    // Pipeline tasks
    const pipelinePending = listTasks({ agentType: PIPELINE_AGENT_TYPE, status: 'pending' }).length;
    const pipelineRunning = listTasks({ agentType: PIPELINE_AGENT_TYPE, status: 'running' }).length;
    const pipelineCompleted = listTasks({ agentType: PIPELINE_AGENT_TYPE, status: 'completed' }).length;
    return res.json({
      worker,
      leafAgents: byAgent,
      pipeline: { pending: pipelinePending, running: pipelineRunning, completed: pipelineCompleted },
    });
  } catch (err) {
    console.error('[sales-manager/agent-statuses] error:', err.message);
    return res.status(500).json({ error: 'Internal error', code: 'internal_error' });
  }
});

// ── Campaign management ─────────────────────────────────────────────────────

/**
 * GET /api/v3/outbound/campaigns
 * List campaign runs (structural parent tasks) with summary.
 */
router.get('/campaigns', (req, res) => {
  try {
    const { status, limit = 100 } = req.query;
    const filters = {};
    if (status) filters.status = String(status);
    const tasks = listTasks({ ...filters, agentType: PIPELINE_AGENT_TYPE, taskSubtype: 'campaign_run' });
    const page = tasks.slice(0, Math.max(1, Math.min(500, Number(limit) || 100)));
    const enriched = page.map(task => {
      let leadIds = [];
      try {
        if (task.result) {
          const result = JSON.parse(task.result);
          leadIds = Array.isArray(result.leadIds) ? result.leadIds : [];
        }
      } catch {}
      return {
        ...task,
        leadIds,
        leadCount: leadIds.length,
      };
    });
    return res.json({ campaigns: enriched, total: tasks.length });
  } catch (err) {
    console.error('[sales-manager/campaigns] error:', err.message);
    return res.status(500).json({ error: 'Internal error', code: 'internal_error' });
  }
});

/**
 * GET /api/v3/outbound/campaigns/:id
 * Read a single campaign-run task with its lead list.
 */
router.get('/campaigns/:id', (req, res) => {
  try {
    const task = readTask(req.params.id);
    if (!task) return res.status(404).json({ error: 'Campaign not found', code: 'not_found' });
    if (task.agent_type !== PIPELINE_AGENT_TYPE || task.task_subtype !== 'campaign_run') {
      return res.status(400).json({ error: 'Not a campaign-run task', code: 'not_a_campaign' });
    }
    let leadIds = [];
    try {
      if (task.result) {
        const result = JSON.parse(task.result);
        leadIds = Array.isArray(result.leadIds) ? result.leadIds : [];
      }
    } catch {}
    const leads = leadIds.length ? listLeads({ ids: leadIds }) : [];
    return res.json({ campaign: task, leadIds, leads });
  } catch (err) {
    console.error('[sales-manager/campaigns/:id] error:', err.message);
    return res.status(500).json({ error: 'Internal error', code: 'internal_error' });
  }
});

// ── Task detail with child links ─────────────────────────────────────────────

/**
 * GET /api/v3/outbound/tasks/:id
 * Read a single task with its child task links and execution summary.
 */
router.get('/tasks/:id', (req, res) => {
  try {
    const task = readTask(req.params.id);
    if (!task) return res.status(404).json({ error: 'Task not found', code: 'not_found' });

    const children = [];
    if (task.result) {
      try {
        const result = JSON.parse(task.result);
        if (Array.isArray(result.children)) {
          for (const child of result.children) {
            const childTask = readTask(child.taskId);
            if (childTask) {
              children.push({
                taskId: childTask.id,
                agentType: childTask.agent_type,
                taskSubtype: childTask.task_subtype,
                status: childTask.status,
                stage: child.stage,
                createdAt: child.createdAt,
              });
            }
          }
        }
      } catch {}
    }

    const executions = listExecutions({ taskId: task.id, limit: 20 });

    return res.json({
      task,
      children,
      executions,
      isPipeline: task.agent_type === PIPELINE_AGENT_TYPE,
      leafAgentTypes: Array.from(LEAF_AGENT_TYPES),
    });
  } catch (err) {
    console.error('[sales-manager/tasks/:id] error:', err.message);
    return res.status(500).json({ error: 'Internal error', code: 'internal_error' });
  }
});

// ── Pipeline progress ────────────────────────────────────────────────────────

/**
 * GET /api/v3/outbound/pipelines/:id
 * Read a pipeline task with stage progress and child outcomes.
 */
router.get('/pipelines/:id', (req, res) => {
  try {
    const task = readTask(req.params.id);
    if (!task) return res.status(404).json({ error: 'Pipeline not found', code: 'not_found' });
    if (task.agent_type !== PIPELINE_AGENT_TYPE) {
      return res.status(400).json({ error: 'Not a pipeline task', code: 'not_a_pipeline' });
    }

    const stages = [
      { name: 'discovery', done: false },
      { name: 'research', done: false },
      { name: 'qualification', done: false },
      { name: 'outreach', done: false },
      { name: 'followup', done: false },
    ];

    let completedChildren = [];
    let failedChild = null;
    let leadSummary = null;
    let currentStage = 'discovery';

    if (task.result) {
      try {
        const result = JSON.parse(task.result);
        completedChildren = Array.isArray(result.completedChildren) ? result.completedChildren : [];
        failedChild = result.failedChild || null;
        leadSummary = result.leadSummary || null;
        currentStage = result.stage || 'discovery';
      } catch {}
    }

    for (const stage of stages) {
      stage.done = completedChildren.includes(stage.name);
      stage.current = currentStage === stage.name;
    }

    return res.json({
      pipeline: task,
      stages,
      completedChildren,
      failedChild,
      leadSummary,
      currentStage,
      children: (() => {
        const kids = [];
        if (task.result) {
          try {
            const result = JSON.parse(task.result);
            if (Array.isArray(result.children)) {
              for (const child of result.children) {
                const childTask = readTask(child.taskId);
                if (childTask) {
                  kids.push({
                    taskId: childTask.id,
                    agentType: childTask.agent_type,
                    taskSubtype: childTask.task_subtype,
                    status: childTask.status,
                    stage: child.stage,
                    createdAt: child.createdAt,
                  });
                }
              }
            }
          } catch {}
        }
        return kids;
      })(),
    });
  } catch (err) {
    console.error('[sales-manager/pipelines/:id] error:', err.message);
    return res.status(500).json({ error: 'Internal error', code: 'internal_error' });
  }
});

// ── Enqueue a new pipeline for a lead ─────────────────────────────────────────

/**
 * POST /api/v3/outbound/pipelines
 * Enqueue a new outbound pipeline for a lead.
 * The payload must include leadId and an idempotency key.
 */
router.post('/pipelines', async (req, res) => {
  try {
    const { idempotencyKey, leadId, city, category, externalId, name } = req.body || {};

    if (!idempotencyKey || !String(idempotencyKey).trim()) {
      return res.status(400).json({ error: 'idempotencyKey is required', code: 'missing_idempotency_key' });
    }
    if (!leadId || !String(leadId).trim()) {
      return res.status(400).json({ error: 'leadId is required', code: 'missing_lead_id' });
    }

    let existing = readTask(idempotencyKey);
    if (!existing) {
      const { getDb } = await import('../db/index.js');
      const db = getDb();
      const row = db.prepare('SELECT * FROM agent_tasks WHERE idempotency_key = ?').get(idempotencyKey?.trim());
      if (row) existing = rowToTask(row);
    }

    // If a terminal task already exists for this idempotency key, return it.
    if (existing && (existing.status === 'completed' || existing.status === 'failed' || existing.status === 'dead_letter')) {
      return res.status(200).json({
        task: readTask(existing.id),
        message: 'A terminal pipeline already exists for this idempotency key.',
      });
    }

    const task = enqueueOutboundPipelineTask({
      idempotencyKey: String(idempotencyKey).trim(),
      leadId: String(leadId).trim(),
      city: city || '',
      category: category || '',
      externalId: externalId || '',
      name: name || `Outbound pipeline for lead ${leadId}`,
    });

    return res.status(202).json({
      task_id: task.id,
      task_type: task.agent_type,
      task_subtype: task.task_subtype,
      status: task.status,
      lead_id: leadId,
      payload: task.payload,
      created_at: task.created_at,
      message: 'Outbound pipeline task accepted. The worker will execute it when enabled.',
    });
  } catch (err) {
    console.error('[sales-manager/pipelines] error:', err.message);
    return res.status(500).json({ error: 'Internal error', code: 'internal_error' });
  }
});

// ── Executions ────────────────────────────────────────────────────────────────

/**
 * GET /api/v3/outbound/executions
 * List execution log entries for outbound tasks.
 */
router.get('/executions', (req, res) => {
  try {
    const { agentType, outcome, taskId, limit = 100 } = req.query;
    const filters = {};
    if (agentType) filters.agentType = String(agentType);
    if (outcome) filters.outcome = String(outcome);
    if (taskId) filters.taskId = String(taskId);
    const executions = listExecutions(filters);
    const page = executions.slice(0, Math.max(1, Math.min(500, Number(limit) || 100)));
    return res.json({ executions: page, total: executions.length });
  } catch (err) {
    console.error('[sales-manager/executions] error:', err.message);
    return res.status(500).json({ error: 'Internal error', code: 'internal_error' });
  }
});

// ── Outreach drafts (Control Centre view) ────────────────────────────────────

/**
 * GET /api/v3/outbound/outreach-drafts
 * List recent draft quotations with lead info.
 */
router.get('/outreach-drafts', (req, res) => {
  try {
    const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 50));
    const drafts = listRecentDraftQuotations(limit);
    return res.json({ drafts, total: drafts.length });
  } catch (err) {
    console.error('[sales-manager/outreach-drafts] error:', err.message);
    return res.status(500).json({ error: 'Internal error', code: 'internal_error' });
  }
});

/**
 * GET /api/v3/outbound/outreach-drafts/:id
 * Read a single draft quotation with lead info.
 */
router.get('/outreach-drafts/:id', (req, res) => {
  try {
    const quotation = readQuotation(req.params.id);
    if (!quotation) return res.status(404).json({ error: 'Draft not found', code: 'not_found' });
    if (quotation.status !== 'draft') {
      return res.status(400).json({ error: 'Not a draft quotation', code: 'not_a_draft' });
    }
    const lead = quotation.lead_id ? readLead(quotation.lead_id) : null;
    return res.json({ quotation, lead });
  } catch (err) {
    console.error('[sales-manager/outreach-drafts/:id] error:', err.message);
    return res.status(500).json({ error: 'Internal error', code: 'internal_error' });
  }
});

// ── Approval requests ────────────────────────────────────────────────────────

/**
 * GET /api/v3/outbound/approvals
 * List pending approval requests for outbound tasks.
 */
router.get('/approvals', (req, res) => {
  try {
    const pending = listApprovalRequests({ status: 'pending' });
    return res.json({ approvals: pending });
  } catch (err) {
    console.error('[sales-manager/approvals] error:', err.message);
    return res.status(500).json({ error: 'Internal error', code: 'internal_error' });
  }
});

/**
 * POST /api/v3/outbound/approvals
 * Create a new approval request for a task.
 */
router.post('/approvals', (req, res) => {
  try {
    const { taskId, summary, requestedBy } = req.body || {};
    if (!taskId || !String(taskId).trim()) {
      return res.status(400).json({ error: 'taskId is required', code: 'missing_task_id' });
    }
    const task = readTask(taskId);
    if (!task) return res.status(404).json({ error: 'Task not found', code: 'not_found' });
    const request = createApprovalRequest({
      taskId,
      proposalSummary: summary || task.result?.summary || task.result?.proposalSummary || '',
      requestedBy: requestedBy || 'system',
    });
    return res.status(201).json({ approval: request });
  } catch (err) {
    console.error('[sales-manager/approvals] error:', err.message);
    return res.status(500).json({ error: 'Internal error', code: 'internal_error' });
  }
});

/**
 * GET /api/v3/outbound/approvals/:id
 * Read a single approval request.
 */
router.get('/approvals/:id', (req, res) => {
  try {
    const request = readApprovalRequest(req.params.id);
    if (!request) return res.status(404).json({ error: 'Approval request not found', code: 'not_found' });
    return res.json({ approval: request });
  } catch (err) {
    console.error('[sales-manager/approvals/:id] error:', err.message);
    return res.status(500).json({ error: 'Internal error', code: 'internal_error' });
  }
});

// ── Approve / reject an outbound task ─────────────────────────────────────────

/**
 * POST /api/v3/outbound/approvals/:requestId/respond
 * Respond to an outbound approval request (approve or reject).
 *
 * On approve: resolve the held task via the Sales Manager's executeTask so the
 * approved proposal is executed under policy.
 */
router.post('/approvals/:requestId/respond', async (req, res) => {
  try {
    const { response, respondedBy } = req.body || {};
    if (!response || !['approved', 'rejected'].includes(response)) {
      return res.status(400).json({ error: 'response must be approved or rejected', code: 'invalid_response' });
    }

    const request = readApprovalRequest(req.params.requestId);
    if (!request) return res.status(404).json({ error: 'Approval request not found', code: 'not_found' });

    const approvedBy = String(respondeBy || 'operator');
    if (response === 'approved') {
      respondToApproval(req.params.requestId, approvedBy, 'approved');
    } else {
      respondToApproval(req.params.requestId, approvedBy, 'rejected');
    }

    const task = readTask(request.task_id);
    if (!task) return res.status(404).json({ error: 'Task not found', code: 'not_found' });

    let result;
    if (task.agent_type === PIPELINE_AGENT_TYPE) {
      const sm = await import('../services/sales-manager.js');
      result = await sm.executeTask(request.task_id);
    } else if (LEAF_AGENT_TYPES.has(task.agent_type)) {
      const sm = await import('../services/sales-manager.js');
      result = await sm.executeTask(request.task_id);
    } else if (task.agent_type === 'inbound_sales') {
      const orchestrator = await import('../services/orchestrator.js');
      if (response === 'approved') {
        result = await orchestrator.approveInboundSalesTask(request.task_id, approvedBy);
      } else {
        result = orchestrator.rejectInboundSalesTask(request.task_id, approvedBy, 'rejected_by_operator');
      }
    } else {
      return res.status(400).json({ error: 'Unsupported task type', code: 'unsupported_type' });
    }

    return res.json({
      task: result || readTask(request.task_id),
      response,
      respondedBy: approvedBy,
    });
  } catch (err) {
    console.error('[sales-manager/approvals/:requestId/respond] error:', err.message);
    return res.status(500).json({ error: 'Internal error', code: 'internal_error' });
  }
});

// ── Campaign run enqueue (structural parent) ────────────────────────────────

/**
 * POST /api/v3/outbound/campaigns/run
 * Enqueue a campaign-run parent task. Expansion into per-lead workflows is
 * handled by the Sales Manager pipeline execution.
 */
router.post('/campaigns/run', (req, res) => {
  try {
    const { idempotencyKey, campaignId, leadIds, name } = req.body || {};

    if (!idempotencyKey || !String(idempotencyKey).trim()) {
      return res.status(400).json({ error: 'idempotencyKey is required', code: 'missing_idempotency_key' });
    }

    const task = enqueueCampaignRunTask({
      idempotencyKey: String(idempotencyKey).trim(),
      campaignId: campaignId || '',
      leadIds: Array.isArray(leadIds) ? leadIds : [],
      name: name || `Campaign run ${campaignId || 'untitled'}`,
    });

    return res.status(202).json({
      task_id: task.id,
      task_type: task.agent_type,
      task_subtype: task.task_subtype,
      status: task.status,
      campaign_id: campaignId || '',
      payload: task.payload,
      created_at: task.created_at,
      message: 'Campaign run task accepted.',
    });
  } catch (err) {
    console.error('[sales-manager/campaigns/run] error:', err.message);
    return res.status(500).json({ error: 'Internal error', code: 'internal_error' });
  }
});

// ── Customer details (Control Centre view) ──────────────────────────────────

/**
 * GET /api/v3/outbound/customers
 * List customers with optional phone search.
 */
router.get('/customers', (req, res) => {
  try {
    const { phone, limit = 100 } = req.query;
    let customers;
    if (phone) {
      const found = findCustomerByPhone(String(phone));
      customers = found ? [found] : [];
    } else {
      customers = listCustomers({ limit: Math.max(1, Math.min(500, Number(limit) || 100)) });
    }
    return res.json({ customers, total: customers.length });
  } catch (err) {
    console.error('[sales-manager/customers] error:', err.message);
    return res.status(500).json({ error: 'Internal error', code: 'internal_error' });
  }
});

/**
 * GET /api/v3/outbound/customers/:phone — full customer + context + latest conversation
 */
router.get('/customers/:phone', async (req, res) => {
  try {
    const phone = String(req.params.phone).trim();
    if (!phone) return res.status(400).json({ error: 'phone is required', code: 'missing_phone' });

    const customer = findCustomerByPhone(phone);
    if (!customer) return res.status(404).json({ error: 'Customer not found', code: 'not_found' });

    const context = buildContextForPhone(phone);
    const recentMessages = getRecentInboundMessages(phone, 20);
    const hasConversation = hasExistingConversation(phone);
    const latestConversation = hasConversation ? readConversation(
      (await import('../services/conversations.js')).listConversations({ phone, limit: 1 })[0]?.id
    ) : null;

    return res.json({
      customer,
      context,
      recentInboundMessages: recentMessages,
      hasConversation,
      latestConversation,
    });
  } catch (err) {
    console.error('[sales-manager/customers/:phone] error:', err.message);
    return res.status(500).json({ error: 'Internal error', code: 'internal_error' });
  }
});

// ── Pause / resume / emergency stop (Control Centre) ────────────────────────

/**
 * POST /api/v3/outbound/pause
 * Pause all pending/hold tasks via the task engine's pauseAll.
 * Persists the reason on the engine-paused tasks so resumeAll only
 * resumes tasks that were paused by the engine (not operator holds).
 */
router.post('/pause', async (req, res) => {
  try {
    const reason = String(req.body?.reason || 'operator_pause').trim();
    const paused = pauseAll(reason);
    const count = Array.isArray(paused) ? paused.length : 0;
    return res.json({ paused: count, reason, status: 'paused' });
  } catch (err) {
    console.error('[sales-manager/pause] error:', err.message);
    return res.status(500).json({ error: 'Internal error', code: 'internal_error' });
  }
});

/**
 * POST /api/v3/outbound/resume
 * Resume engine-paused tasks that were paused by the engine (hold_reason
 * = 'operator_pause'). Other operator holds are not resumed automatically.
 */
router.post('/resume', async (req, res) => {
  try {
    const resumed = resumeAll();
    const count = Array.isArray(resumed) ? resumed.length : 0;
    return res.json({ resumed: count, status: 'resumed' });
  } catch (err) {
    console.error('[sales-manager/resume] error:', err.message);
    return res.status(500).json({ error: 'Internal error', code: 'internal_error' });
  }
});

/**
 * POST /api/v3/outbound/emergency-stop
 * Emergency-stop: hold newly claimable tasks and mark stale running tasks
 * (last_heartbeat_at older than 1 minute OR NULL) as held so they are
 * reclaimed by the next recoverAbandoned pass.
 *
 * Does not require SCHEDULER_ENABLED=true. Persists global execution-control
 * state in the agent_tasks table (status + hold_reason).
 */
router.post('/emergency-stop', async (req, res) => {
  try {
    const reason = String(req.body?.reason || 'operator_emergency_stop').trim();
    const stopped = emergencyStop(reason);
    const count = Array.isArray(stopped) ? stopped.length : 0;
    return res.json({ stopped: count, reason, status: 'emergency_stopped' });
  } catch (err) {
    console.error('[sales-manager/emergency-stop] error:', err.message);
    return res.status(500).json({ error: 'Internal error', code: 'internal_error' });
  }
});

// ── Errors and retries view ──────────────────────────────────────────────────

/**
 * GET /api/v3/outbound/errors
 * List tasks in dead_letter or hold status (errors + retries view).
 */
router.get('/errors', (req, res) => {
  try {
    const { status, agentType, limit = 100 } = req.query;
    const filters = {};
    if (status) filters.status = String(status);
    if (agentType) filters.agentType = String(agentType);
    // Focus on dead_letter and hold by default if no status given.
    if (!status) {
      filters.status = 'dead_letter';
    }
    let tasks = listTasks(filters);
    if (!status) {
      const holdTasks = listTasks({ ...filters, status: 'hold' });
      tasks = tasks.concat(holdTasks);
    }
    const page = tasks.slice(0, Math.max(1, Math.min(500, Number(limit) || 100)));
    return res.json({ errors: page, total: tasks.length });
  } catch (err) {
    console.error('[sales-manager/errors] error:', err.message);
    return res.status(500).json({ error: 'Internal error', code: 'internal_error' });
  }
});

export default router;
