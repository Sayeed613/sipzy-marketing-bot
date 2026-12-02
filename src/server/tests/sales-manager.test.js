import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';

// Isolated throwaway database for this test file.
// Set env BEFORE importing any service module that calls getDb() at the top level.
const dbFile = path.resolve('data', `sipzy-sales-manager-test-${Date.now()}.db`);
process.env.SIPZY_DB_FILE = dbFile;
process.env.DRY_RUN = 'true';
process.env.WHATSAPP_SENDING_ENABLED = 'false';
process.env.AI_PAID_CALLS_ENABLED = 'false';
process.env.SCHEDULER_ENABLED = 'false';

if (fs.existsSync(dbFile)) fs.unlinkSync(dbFile);

await import('../db/index.js').then(({ initDb, closeDb }) => {
  initDb();
  test.after(() => closeDb());
});

const engine = await import('../services/task-engine.js');
const { enqueueTask, readTask, completeTask, failTask, holdTask, createApprovalRequest, listApprovalRequests, respondToApproval, claimTasks, startTask, resumeTask, recoverAbandoned, listTasks, listExecutions, listExecutionsForTask } = engine;

const sm = await import('../services/sales-manager.js');
const { executeTask, executeLeafTask, executePipelineTask, PIPELINE_AGENT_TYPE, LEAF_AGENT_TYPES, PIPELINE_STAGES, enqueueOutboundPipelineTask, enqueueCampaignRunTask } = sm;

const policy = await import('../services/task-policy.js');
const { buildPolicyContext, policyCheckProposal, executeApprovedProposal } = policy;

const leads = await import('../services/leads.js');
const { createLead, readLead } = leads;

const customers = await import('../services/customers.js');
const { upsertCustomer, findCustomerByPhone } = customers;

const quotations = await import('../services/quotations.js');
const { readQuotation } = quotations;

const enquiries = await import('../services/enquiries.js');
const { createEnquiry, readEnquiry } = enquiries;

const conversations = await import('../services/conversations.js');
const { createConversation, readConversation } = conversations;

const activity = await import('../services/activity.js');
const { createActivity } = activity;

// ── Helpers ──────────────────────────────────────────────────────────────────

function createLeafTask(agentType, targetId, payload = {}, idempotencyKey) {
  return enqueueTask({
    idempotencyKey: idempotencyKey || `leaf:${agentType}:${targetId}:${Date.now()}`,
    agentType,
    taskSubtype: leafSubtypeFor(agentType),
    targetType: 'lead',
    targetId,
    phone: '',
    normalizedPhone: '',
    payload,
    priority: 0,
    maxAttempts: 3,
    timeoutMs: 60000,
    abandonAfterMs: 180000,
  });
}

function leafSubtypeFor(agentType) {
  switch (agentType) {
    case 'lead_discovery':
      return 'discover';
    case 'market_research':
      return 'research';
    case 'lead_qualification':
      return 'qualify';
    case 'outreach_drafting':
      return 'draft_quotation';
    case 'followup_coordination':
      return 'schedule_followup';
    default:
      return agentType;
  }
}

function createPipelineTask(leadId, options = {}) {
  return enqueueOutboundPipelineTask({
    idempotencyKey: options.idempotencyKey || `pipeline:${leadId}:${Date.now()}`,
    leadId,
    city: options.city || '',
    category: options.category || '',
    externalId: options.externalId || '',
    name: options.name || `Pipeline for lead ${leadId}`,
  });
}

// ── Leaf agent execution ─────────────────────────────────────────────────────

