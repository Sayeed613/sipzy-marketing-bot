import { enqueueTask, completeTask, failTask, createApprovalRequest, readTask } from './task-engine.js';
import { buildPolicyContext, policyCheckProposal, executeApprovedProposal } from './task-policy.js';
import { runInboundSalesAgent } from './inbound-sales-agent.js';
import { getDb } from '../db/index.js';
import { holdTask } from './task-engine.js';

/**
 * Enqueue an inbound sales task triggered by a WhatsApp inbound event.
 * Called from the existing webhook processing after the message is stored.
 * Best-effort: if enqueue fails, the webhook still returns success for the stored message.
 */
export function enqueueInboundSalesTask({ externalId, phone, normalizedPhone, body, enquiryId, conversationId, leadId } = {}) {
  return enqueueTask({
    idempotencyKey: `webhook:${externalId}`,
    agentType: 'inbound_sales',
    taskSubtype: 'classify_and_draft',
    targetType: 'whatsapp_event',
    targetId: externalId,
    phone,
    normalizedPhone,
    payload: {
      body,
      enquiryId,
      conversationId,
      leadId,
      source: 'whatsapp_inbound',
      receivedAt: new Date().toISOString(),
    },
    priority: 0,
    maxAttempts: 3,
    timeoutMs: 90000,
    abandonAfterMs: 180000,
  });
}

/**
 * Run an inbound sales task end-to-end: agent → policy → execute / approval.
 * Returns the task after processing.
 */
export async function runInboundSalesTask(taskId) {
  const task = readTask(taskId);
  if (!task || task.agent_type !== 'inbound_sales') {
    return failTask(taskId, 'Not an inbound_sales task', false);
  }

  const policyContext = buildPolicyContext({
    taskId: task.id,
    agentType: task.agent_type,
    phone: task.phone,
    normalizedPhone: task.normalized_phone,
  });

  let proposal;
  try {
    proposal = await runInboundSalesAgent({
      phone: task.phone,
      externalId: task.target_id,
      body: task.payload?.body || '',
      context: null,
    });
  } catch (err) {
    return failTask(taskId, `agent_error:${err.message}`, true);
  }

  const policyResult = policyCheckProposal({
    proposal,
    context: policyContext,
  });

  // Store the proposal on the task for audit/approval.
  const updated = recordProposal(taskId, proposal);
  if (!updated) {
    return failTask(taskId, 'failed_to_store_proposal', false);
  }

  if (policyResult.needsApproval.length > 0) {
    const reason = policyResult.needsApproval[0].reason;
    const request = createApprovalRequest({
      taskId,
      proposalSummary: {
        agent: proposal.agent,
        intent: proposal.intent,
        reply: proposal.reply ? proposal.reply.slice(0, 200) : null,
        proposedActions: proposal.proposedActions.map((a) => a.type),
        needsApproval: policyResult.needsApproval.map((n) => ({ type: n.action.type, reason: n.reason })),
      },
      requestedBy: 'orchestrator',
    });
    holdTask(taskId, `approval_required:${request.id}`);
    return updated;
  }

  if (policyResult.skipped.length > 0 && policyResult.autoExecutable.length === 0) {
    const execution = executeApprovedProposal({
      proposal,
      context: policyContext,
    });
    completeTask(taskId, {
      proposal,
      policy: policyResult,
      execution,
      outcome: 'no_executable_actions',
    });
    return readTask(taskId);
  }

  const execution = executeApprovedProposal({
    proposal,
    context: policyContext,
  });

  completeTask(taskId, {
    proposal,
    policy: policyResult,
    execution,
    outcome: 'completed',
  });

  return readTask(taskId);
}

function recordProposal(taskId, proposal) {
  const db = getDb();
  const now = new Date().toISOString();
  db.prepare(
    `UPDATE agent_tasks SET proposal = ?, status = 'proposal_ready', updated_at = ? WHERE id = ?`
  ).run(JSON.stringify(proposal), now, taskId);
  return readTask(taskId);
}

/**
 * Resolve an approval for a held inbound sales task.
 */
export async function approveInboundSalesTask(taskId, approvedBy = 'operator') {
  const task = readTask(taskId);
  if (!task) return null;

  const proposal = task.proposal;
  if (!proposal) return failTask(taskId, 'No proposal to approve', false);

  const approvalRequest = listApprovalRequests({ status: 'pending' })
    .find((r) => r.task_id === taskId);

  if (approvalRequest) {
    respondToApproval(approvalRequest.id, approvedBy, 'approved');
  }

  const policyContext = buildPolicyContext({
    taskId: task.id,
    agentType: task.agent_type,
    phone: task.phone,
    normalizedPhone: task.normalized_phone,
  });

  const execution = executeApprovedProposal({
    proposal,
    context: policyContext,
  });

  completeTask(taskId, {
    proposal,
    policy: policyCheckProposal({ proposal, context: policyContext }),
    execution,
    outcome: 'completed',
  });

  return readTask(taskId);
}

/**
 * Reject a held inbound sales task.
 */
export function rejectInboundSalesTask(taskId, rejectedBy = 'operator', reason = 'rejected_by_operator') {
  const task = readTask(taskId);
  if (!task) return null;
  const approvalRequest = listApprovalRequests({ status: 'pending' })
    .find((r) => r.task_id === taskId);
  if (approvalRequest) {
    respondToApproval(approvalRequest.id, rejectedBy, 'rejected');
  }
  return failTask(taskId, reason, false);
}

export default {
  enqueueInboundSalesTask,
  runInboundSalesTask,
  approveInboundSalesTask,
  rejectInboundSalesTask,
};
