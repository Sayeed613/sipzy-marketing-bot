import { readTask, completeTask, failTask, createApprovalRequest, holdTask, resumeTask, listTasks, listExecutionsForTask, listApprovalRequests, respondToApproval } from './task-engine.js';
import { buildPolicyContext, policyCheckProposal, executeApprovedProposal } from './task-policy.js';
import { getDb } from '../db/index.js';
import {
  runLeadDiscoveryAgent,
  getDiscoveryByPlaceId,
} from './lead-discovery-agent.js';
import {
  runMarketResearchAgent,
  getResearchForLead,
} from './market-research-agent.js';
import {
  runLeadQualificationAgent,
  getQualificationForLead,
} from './lead-qualification-agent.js';
import {
  runOutreachDraftingAgent,
} from './outreach-drafting-agent.js';
import {
  runFollowupCoordinationAgent,
  getFollowupForEnquiry,
} from './followup-coordination-agent.js';

/**
 * Phase 4.6 — Sales Manager (Outbound Pipeline Orchestrator).
 *
 * Coordinates the existing outbound agents into one executable pipeline:
 *   Lead Discovery → Market Research → Lead Qualification → Outreach Drafting → Follow-up Coordination
 *
 * Reuses the existing leaf agent services directly (no duplication).
 * Reuses the existing task engine, policy engine and CRM.
 * Preserves safety config: WHATSAPP_SENDING_ENABLED=false, DRY_RUN=true,
 * AI_PAID_CALLS_ENABLED=false — the manager never changes these.
 *
 * Task taxonomy (stored in agent_tasks.agent_type):
 *   Pipeline (parent) : 'outbound_pipeline'
 *     task_subtype    : 'campaign_run' | 'lead_workflow'
 *   Leaf (child)      : 'lead_discovery' | 'market_research' | 'lead_qualification'
 *                        | 'outreach_drafting' | 'followup_coordination'
 *
 * Pipeline tasks persist execution state on the task result so recovery is
 * possible after restarts: stage, children[], completedChildren[], failure.
 *
 * This module does NOT start any background process. Workers must claim and
 * execute tasks explicitly (see worker.js).
 */

export const PIPELINE_AGENT_TYPE = 'outbound_pipeline';
export const LEAF_AGENT_TYPES = new Set([
  'lead_discovery',
  'market_research',
  'lead_qualification',
  'outreach_drafting',
  'followup_coordination',
]);

const PIPELINE_STAGES = [
  'discovery',
  'research',
  'qualification',
  'outreach',
  'followup',
];

// ── Helpers ──────────────────────────────────────────────────────────────────

function parseJson(value, fallback) {
  try { return value ? JSON.parse(value) : fallback; } catch { return fallback; }
}

function nowIso() {
  return new Date().toISOString();
}

function pipelineTaskRecords(taskId) {
  const task = readTask(taskId);
  if (!task) return null;
  return {
    task,
    stage: parseJson(task.result?.stage, 'discovery'),
    children: parseJson(task.result?.children, []),
    completedChildren: parseJson(task.result?.completedChildren, []),
    failedChild: parseJson(task.result?.failedChild, null),
    failureReason: parseJson(task.result?.failureReason, null),
    trace: parseJson(task.result?.trace, []),
  };
}

function syntheticId(prefix, seed) {
  // Keep child task ids stable / derivable for debugging while still unique.
  return `${prefix}:${seed}`;
}

// ── Pipeline task creation ───────────────────────────────────────────────────

/**
 * Enqueue an outbound pipeline task for a lead.
 * The pipeline will sequence discovery → research → qualification → outreach → followup
 * for that lead, emitting child leaf tasks and waiting for each to reach a terminal
 * state before progressing.
 *
 * Idempotent by idempotencyKey: if a terminal pipeline already exists for the key,
 * returns it without creating new children.
 */