test('executeLeafTask routes lead_discovery to the discovery agent', async () => {
  // Create a lead so the downstream discovery agent has something to enrich
  // (discovery creates leads, but the agent also enriches existing customers).
  const customer = upsertCustomer({
    phone: '919100009901',
    normalizedPhone: '919100009901',
    customer_name: 'Test Cafe',
    business_name: 'Test Cafe',
    business_category: 'Cafés',
    status: 'new',
  });

  const lead = createLead({
    id: cryptoRandomUuid(),
    business_name: 'Seed Cafe',
    business_cat: 'Cafés',
    city: 'Pune',
    phone: '919100009901',
    lead_source: 'google_places',
    verification_status: 'unverified',
    approved_for_outreach: 0,
    whatsapp_opt_in: 0,
    place_id: 'seed-place-1',
    created_at: new Date().toISOString(),
  });

  const task = createLeafTask('lead_discovery', lead.id, {
    city: 'Pune',
    category: 'Cafés',
    limit: 5,
  });

  assert.equal(task.status, 'pending');
  assert.equal(task.agent_type, 'lead_discovery');

  const result = await executeLeafTask(task.id);

  assert.ok(result);
  assert.ok(result.status === 'completed' || result.status === 'proposal_ready' || result.status === 'pending', 'discovery agent should complete or be held');
  assert.ok(result.proposal);
  assert.equal(result.proposal.agent, 'lead_discovery');
});

test('executeLeafTask routes market_research to the research agent', async () => {
  const lead = createLead({
    id: cryptoRandomUuid(),
    business_name: 'Research Target',
    business_cat: 'Cafés',
    city: 'Pune',
    phone: '919100009902',
    lead_source: 'google_places',
    verification_status: 'unverified',
    approved_for_outreach: 0,
    whatsapp_opt_in: 0,
    place_id: 'research-place-1',
    created_at: new Date().toISOString(),
  });

  const task = createLeafTask('market_research', lead.id);

  const result = await executeLeafTask(task.id);

  assert.ok(result);
  assert.ok(result.proposal);
  assert.equal(result.proposal.agent, 'market_research');
  assert.ok(result.proposal.research || result.proposal.classification === 'no_results' || result.proposal.classification === 'api_unavailable' || result.proposal.classification === 'no_api_key' || result.proposal.classification === 'missing_location', 'research result should be present or explainable');
});

test('executeLeafTask routes lead_qualification to the qualification agent', async () => {
  const lead = createLead({
    id: cryptoRandomUuid(),
    business_name: 'Qualify Target',
    business_cat: 'Cafés',
    city: 'Pune',
    phone: '919100009903',
    lead_source: 'google_places',
    verification_status: 'unverified',
    approved_for_outreach: 0,
    whatsapp_opt_in: 0,
    place_id: 'qualify-place-1',
    created_at: new Date().toISOString(),
  });

  const task = createLeafTask('lead_qualification', lead.id);

  const result = await executeLeafTask(task.id);

  assert.ok(result);
  assert.ok(result.proposal);
  assert.equal(result.proposal.agent, 'lead_qualification');
  assert.ok(result.proposal.qualification);
  const label = (result.proposal.qualification?.label || '').toLowerCase();
  assert.ok(['high', 'medium', 'low', 'not_reviewed'].includes(label), `qualification label should be valid, got: ${label}`);
});

test('executeLeafTask routes outreach_drafting to the drafting agent and creates a draft quotation', async () => {
  const lead = createLead({
    id: cryptoRandomUuid(),
    business_name: 'Draft Target',
    business_cat: 'Cafés',
    city: 'Pune',
    phone: '919100009904',
    lead_source: 'google_places',
    verification_status: 'unverified',
    approved_for_outreach: 0,
    whatsapp_opt_in: 0,
    place_id: 'draft-place-1',
    created_at: new Date().toISOString(),
  });

  const task = createLeafTask('outreach_drafting', lead.id, {
    enquiryId: null,
    conversationId: null,
    productType: 'Cold',
    notes: 'Draft from sales manager test',
  });

  const result = await executeLeafTask(task.id);

  assert.ok(result);
  assert.ok(result.proposal);
  assert.equal(result.proposal.agent, 'outreach_drafting');
  const quotation = readQuotation(result.proposal.quotationId);
  assert.ok(quotation);
  assert.equal(quotation.status, 'draft');
  assert.equal(quotation.lead_id, lead.id);
});

test('executeLeafTask routes followup_coordination to the follow-up agent', async () => {
  const lead = createLead({
    id: cryptoRandomUuid(),
    business_name: 'Followup Target',
    business_cat: 'Cafés',
    city: 'Pune',
    phone: '919100009905',
    lead_source: 'google_places',
    verification_status: 'unverified',
    approved_for_outreach: 0,
    whatsapp_opt_in: 0,
    place_id: 'followup-place-1',
    created_at: new Date().toISOString(),
  });

  // Create a real enquiry so the follow-up agent sees a real interaction.
  const enquiry = createEnquiry({
    id: cryptoRandomUuid(),
    lead_id: lead.id,
    customer_name: 'Followup Customer',
    business_name: 'Followup Target',
    phone: '919100009905',
    product_type: 'Cold',
    cup_size: '250ml',
    quantity: 100,
    enquiry_status: 'interest-requested',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });

  const task = createLeafTask('followup_coordination', lead.id, { enquiryId: enquiry.id });

  const result = await executeLeafTask(task.id);

  assert.ok(result);
  assert.ok(result.proposal);
  assert.equal(result.proposal.agent, 'followup_coordination');
  assert.ok(['followup_scheduled', 'already_followup', 'no_real_interaction'].includes(result.proposal.classification));
});

test('executeTask dispatches inbound_sales to the existing orchestrator', async () => {
  // Build a minimal inbound_sales task manually (no webhook needed).
  const task = enqueueTask({
    idempotencyKey: `inbound_sales_sm_test:${Date.now()}`,
    agentType: 'inbound_sales',
    taskSubtype: 'classify_and_draft',
    targetType: 'whatsapp_event',
    targetId: `sm-inbound-${Date.now()}`,
    phone: '919100009906',
    normalizedPhone: '919100009906',
    payload: { body: 'We need hot cups', source: 'test' },
    priority: 0,
    maxAttempts: 3,
    timeoutMs: 90000,
    abandonAfterMs: 180000,
  });

  const result = await executeTask(task.id);

  assert.ok(result);
  assert.ok(result.status === 'completed' || result.status === 'hold' || result.status === 'proposal_ready', 'inbound_sales should be processed by the existing orchestrator');
  assert.ok(result.proposal);
  assert.equal(result.proposal.agent, 'inbound_sales');
});

test('executeTask rejects unsupported agent_type', async () => {
  const task = enqueueTask({
    idempotencyKey: `unsupported:${Date.now()}`,
    agentType: 'unsupported_agent',
    taskSubtype: 'noop',
    targetType: 'lead',
    targetId: cryptoRandomUuid(),
    payload: {},
  });

  const result = await executeTask(task.id);

  assert.ok(result);
  assert.equal(result.status, 'dead_letter');
  assert.ok(result.error);
});

// ── Pipeline execution ───────────────────────────────────────────────────────

test('enqueueOutboundPipelineTask creates a pipeline task for a lead', async () => {
  const lead = createLead({
    id: cryptoRandomUuid(),
    business_name: 'Pipeline Target',
    business_cat: 'Cafés',
    city: 'Pune',
    phone: '919100009907',
    lead_source: 'google_places',
    verification_status: 'unverified',
    approved_for_outreach: 0,
    whatsapp_opt_in: 0,
    place_id: 'pipeline-place-1',
    created_at: new Date().toISOString(),
  });

  const task = createPipelineTask(lead.id, { city: 'Pune', category: 'Cafés' });

  assert.ok(task);
  assert.equal(task.agent_type, PIPELINE_AGENT_TYPE);
  assert.equal(task.task_subtype, 'lead_workflow');
  assert.equal(task.target_type, 'lead');
  assert.equal(task.target_id, lead.id);
  assert.equal(task.status, 'pending');
  assert.ok(task.payload.leadId);
});