export function enqueueOutboundPipelineTask({
  idempotencyKey,
  leadId,
  city,
  category,
  externalId,
  name,
} = {}) {
  if (!idempotencyKey) {
    throw new Error('enqueueOutboundPipelineTask requires idempotencyKey');
  }
  if (!leadId) {
    throw new Error('enqueueOutboundPipelineTask requires leadId');
  }

  const payload = {
    leadId,
    city: city || '',
    category: category || '',
    externalId: externalId || '',
    name: name || `Outbound pipeline for lead ${leadId}`,
    staged: PIPELINE_STAGES.slice(),
  };

  // If a terminal pipeline already exists for this idempotency key, return it.
  const existing = getDb().prepare('SELECT * FROM agent_tasks WHERE idempotency_key = ?').get(idempotencyKey);
  if (existing && (existing.status === 'completed' || existing.status === 'failed' || existing.status === 'dead_letter')) {
    return readTask(existing.id);
  }

  const id = cryptoRandomUuid();
  const now = nowIso();
  getDb().prepare(
    `INSERT INTO agent_tasks
      (id, idempotency_key, agent_type, task_subtype, target_type, target_id,
       payload, status, priority, max_attempts, timeout_ms, abandon_after_ms,
       created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    idempotencyKey,
    PIPELINE_AGENT_TYPE,
    'lead_workflow',
    'lead',
    leadId,
    JSON.stringify(payload),
    0,
    5,
    300000,
    600000,
    now,
    now,
  );

  return readTask(id);
}

/**
 * Enqueue a campaign-level pipeline run. A campaign run is a parent task that can
 * later be expanded into per-lead child pipeline tasks by the orchestrator policy.
 * For now this is a structural parent; execution still dispatches to per-lead workflows.
 */
export function enqueueCampaignRunTask({
  idempotencyKey,
  campaignId,
  leadIds = [],
  name,
} = {}) {
  if (!idempotencyKey) {
    throw new Error('enqueueCampaignRunTask requires idempotencyKey');
  }
  const payload = {
    campaignId: campaignId || '',
    name: name || `Campaign run ${campaignId || 'untitled'}`,
    leadIds,
    staged: PIPELINE_STAGES.slice(),
  };
  const existing = getDb().prepare('SELECT * FROM agent_tasks WHERE idempotency_key = ?').get(idempotencyKey);
  if (existing && (existing.status === 'completed' || existing.status === 'failed' || existing.status === 'dead_letter')) {
    return readTask(existing.id);
  }

  const id = cryptoRandomUuid();
  const now = nowIso();
  getDb().prepare(
    `INSERT INTO agent_tasks
      (id, idempotency_key, agent_type, task_subtype, target_type, target_id,
       payload, status, priority, max_attempts, timeout_ms, abandon_after_ms,
       created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    idempotencyKey,
    PIPELINE_AGENT_TYPE,
    'campaign_run',
    'campaign',
    campaignId || '',
    JSON.stringify(payload),
    0,
    5,
    300000,
    600000,
    now,
    now,
  );

  return readTask(id);
}

// ── Leaf execution (reuses existing agents) ───────────────────────────────────

/**
 * Execute a single leaf outbound task.
 *
 * Reuses the existing leaf agent functions directly. Records the agent result
 * as the task proposal, runs policy, and either completes or holds for approval.
 *
 * Leaf tasks for outbound generally return proposedActions: [] and
 * approvalRequired: false, so they complete immediately. Where a leaf proposes
 * a real CRM action (e.g. draft quotation), policy governs approval.
 */
export async function executeLeafTask(taskId) {
  const task = readTask(taskId);
  if (!task) {
    return failTask(taskId, 'Task not found', false);
  }
  if (!LEAF_AGENT_TYPES.has(task.agent_type)) {
    return failTask(taskId, `Not a leaf outbound task: ${task.agent_type}`, false);
  }

  const startTime = Date.now();
  const result = await runLeafAgentForTask(task);
  const latencyMs = Date.now() - startTime;

  // Store the agent result as the task proposal for auditability.
  const proposal = leafResultToProposal(task, result);
  const updated = recordProposal(taskId, proposal);
  if (!updated) {
    return failTask(taskId, 'failed_to_store_proposal', false);
  }

  const policyContext = buildPolicyContext({
    taskId: task.id,
    agentType: task.agent_type,
    phone: task.phone,
    normalizedPhone: task.normalized_phone,
    leadId: task.target_id,
    phoneFromPayload: result.metadata?.phone || null,
  });

  const policyResult = policyCheckProposal({ proposal, context: policyContext });

  if (policyResult.needsApproval.length > 0) {
    const reason = policyResult.needsApproval[0].reason;
    const request = createApprovalRequest({
      taskId,
      proposalSummary: {
        agent: proposal.agent,
        intent: proposal.intent,
        classification: proposal.classification,
        proposedActions: proposal.proposedActions.map((a) => a.type),
        needsApproval: policyResult.needsApproval.map((n) => ({ type: n.action.type, reason: n.reason })),
        leadId: task.target_id,
      },
      requestedBy: 'sales_manager',
    });
    holdTask(taskId, `approval_required:${request.id}`);
    return updated;
  }

  const execution = executeApprovedProposal({ proposal, context: policyContext });

  return completeTask(taskId, {
    proposal,
    policy: policyResult,
    execution,
    outcome: execution.outcome === 'executed' ? 'completed' : 'no_executable_actions',
    latencyMs,
  });
}

/**
 * Run the appropriate leaf agent for the task and return its raw result.
 */
async function runLeafAgentForTask(task) {
  switch (task.agent_type) {
    case 'lead_discovery': {
      return runLeadDiscoveryAgent({
        city: task.payload?.city || '',
        category: task.payload?.category || '',
        limit: task.payload?.limit || 20,
        externalId: task.id,
      });
    }
    case 'market_research': {
      return runMarketResearchAgent(task.target_id);
    }
    case 'lead_qualification': {
      return runLeadQualificationAgent(task.target_id);
    }
    case 'outreach_drafting': {
      return runOutreachDraftingAgent(task.target_id, task.payload || {});
    }
    case 'followup_coordination': {
      return runFollowupCoordinationAgent({
        leadId: task.target_id,
        enquiryId: task.payload?.enquiryId || null,
        followUpDate: task.payload?.followUpDate || null,
      });
    }
    default:
      throw new Error(`Unsupported leaf agent_type: ${task.agent_type}`);
  }
}

/**
 * Map a leaf agent result to a proposal-shaped object for policy + audit.
 */
function leafResultToProposal(task, result) {
  const proposedActions = Array.isArray(result.proposedActions) ? result.proposedActions : [];

  // Translate review_leads (an informational flag from discovery) into a safe,
  // no-op proposed action the policy layer already tolerates.
  const safeProposedActions = proposedActions.map((action) => {
    if (action.type === 'review_leads') {
      return { type: 'review_leads', fields: action.fields || {} };
    }
    return action;
  });

  return {
    agent: result.agent || task.agent_type,
    intent: result.intent || task.task_subtype,
    classification: result.classification || 'completed',
    reply: result.reply || null,
    requirements: result.requirements || {},
    productInfo: result.productInfo || null,
    research: 'research' in result ? result.research : null,
    qualification: 'qualification' in result ? result.qualification : null,
    quotationId: 'quotationId' in result ? result.quotationId : null,
    followUpDate: 'followUpDate' in result ? result.followUpDate : null,
    proposedActions: safeProposedActions,
    approvalRequired: Boolean(result.approvalRequired),
    approvalReason: result.approvalReason || null,
    nextTasks: Array.isArray(result.nextTasks) ? result.nextTasks : [],
    reason: result.reason || null,
    metadata: result.metadata || {},
  };
}

function recordProposal(taskId, proposal) {
  const db = getDb();
  const now = nowIso();
  db.prepare(
    `UPDATE agent_tasks SET proposal = ?, status = 'proposal_ready', updated_at = ? WHERE id = ?`
  ).run(JSON.stringify(proposal), now, taskId);
  return readTask(taskId);
}

// ── Pipeline execution ───────────────────────────────────────────────────────

/**
 * Execute an outbound_pipeline task.
 *
 * A pipeline task sequences the five leaf stages for a single lead. Each stage
 * is executed by enqueuing (or finding an existing) leaf task and waiting for it
 * to reach a terminal status before progressing. Child task ids and results are
 * recorded on the parent result for traceability.
 *
 * This is the core "connect the pipeline" implementation for Priority 3.
 */
export async function executePipelineTask(taskId) {
  const task = readTask(taskId);
  if (!task) {
    return failTask(taskId, 'Pipeline task not found', false);
  }
  if (task.agent_type !== PIPELINE_AGENT_TYPE) {
    return failTask(taskId, `Not an outbound_pipeline task: ${task.agent_type}`, false);
  }

  const records = pipelineTaskRecords(taskId);
  if (!records) {
    return failTask(taskId, 'Failed to read pipeline state', false);
  }

  const { task: pipelineTask, stage, children, completedChildren, failedChild, failureReason, trace } = records;

  // If the pipeline already terminal, do not re-execute.
  if (pipelineTask.status === 'completed' || pipelineTask.status === 'failed' || pipelineTask.status === 'dead_letter') {
    return readTask(taskId);
  }

  // Resume from the first incomplete stage.
  const nextStage = PIPELINE_STAGES.find((s) => !completedChildren.includes(s));
  if (!nextStage) {
    // All stages completed.
    return completePipeline(taskId, {
      stage: 'completed',
      children,
      completedChildren,
      failedChild: null,
      failureReason: null,
      trace: trace.concat([{ stage: 'completed', at: nowIso() }]),
    });
  }

  // Execute the next stage by ensuring a leaf task exists and waiting for it.
  let stageResult;
  try {
    stageResult = await executePipelineStage(taskId, nextStage, pipelineTask);
  } catch (err) {
    return failTask(taskId, `pipeline_stage_error:${err.message}`, false);
  }
  if (stageResult.status === 'failed' || stageResult.status === 'dead_letter') {
    return completePipeline(taskId, {
      stage: nextStage,
      children,
      completedChildren,
      failedChild: nextStage,
      failureReason: stageResult.error || `Stage ${nextStage} failed`,
      trace: trace.concat([{ stage: nextStage, status: stageResult.status, at: nowIso() }]),
    });
  }

  // If the stage is still waiting on its leaf task, do not mark it complete.
  // The worker will execute the leaf; the next pipeline pass continues from here.
  if (stageResult.status === 'waiting') {
    return readTask(taskId);
  }

  // Stage succeeded (or is terminal completed). Mark it complete.
  const updated = completePipelineStage(taskId, nextStage, stageResult);
  return updated;
}

/**
 * Ensure a leaf task exists for the given stage and wait for it to reach a
 * terminal status. Returns the terminal leaf task.
 */
async function executePipelineStage(parentTaskId, stage, pipelineTask) {
  const leafTask = await ensureLeafTaskForStage(parentTaskId, stage, pipelineTask);
  if (!leafTask) {
    return { status: 'failed', error: `Failed to create leaf task for stage ${stage}` };
  }

  // If the leaf is already terminal, return it immediately.
  if (isLeafTerminal(leafTask)) {
    return leafTask;
  }

  // The leaf is pending/claimed/running. Execution is delegated to the worker:
  // this pipeline pass records that it is waiting and returns a "waiting" marker
  // so the parent does not block the worker indefinitely. The worker will pick up
  // the leaf task directly and complete it; the next pipeline pass continues.
  await markPipelineWaiting(parentTaskId, stage, leafTask.id);
  return { status: 'waiting', leafTaskId: leafTask.id, leafTask };
}

/**
 * Create or locate the leaf task for a pipeline stage.
 *
 * Idempotent: if a terminal leaf task already exists for this stage + lead, reuse it.
 * Otherwise enqueue a fresh leaf task (the existing outbound routes already define the
 * same task shapes; we reuse them here directly rather than via HTTP).
 */
async function ensureLeafTaskForStage(parentTaskId, stage, pipelineTask) {
  const leadId = pipelineTask.target_id;
  if (!leadId) {
    return null;
  }

  const leafAgentType = stageToLeafAgentType(stage);
  const leafSubtype = stageToLeafSubtype(stage);
  const idempotencyKey = `pipeline:${parentTaskId}:${stage}`;

  // Look for an existing leaf task for this stage on this lead.
  const existing = getDb().prepare(
    `SELECT * FROM agent_tasks
     WHERE agent_type = ? AND target_id = ? AND task_subtype = ?
     ORDER BY created_at DESC LIMIT 1`
  ).get(leafAgentType, leadId, leafSubtype);

  if (existing) {
    if (isLeafTerminal(existing)) {
      return existing;
    }
    // Re-enqueue is not safe for a non-terminal existing leaf owned by another
    // pipeline pass; instead ensure it is pending so the worker can pick it up.
    if (existing.status === 'hold') {
      // Revive a held leaf that was paused globally.
      getDb().prepare(
        `UPDATE agent_tasks SET status = 'pending', hold_reason = NULL, updated_at = ? WHERE id = ?`
      ).run(nowIso(), existing.id);
    }
    return readTask(existing.id);
  }

  // Create the leaf task directly (reuses the same shapes the outbound routes use).
  const leafId = cryptoRandomUuid();
  const now = nowIso();
  const payload = leafPayloadForStage(stage, pipelineTask);
  getDb().prepare(
    `INSERT INTO agent_tasks
      (id, idempotency_key, agent_type, task_subtype, target_type, target_id,
       phone, normalized_phone, payload, status, priority, max_attempts,
       timeout_ms, abandon_after_ms, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`
  ).run(
    leafId,
    idempotencyKey,
    leafAgentType,
    leafSubtype,
    'lead',
    leadId,
    pipelineTask.phone || '',
    pipelineTask.normalized_phone || '',
    JSON.stringify(payload),
    0,
    3,
    60000,
    180000,
    now,
    now,
  );

  // Link the child to the parent for traceability.
  appendChild(parentTaskId, leafId, stage);

  return readTask(leafId);
}

function stageToLeafAgentType(stage) {
  switch (stage) {
    case 'discovery':
      return 'lead_discovery';
    case 'research':
      return 'market_research';
    case 'qualification':
      return 'lead_qualification';
    case 'outreach':
      return 'outreach_drafting';
    case 'followup':
      return 'followup_coordination';
    default:
      throw new Error(`Unknown pipeline stage: ${stage}`);
  }
}

function stageToLeafSubtype(stage) {
  switch (stage) {
    case 'discovery':
      return 'discover';
    case 'research':
      return 'research';
    case 'qualification':
      return 'qualify';
    case 'outreach':
      return 'draft_quotation';
    case 'followup':
      return 'schedule_followup';
    default:
      throw new Error(`Unknown pipeline stage: ${stage}`);
  }
}

function leafPayloadForStage(stage, pipelineTask) {
  const payload = { leadId: pipelineTask.target_id };
  switch (stage) {
    case 'discovery':
      return {
        ...payload,
        city: pipelineTask.payload?.city || '',
        category: pipelineTask.payload?.category || '',
        limit: 20,
        externalId: pipelineTask.idempotency_key,
      };
    case 'research':
      return { ...payload, city: pipelineTask.payload?.city || '', category: pipelineTask.payload?.category || '' };
    case 'qualification':
      return { ...payload };
    case 'outreach':
      return {
        ...payload,
        business_name: pipelineTask.payload?.business_name || '',
        enquiryId: null,
        conversationId: null,
        productType: pipelineTask.payload?.category || '',
        notes: `Draft quotation prepared by SIPZY outbound pipeline for lead ${pipelineTask.target_id}. Prices to be confirmed by the SIPZY team.`,
      };
    case 'followup':
      return {
        ...payload,
        followUpDate: new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString(),
      };
    default:
      return payload;
  }
}

function isLeafTerminal(task) {
  return task.status === 'completed' || task.status === 'failed' || task.status === 'dead_letter';
}

/**
 * Record that the pipeline is waiting on a child leaf task.
 * Stored on the parent result so recovery can continue later.
 */
async function markPipelineWaiting(parentTaskId, stage, childTaskId) {
  const db = getDb();
  const now = nowIso();
  const result = parseJson(db.prepare('SELECT result FROM agent_tasks WHERE id = ?').get(parentTaskId)?.result, {});
  db.prepare(
    `UPDATE agent_tasks
     SET result = ?, updated_at = ?
     WHERE id = ?`
  ).run(
    JSON.stringify({
      ...result,
      stage,
      waitingOnChild: childTaskId,
      waitingAt: now,
      trace: result.trace || [],
    }),
    now,
    parentTaskId,
  );
}

/**
 * Mark a pipeline stage as completed.
 */
function completePipelineStage(parentTaskId, stage, stageResult) {
  const db = getDb();
  const now = nowIso();
  const task = readTask(parentTaskId);
  if (!task) return null;

  // task.result is already parsed by rowToTask (parseJson in readTask).
  // Use it directly if it's an object; fall back to parsing if it's a string.
  let result = task.result;
  if (typeof result === 'string') {
    result = parseJson(result, {
      stage: 'discovery',
      children: [],
      completedChildren: [],
      trace: [],
    });
  }
  if (!result || typeof result !== 'object') {
    result = {
      stage: 'discovery',
      children: [],
      completedChildren: [],
      trace: [],
    };
  }

  const children = Array.isArray(result.children) ? result.children : [];
  const completedChildren = Array.isArray(result.completedChildren) ? result.completedChildren : [];

  // Record the child outcome snapshot.
  const childRecord = {
    stage,
    childTaskId: stageResult.leafTaskId || (stageResult.childTaskId || null),
    childStatus: stageResult.status,
    childResult: stageResult.result || null,
    completedAt: now,
  };

  // Append a completedChildren entry if not already present.
  if (!completedChildren.includes(stage)) {
    completedChildren.push(stage);
  }

  // Build a compact lead summary for the next stage.
  const leadSummary = buildLeadSummaryForNextStage(stage, stageResult, task);

  db.prepare(
    `UPDATE agent_tasks
     SET result = ?, status = 'pending', updated_at = ?
     WHERE id = ?`
  ).run(
    JSON.stringify({
      ...result,
      stage: advanceStage(stage),
      children,
      completedChildren,
      failedChild: null,
      failureReason: null,
      waitingOnChild: null,
      waitingAt: null,
      leadSummary,
      trace: Array.isArray(result.trace) ? result.trace.concat([{ stage, status: stageResult.status, at: now }]) : [{ stage, status: stageResult.status, at: now }],
    }),
    now,
    parentTaskId,
  );

  return readTask(parentTaskId);
}

function advanceStage(currentStage) {
  const idx = PIPELINE_STAGES.indexOf(currentStage);
  if (idx < 0 || idx >= PIPELINE_STAGES.length - 1) return 'completed';
  return PIPELINE_STAGES[idx + 1];
}

/**
 * Finalize a pipeline task as completed or failed.
 */
function completePipeline(taskId, finalState) {
  const db = getDb();
  const now = nowIso();
  const task = readTask(taskId);
  if (!task) return null;

  const terminalStatus = !finalState.failedChild ? 'completed' : 'failed';
  db.prepare(
    `UPDATE agent_tasks
     SET status = ?, result = ?, updated_at = ?
     WHERE id = ?`
  ).run(
    terminalStatus,
    JSON.stringify({
      stage: finalState.stage || 'completed',
      children: finalState.children || [],
      completedChildren: finalState.completedChildren || [],
      failedChild: finalState.failedChild || null,
      failureReason: finalState.failureReason || null,
      leadSummary: parseJson(readTask(taskId)?.result?.leadSummary, null),
      trace: finalState.trace || [],
      completedAt: now,
    }),
    now,
    taskId,
  );

  return completeTask(taskId, {
    proposal: {
      agent: PIPELINE_AGENT_TYPE,
      intent: task.task_subtype,
      classification: terminalStatus === 'completed' ? 'pipeline_completed' : 'pipeline_failed',
      proposedActions: [],
      approvalRequired: false,
      reason: finalState.failureReason || `Outbound pipeline completed for lead ${task.target_id}`,
      metadata: { leadId: task.target_id, stages: finalState.completedChildren || [] },
    },
    policy: {
      validatedActions: [],
      autoExecutable: [],
      needsApproval: [],
      skipped: [],
      approvalRequired: false,
      dryRun: process.env.DRY_RUN !== 'false',
      sendingDisabled: !isSendingAllowed(),
      paidAiDisabled: !paidAiEnabled(),
    },
    execution: {
      outcome: terminalStatus === 'completed' ? 'executed' : 'partial',
      executed: ['pipeline_completed'],
      skipped: [],
      externalIds: { pipeline: taskId },
      errors: terminalStatus === 'failed' ? [{ action: 'pipeline', error: finalState.failureReason || 'stage failed' }] : [],
      dryRun: process.env.DRY_RUN !== 'false',
    },
    outcome: terminalStatus === 'completed' ? 'completed' : 'failed',
    latencyMs: null,
  });
}

/**
 * Build a compact summary of the lead after a stage completes, so downstream
 * stages and the Control Centre can read progress without re-deriving it.
 */
function buildLeadSummaryForNextStage(stage, stageResult, pipelineTask) {
  const summary = {
    leadId: pipelineTask.target_id,
    businessName: pipelineTask.payload?.business_name || null,
    city: pipelineTask.payload?.city || null,
    category: pipelineTask.payload?.category || null,
    stage,
    completedAt: nowIso(),
  };

  // Attach stage-specific outputs when available.
  if (stage === 'discovery' && stageResult.result) {
    summary.discovery = {
      classification: stageResult.result.classification,
      leadsCreated: stageResult.result.metadata?.leadsCreated || 0,
      leadsSkipped: stageResult.result.metadata?.leadsSkipped || 0,
    };
  }
  if (stage === 'research' && stageResult.result?.research) {
    summary.research = {
      competitorCount: stageResult.result.research.competitor_count,
      researchTimestamp: stageResult.result.research.research_timestamp,
    };
  }
  if (stage === 'qualification' && stageResult.result?.qualification) {
    summary.qualification = {
      score: stageResult.result.qualification.score,
      label: stageResult.result.qualification.label,
    };
  }
  if (stage === 'outreach' && stageResult.result?.quotationId) {
    summary.outreach = { quotationId: stageResult.result.quotationId };
  }
  if (stage === 'followup' && stageResult.result?.followUpDate) {
    summary.followup = { followUpDate: stageResult.result.followUpDate };
  }

  return summary;
}

/**
 * Append a child task reference to the parent pipeline result.
 */
function appendChild(parentTaskId, childTaskId, stage) {
  const db = getDb();
  const now = nowIso();
  const task = readTask(parentTaskId);
  if (!task) return;
  const result = parseJson(task.result, { stage: 'discovery', children: [], completedChildren: [] });
  const children = Array.isArray(result.children) ? result.children : [];
  if (!children.some((c) => c.taskId === childTaskId)) {
    children.push({ taskId: childTaskId, stage, createdAt: now });
  }
  db.prepare(
    `UPDATE agent_tasks SET result = ?, updated_at = ? WHERE id = ?`
  ).run(
    JSON.stringify({ ...result, children }),
    now,
    parentTaskId,
  );
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Execute any outbound task (leaf or pipeline).
 *
 * This is the single entry point the worker calls after claiming+starting a task.
 * It dispatches on agent_type:
 *   - outbound_pipeline → executePipelineTask
 *   - leaf outbound types → executeLeafTask
 *   - inbound_sales → delegated to the existing orchestrator (reused, not duplicated)
 *   - unknown → failTask
 *
 * Returns the task after processing.
 */
export async function executeTask(taskId) {
  const task = readTask(taskId);
  if (!task) {
    return failTask(taskId, 'Task not found', false);
  }

  if (task.agent_type === PIPELINE_AGENT_TYPE) {
    return executePipelineTask(taskId);
  }

  if (LEAF_AGENT_TYPES.has(task.agent_type)) {
    return executeLeafTask(taskId);
  }

  // Delegate inbound sales to the existing orchestrator (reuse, not duplicate).
  if (task.agent_type === 'inbound_sales') {
    const orchestrator = await import('./orchestrator.js');
    return orchestrator.runInboundSalesTask(taskId);
  }

  return failTask(taskId, `Unsupported agent_type: ${task.agent_type}`, false);
}

/**
 * A convenient entrypoint that claims, starts and executes tasks for one leaf
 * agent type. Mostly used by tests to drive a single step without a full worker loop.
 */
export async function executeOneTaskForType(workerId, agentType, { limit = 1 } = {}) {
  const engine = await import('./task-engine.js');
  const claimed = engine.claimTasks(workerId, { limit, types: [agentType] });
  if (!claimed.length) return null;
  const id = claimed[0];
  engine.startTask(id);
  engine.heartbeat(id);
  return executeTask(id);
}

// ── Small helpers reused by pipeline completion paths ────────────────────────

function isSendingAllowed() {
  return process.env.WHATSAPP_SENDING_ENABLED === 'true';
}

function paidAiEnabled() {
  return process.env.AI_PAID_CALLS_ENABLED === 'true';
}

function cryptoRandomUuid() {
  return crypto.randomUUID();
}

import crypto from 'node:crypto';

// ── Exports ───────────────────────────────────────────────────────────────────

export default {
  enqueueOutboundPipelineTask,
  enqueueCampaignRunTask,
  executeTask,
  executeLeafTask,
  executePipelineTask,
  executeOneTaskForType,
  PIPELINE_AGENT_TYPE,
  LEAF_AGENT_TYPES,
  PIPELINE_STAGES,
};