test('pipeline execution creates child leaf tasks and records parent/child links', async () => {
  const lead = createLead({
    id: cryptoRandomUuid(),
    business_name: 'Pipeline Tracking Target',
    business_cat: 'Cafés',
    city: 'Pune',
    phone: '919100009908',
    lead_source: 'google_places',
    verification_status: 'unverified',
    approved_for_outreach: 0,
    whatsapp_opt_in: 0,
    place_id: 'pipeline-track-1',
    created_at: new Date().toISOString(),
  });

  const pipeline = createPipelineTask(lead.id, { city: 'Pune', category: 'Cafés' });

  // Drive the pipeline by executing it once; it will create the first stage's
  // leaf task and wait. We then execute the leaf directly to advance.
  await executePipelineTask(pipeline.id);

  const pipelineAfter = readTask(pipeline.id);
  assert.ok(pipelineAfter.result);
  // result is already parsed by readTask (rowToTask calls parseJson on it).
  const result = pipelineAfter.result;
  assert.equal(result.stage, 'discovery', 'pipeline should be on discovery stage');
  assert.ok(Array.isArray(result.children));
  assert.ok(result.children.length >= 1);

  // Find the discovery child and execute it.
  const discoveryChild = result.children.find(c => c.stage === 'discovery');
  assert.ok(discoveryChild);
  const leafTask = readTask(discoveryChild.taskId);
  assert.ok(leafTask);

  const leafResult = await executeLeafTask(leafTask.id);
  assert.ok(leafResult);

  // Now complete the pipeline stage (record completion).
  const smMod = await import('../services/sales-manager.js');
  const completed = await smMod.executePipelineTask(pipeline.id);
  // The above returns the updated pipeline after marking discovery complete and
  // moving to research. We only assert the pipeline advanced.
  const pipelineAfter2 = readTask(pipeline.id);
  // result is already parsed by readTask (rowToTask calls parseJson on it).
  const result2 = pipelineAfter2.result;

  assert.ok(result2.completedChildren.includes('discovery'), 'discovery should be in completedChildren after stage completion');
});

test('pipeline records execution entries for child tasks', async () => {
  const lead = createLead({
    id: cryptoRandomUuid(),
    business_name: 'Pipeline Exec Log Target',
    business_cat: 'Cafés',
    city: 'Pune',
    phone: '919100009909',
    lead_source: 'google_places',
    verification_status: 'unverified',
    approved_for_outreach: 0,
    whatsapp_opt_in: 0,
    place_id: 'pipeline-exec-1',
    created_at: new Date().toISOString(),
  });

  const pipeline = createPipelineTask(lead.id, { city: 'Pune', category: 'Cafés' });
  await executePipelineTask(pipeline.id);

  const pipelineAfter = readTask(pipeline.id);
  const result = pipelineAfter.result;
  const discoveryChild = result.children.find(c => c.stage === 'discovery');
  assert.ok(discoveryChild);

  // Execute the discovery leaf so an execution entry is recorded.
  const leafTask = readTask(discoveryChild.taskId);
  assert.ok(leafTask);
  await executeLeafTask(leafTask.id);

  const execs = listExecutionsForTask(discoveryChild.taskId);
  assert.ok(execs.length >= 1, 'child task should have at least one execution entry');
  assert.equal(execs[0].agent_type, 'lead_discovery');
});

test('pipeline preserves terminal state and does not re-execute on re-run', async () => {
  const lead = createLead({
    id: cryptoRandomUuid(),
    business_name: 'Pipeline Terminal Target',
    business_cat: 'Cafés',
    city: 'Pune',
    phone: '919100009910',
    lead_source: 'google_places',
    verification_status: 'unverified',
    approved_for_outreach: 0,
    whatsapp_opt_in: 0,
    place_id: 'pipeline-terminal-1',
    created_at: new Date().toISOString(),
  });

  const pipeline = createPipelineTask(lead.id, { city: 'Pune', category: 'Cafés' });
  await executePipelineTask(pipeline.id);

  // Read the pipeline to find the discovery child task.
  const pipelineAfterFirst = readTask(pipeline.id);
  const resultAfterFirst = pipelineAfterFirst.result;
  const discoveryChild = resultAfterFirst.children.find(c => c.stage === 'discovery');
  assert.ok(discoveryChild, 'discovery child should exist after first pipeline pass');

  // Execute the discovery leaf directly.
  const leafTask = readTask(discoveryChild.taskId);
  assert.ok(leafTask);
  await executeLeafTask(leafTask.id);

  // Now complete the pipeline stage (record completion).
  const smMod = await import('../services/sales-manager.js');
  await smMod.executePipelineTask(pipeline.id);

  const pipelineAfter = readTask(pipeline.id);
  const result = pipelineAfter.result;
  assert.ok(result.completedChildren.includes('discovery'));

  // Re-running the pipeline should not reset progress.
  const rerun = await smMod.executePipelineTask(pipeline.id);
  const pipelineAfter2 = readTask(pipeline.id);
  const result2 = pipelineAfter2.result;
  assert.ok(result2.completedChildren.includes('discovery'), 'completedChildren should still include discovery after rerun');
});

test('enqueueCampaignRunTask creates a campaign-level parent task', async () => {
  const task = enqueueCampaignRunTask({
    idempotencyKey: `campaign_run:${Date.now()}`,
    campaignId: 'camp-1',
    leadIds: ['lead-1', 'lead-2'],
    name: 'Test campaign run',
  });

  assert.ok(task);
  assert.ok(task);
  assert.equal(task.agent_type, PIPELINE_AGENT_TYPE);
  assert.equal(task.task_subtype, 'campaign_run');
  assert.equal(task.target_type, 'campaign');
  assert.deepStrictEqual(task.payload.leadIds, ['lead-1', 'lead-2']);
});

test('pipeline execution exposes stage progress via readTask result', async () => {
  const lead = createLead({
    id: cryptoRandomUuid(),
    business_name: 'Pipeline Stage View Target',
    business_cat: 'Cafés',
    city: 'Pune',
    phone: '919100009911',
    lead_source: 'google_places',
    verification_status: 'unverified',
    approved_for_outreach: 0,
    whatsapp_opt_in: 0,
    place_id: 'pipeline-stage-1',
    created_at: new Date().toISOString(),
  });

  const pipeline = createPipelineTask(lead.id, { city: 'Pune', category: 'Cafés' });

  await executePipelineTask(pipeline.id);
  const afterFirst = readTask(pipeline.id);
  assert.ok(afterFirst.result);
  // result is stored as JSON string; parse safely.
  const result = typeof afterFirst.result === 'string' ? JSON.parse(afterFirst.result) : afterFirst.result;
  assert.ok(Array.isArray(result.children));
  assert.equal(result.stage, 'discovery');
});

// ── Safety config preservation ───────────────────────────────────────────────

test('sales manager does not enable sending or paid AI', async () => {
  assert.equal(process.env.WHATSAPP_SENDING_ENABLED, 'false');
  assert.equal(process.env.AI_PAID_CALLS_ENABLED, 'false');
  assert.equal(process.env.SCHEDULER_ENABLED, 'false');
  assert.equal(process.env.DRY_RUN, 'true');
});

test('leaf execution reports sending disabled in policy', async () => {
  const lead = createLead({
    id: cryptoRandomUuid(),
    business_name: 'Safety Target',
    business_cat: 'Cafés',
    city: 'Pune',
    phone: '919100009912',
    lead_source: 'google_places',
    verification_status: 'unverified',
    approved_for_outreach: 0,
    whatsapp_opt_in: 0,
    place_id: 'safety-place-1',
    created_at: new Date().toISOString(),
  });

  const task = createLeafTask('outreach_drafting', lead.id, {
    enquiryId: null,
    conversationId: null,
    productType: 'Cold',
  });

  await executeLeafTask(task.id);

  const policyContext = buildPolicyContext({
    taskId: task.id,
    agentType: 'outreach_drafting',
    phone: task.phone,
    normalizedPhone: task.normalized_phone,
    leadId: task.target_id,
  });

  const policyResult = policyCheckProposal({
    proposal: { proposedActions: [] },
    context: policyContext,
  });

  assert.equal(policyResult.sendingDisabled, true);
  assert.equal(policyResult.paidAiDisabled, true);
  assert.equal(policyResult.dryRun, true);
});

// ── Worker cycle behavior (no scheduler enablement) ──────────────────────────

test('worker startWorker does not start when SCHEDULER_ENABLED is not true', async () => {
  const worker = await import('../services/worker.js');
  const status = worker.startWorker();

  assert.equal(status.started, false);
  assert.equal(status.reason, 'SCHEDULER_ENABLED not true');
});

test('worker workerStatus reflects current config', async () => {
  const worker = await import('../services/worker.js');
  const status = worker.workerStatus();

  assert.equal(status.schedulerEnabled, false);
  assert.equal(status.dryRun, true);
  assert.equal(status.sendingEnabled, false);
  assert.equal(status.paidAiEnabled, false);
});

// ── Helpers ──────────────────────────────────────────────────────────────────

function cryptoRandomUuid() {
  return crypto.randomUUID();
}

import crypto from 'node:crypto';
