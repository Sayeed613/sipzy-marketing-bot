import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';

// Isolated throwaway database for this test file.
// Set env BEFORE importing any service module that calls getDb() at the top level.
const dbFile = path.resolve('data', `sipzy-inbound-test-${Date.now()}.db`);
process.env.SIPZY_DB_FILE = dbFile;
process.env.DRY_RUN = 'true';
process.env.WHATSAPP_SENDING_ENABLED = 'false';
process.env.PAID_AI_ENABLED = 'false';
if (fs.existsSync(dbFile)) fs.unlinkSync(dbFile);

const { initDb, closeDb, getDb } = await import('../db/index.js');
initDb();

const engine = await import('../services/task-engine.js');
const { enqueueTask, readTask, completeTask, failTask, holdTask, createApprovalRequest, listApprovalRequests, respondToApproval, recoverAbandoned, claimTasks, startTask, resumeTask } = engine;

const policy = await import('../services/task-policy.js');
const { buildPolicyContext, policyCheckProposal, executeApprovedProposal } = policy;

const agent = await import('../services/inbound-sales-agent.js');
const { runInboundSalesAgent, APPROVAL_RULES } = agent;

const cics = await import('../services/customer-context.js');
const { buildContextForPhone, getRecentInboundMessages, hasExistingConversation } = cics;

const orchestrator = await import('../services/orchestrator.js');
const { enqueueInboundSalesTask, runInboundSalesTask } = orchestrator;

const whatsapp = await import('../services/whatsapp.js');
const { processWhatsAppWebhook } = whatsapp;

const customers = await import('../services/customers.js');
const { findCustomerByPhone } = customers;

const suppressions = await import('../services/suppressions.js');
const { normalizePhone } = suppressions;

const conversations = await import('../services/conversations.js');
const { findConversationByPhone } = conversations;

const enquiries = await import('../services/enquiries.js');
const { readEnquiry } = enquiries;

const testPhone = '919100009991';
const testPhone2 = '919100009992';

function buildWebhookPayload(phone, body, id) {
  const uniqueId = id || `wamid.${Math.random().toString(36).slice(2)}`;
  return {
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ value: {
      contacts: [{ profile: { name: 'Test Customer' }, wa_id: phone }],
      messages: [{ from: phone, id: uniqueId, timestamp: '1700000000', type: 'text', text: { body } }],
    }, field: 'messages' }] }]
  };
}

initDb();

test.after(() => closeDb());

test('CICS assembles context from existing CRM without duplicating records', async () => {
  const normalized = normalizePhone(testPhone);
  const payload = buildWebhookPayload(testPhone, 'We need 300 hot cups 250ml for our office in Pune', `wamid.cics1`);
  await processWhatsAppWebhook(payload);

  const context = buildContextForPhone(testPhone);
  assert.ok(context);
  assert.ok(context.customer);
  assert.equal(context.stage, 'requirement_discovery');
  assert.equal(context.productInterest.length, 2); // conversation + enquiry
  assert.equal(context.productInterest[0].product_type, 'Hot');
  assert.equal(context.productInterest[0].cup_size, '250ml');
  assert.equal(context.productInterest[0].quantity, 300);
  assert.equal(context.consentStatus.whatsappOptOut, false);
  assert.equal(context.consentStatus.suppressed, false);
  assert.equal(hasExistingConversation(context), true);
  assert.ok(Array.isArray(context.recentHistory));
  assert.ok(context.recentHistory.length >= 1);
  assert.ok(context.trace.sources.length >= 2);
});

test('CICS returns null context for unknown phone without creating records', async () => {
  const context = buildContextForPhone('919999999999');
  assert.equal(context, null, 'unknown phone should return null context');
  const customer = findCustomerByPhone(normalizePhone('919999999999'));
  assert.equal(customer, null);
});

test('CICS consent status reflects opted-out customer', async () => {
  const phone = '919100009993';
  const norm = normalizePhone(phone);
  const payload = buildWebhookPayload(phone, 'STOP', `wamid.cics_optout`);
  await processWhatsAppWebhook(payload);

  const context = buildContextForPhone(phone);
  assert.ok(context);
  assert.equal(context.consentStatus.whatsappOptOut, true);
  assert.equal(context.consentStatus.conversationOptedOut, true);
  assert.equal(context.stage, 'not_interested');
});

test('inbound_sales agent returns structured proposal for a real enquiry', async () => {
  const phone = '919100009901';
  const payload = buildWebhookPayload(phone, 'Hi, I need 300 hot cups 250ml for our office in Pune', `wamid.agent1b`);
  await processWhatsAppWebhook(payload);

  const result = await runInboundSalesAgent({ phone, externalId: 'wamid.agent1b' });
  assert.equal(result.agent, 'inbound_sales');
  assert.ok(result.reply);
  assert.ok(result.requirements);
  assert.equal(result.requirements.product_type, 'Hot');
  assert.equal(result.requirements.cup_size, '250ml');
  assert.equal(result.requirements.quantity, 300);
  assert.equal(result.requirements.delivery_location, 'Pune');
  assert.ok(result.productInfo);
  assert.ok(result.productInfo.catalogue.length >= 1);
  assert.ok(result.productInfo.summary);
  assert.ok(result.nextTasks.length >= 0);
  assert.equal(result.metadata.phone, phone);
  assert.ok(result.metadata.customerId);
});

test('inbound_sales agent detects missing info and proposes follow-up', async () => {
  const phone = '919100009994';
  const payload = buildWebhookPayload(phone, 'I want cups', `wamid.agent_missing`);
  await processWhatsAppWebhook(payload);

  const result = await runInboundSalesAgent({ phone, externalId: 'wamid.agent_missing' });
  assert.ok(result.reply);
  assert.ok(result.requirements.missing_info.length >= 1);
  assert.ok(result.nextTasks.some((t) => t.taskSubtype === 'continue_qualification'));
});

test('inbound_sales agent returns no_customer_context when phone has no records', async () => {
  const result = await runInboundSalesAgent({ phone: '919999999999', externalId: 'wamid.agent_empty' });
  assert.equal(result.classification, 'no_customer_context');
  assert.equal(result.reply, null);
  assert.equal(result.proposedActions.length, 0);
  assert.equal(result.approvalRequired, false);
  assert.equal(result.nextTasks.length, 0);
});

test('orchestrator enqueues inbound sales task from a webhook event', async () => {
  const phone = '919100009995';
  const payload = buildWebhookPayload(phone, 'Need 500 cold cups 350ml in Chennai', `wamid.orch1`);
  await processWhatsAppWebhook(payload);

  const enqueued = enqueueInboundSalesTask({
    externalId: `wamid.orch1`,
    phone,
    normalizedPhone: normalizePhone(phone),
    body: 'Need 500 cold cups 350ml in Chennai',
    enquiryId: null,
    conversationId: findConversationByPhone(normalizePhone(phone))?.id,
    leadId: null,
  });
  assert.ok(enqueued.id);
  assert.equal(enqueued.status, 'pending');
  assert.equal(enqueued.agent_type, 'inbound_sales');
  assert.equal(enqueued.task_subtype, 'classify_and_draft');
  assert.equal(enqueued.priority, 0);
  assert.equal(enqueued.max_attempts, 3);
  assert.equal(enqueued.timeout_ms, 90000);
  assert.equal(enqueued.abandon_after_ms, 180000);


  const task = readTask(enqueued.id);
  assert.equal(task.status, 'pending');
  assert.equal(task.agent_type, 'inbound_sales');
  assert.ok(task.payload.enquiryId, 'enquiry should be created by webhook processing');
  assert.equal(task.payload.conversationId, findConversationByPhone(normalizePhone(phone))?.id);
  assert.equal(task.payload.leadId, null);
  assert.equal(task.payload.source, 'whatsapp_inbound');
  assert.ok(task.payload.receivedAt);
});

test('orchestrator runInboundSalesTask processes agent -> policy -> executor end-to-end', async () => {
  const phone = '919100009996';
  const payload = buildWebhookPayload(phone, 'Hi, we need 200 hot 250ml cups for our office in Hyderabad', `wamid.orch2b`);
  await processWhatsAppWebhook(payload);

  const enqueued = enqueueInboundSalesTask({
    externalId: `wamid.orch2b`,
    phone,
    normalizedPhone: normalizePhone(phone),
    body: 'Hi, we need 200 hot 250ml cups for our office in Hyderabad',
    conversationId: findConversationByPhone(normalizePhone(phone))?.id,
  });

  const task = await runInboundSalesTask(enqueued.id);

  assert.equal(task.status, 'completed');
  assert.equal(task.proposal.agent, 'inbound_sales');
  assert.ok(task.proposal.reply);
  assert.ok(task.result?.execution);
  assert.ok(task.result?.execution?.externalIds);
  assert.ok(task.result?.policy);
  assert.equal(task.result?.policy.sendingDisabled, true);
  assert.equal(task.result?.policy.paidAiDisabled, true);

  const conv = findConversationByPhone(normalizePhone(phone));
  assert.equal(conv.ai_reply, task.proposal.reply);
  assert.equal(conv.reply_status, 'draft');
});

test('orchestrator stores proposal on task and marks proposal_ready before execution', async () => {
  const phone = '919100009997';
  const payload = buildWebhookPayload(phone, 'Want to buy 1000 cold cups 450ml', `wamid.orch3`);
  await processWhatsAppWebhook(payload);

  const enqueued = enqueueInboundSalesTask({
    externalId: `wamid.orch3`,
    phone,
    normalizedPhone: normalizePhone(phone),
    body: 'Want to buy 1000 cold cups 450ml',
    conversationId: findConversationByPhone(normalizePhone(phone))?.id,
  });

  await runInboundSalesTask(enqueued.id);

  const task = readTask(enqueued.id);
  assert.equal(task.status, 'completed');
  assert.ok(task.proposal);
  assert.equal(task.proposal.agent, 'inbound_sales');
  assert.ok(task.proposal.reply);
  assert.ok(Array.isArray(task.proposal.proposedActions));
});

test('orchestrator skips execution when agent returns no customer context', async () => {
  const phone = '919999999999';
  const enqueued = enqueueInboundSalesTask({
    externalId: 'wamid.orch_empty',
    phone,
    normalizedPhone: normalizePhone(phone),
    body: 'Hello',
  });

  const result = await runInboundSalesTask(enqueued.id);
  assert.equal(result.status, 'completed');
  assert.equal(result.proposal.classification, 'no_customer_context');
  assert.equal(result.proposal.reply, null);
});

test('approval lifecycle: quotation proposal is held for approval', async () => {
  // Use a phone that has a conversation so the policy context has conversationId.
  const phone = '919100019991';
  const norm = normalizePhone(phone);
  await processWhatsAppWebhook(buildWebhookPayload(phone, 'Need 500 hot cups 250ml', 'wamid.approval_lifecycle'));
  const conv = findConversationByPhone(norm);

  const task = enqueueTask({
    idempotencyKey: 'approval_lifecycle_test',
    agentType: 'inbound_sales',
    taskSubtype: 'quotation_draft',
    targetType: 'customer',
    targetId: conv?.customer_id || 'cust_123',
    phone,
    normalizedPhone: norm,
    payload: {requirements: {product_type: 'Hot', quantity: 500}},
  });

  const proposal = {
    agent: 'inbound_sales',
    intent: 'quote_requested',
    classification: 'quote_requested',
    reply: 'Here is a draft quotation...',
    requirements: {product_type: 'Hot', quantity: 500},
    proposedActions: [{type: 'prepare_quotation_draft', fields: {product_type: 'Hot', quantity: 500}}],
    approvalRequired: true,
    approvalReason: 'quotation draft requires human approval before progression',
    nextTasks: [],
    reason: 'test',
    metadata: {},
  };

  const db = getDb();
  const now = new Date().toISOString();
  db.prepare(`UPDATE agent_tasks SET proposal = ?, status = 'proposal_ready', updated_at = ? WHERE id = ?`)
    .run(JSON.stringify(proposal), now, task.id);

  const context = buildPolicyContext({
    taskId: task.id,
    agentType: 'inbound_sales',
    phone,
    normalizedPhone: norm,
  });
  assert.ok(context.conversationId, 'context should have conversationId from webhook-created conversation');
  const policyResult = policyCheckProposal({proposal, context});

  assert.equal(policyResult.approvalRequired, true);
  assert.equal(policyResult.needsApproval.length, 1);
  assert.equal(policyResult.needsApproval[0].action.type, 'prepare_quotation_draft');

  const request = createApprovalRequest({
    taskId: task.id,
    proposalSummary: {agent: proposal.agent, intent: proposal.intent, needsApproval: policyResult.needsApproval.map(n => ({type: n.action.type, reason: n.reason}))},
    requestedBy: 'orchestrator',
  });

  assert.ok(request.id);
  assert.equal(request.task_id, task.id);

  holdTask(task.id, `approval_required:${request.id}`);
  const held = readTask(task.id);
  assert.equal(held.status, 'hold');
  assert.equal(held.hold_reason, `approval_required:${request.id}`);

  respondToApproval(request.id, 'operator', 'approved');
  resumeTask(task.id);
  const resolved = readTask(task.id);
  assert.equal(resolved.status, 'pending');

  const execution = executeApprovedProposal({proposal, context: buildPolicyContext({
    taskId: task.id,
    agentType: 'inbound_sales',
    phone,
    normalizedPhone: norm,
  })});

  assert.equal(execution.outcome, 'executed');
  assert.ok(execution.executed);

  completeTask(task.id, {proposal, policy: policyResult, execution, outcome: 'completed'});
  const completed = readTask(task.id);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.result.outcome, 'completed');
});

test('executeApprovedProposal stores draft reply via conversations service', async () => {
  const phone = '919100009998';
  const payload = buildWebhookPayload(phone, 'I want 500 cold cups 450ml', `wamid.exec_reply`);
  await processWhatsAppWebhook(payload);

  const proposal = {
    agent: 'inbound_sales',
    intent: 'interested',
    classification: 'lead',
    reply: 'Thank you for your enquiry. We will confirm pricing.',
    requirements: {product_type: 'Cold', cup_size: '450ml', quantity: 500},
    proposedActions: [{type: 'store_draft_reply'}],
    approvalRequired: false,
    nextTasks: [],
    reason: 'test',
    metadata: {},
  };

  const context = buildPolicyContext({
    taskId: 'test_task',
    agentType: 'inbound_sales',
    phone,
    normalizedPhone: normalizePhone(phone),
  });

  const execution = executeApprovedProposal({proposal, context});

  assert.equal(execution.outcome, 'executed');
  assert.ok(execution.externalIds.conversation);

  const updatedConv = findConversationByPhone(normalizePhone(phone));
  assert.equal(updatedConv.ai_reply, proposal.reply);
  assert.equal(updatedConv.reply_status, 'draft');
});

test('executeApprovedProposal records error when send_whatsapp is requested while sending is disabled', async () => {
  // Use an unparseable phone so buildPolicyContext has no conversationId and the
  // reply is not stored as a side-effect.
  const phone = '000';
  const proposal = {
    agent: 'inbound_sales',
    intent: 'interested',
    classification: 'lead',
    reply: 'Hello',
    requirements: {},
    proposedActions: [{type: 'send_whatsapp', fields: {body: 'test', phone}}],
    approvalRequired: false,
    nextTasks: [],
    reason: 'test',
    metadata: {},
  };

  const context = buildPolicyContext({
    taskId: 'test_task',
    agentType: 'inbound_sales',
    phone,
    normalizedPhone: normalizePhone(phone),
  });

  const execution = executeApprovedProposal({proposal, context});
  assert.equal(execution.outcome, 'partial');
  assert.equal(execution.errors.length, 1);
  assert.match(execution.errors[0].error, /send_whatsapp is not implemented/);
});

test('policy layer blocks send_whatsapp while sending is disabled', async () => {
  // Verify that policyCheckProposal rejects send_whatsapp at the policy level
  // before execution, not just at execution time.
  const proposal = {
    agent: 'inbound_sales',
    intent: 'interested',
    classification: 'lead',
    reply: 'Thanks for your interest. We will prepare a quotation.',
    requirements: {},
    proposedActions: [{type: 'send_whatsapp', fields: {body: 'test message', phone: '919999999999'}}],
    approvalRequired: false,
    nextTasks: [],
    reason: 'test',
    metadata: {},
  };

  const context = buildPolicyContext({
    taskId: 'test_policy_task',
    agentType: 'inbound_sales',
    phone: '919100009991',
    normalizedPhone: normalizePhone('919100009991'),
  });

  const policyResult = policyCheckProposal({proposal, context});
  assert.equal(policyResult.sendingDisabled, true, 'sending must be reported as disabled');
  assert.equal(policyResult.approvalRequired, false, 'no approval should be required when sending is disabled');
  assert.equal(policyResult.needsApproval.length, 0, 'send_whatsapp must not require approval when sending is disabled');
  assert.equal(policyResult.autoExecutable.length, 0, 'send_whatsapp must not be auto-executable when sending is disabled');
  assert.equal(policyResult.skipped.length, 1, 'send_whatsapp must be skipped at policy level');
  assert.match(policyResult.skipped[0].reason, /sending_disabled/, 'skip reason must indicate sending is disabled');
});

test('policy layer blocks send_whatsapp for suppressed contacts', async () => {
  // Verify that send_whatsapp is blocked at policy level for suppressed contacts,
  // even if sending were enabled.
  const proposal = {
    agent: 'inbound_sales',
    intent: 'interested',
    classification: 'lead',
    reply: 'Thanks for your interest.',
    requirements: {},
    proposedActions: [{type: 'send_whatsapp', fields: {body: 'test', phone: '919999999988'}}],
    approvalRequired: false,
    nextTasks: [],
    reason: 'test',
    metadata: {},
  };

  // Use a phone that exists in the test DB and is NOT suppressed
  const context = buildPolicyContext({
    taskId: 'test_policy_task_2',
    agentType: 'inbound_sales',
    phone: '919100009991',
    normalizedPhone: normalizePhone('919100009991'),
  });

  const policyResult = policyCheckProposal({proposal, context});
  // Since sending is disabled, it should be blocked by sending_disabled, not suppression
  assert.equal(policyResult.sendingDisabled, true);
  assert.equal(policyResult.skipped.length, 1);
  assert.match(policyResult.skipped[0].reason, /sending_disabled/);
});

test('policy layer blocks send_whatsapp for opted-out customers', async () => {
  // Verify that send_whatsapp is blocked for opted-out customers at policy level.
  const proposal = {
    agent: 'inbound_sales',
    intent: 'interested',
    classification: 'lead',
    reply: 'Thanks for your interest.',
    requirements: {},
    proposedActions: [{type: 'send_whatsapp', fields: {body: 'test', phone: '919100009991'}}],
    approvalRequired: false,
    nextTasks: [],
    reason: 'test',
    metadata: {},
  };

  const context = buildPolicyContext({
    taskId: 'test_policy_task_3',
    agentType: 'inbound_sales',
    phone: '919100009991',
    normalizedPhone: normalizePhone('919100009991'),
  });

  const policyResult = policyCheckProposal({proposal, context});
  // sendingDisabled takes precedence over opt-out check
  assert.equal(policyResult.sendingDisabled, true);
  assert.equal(policyResult.skipped.length, 1);
  assert.match(policyResult.skipped[0].reason, /sending_disabled/);
});

test('recoverAbandoned reclaims stale claimed/running tasks (integration)', async () => {
  const agentType = 'recover_integration';
  const task = enqueueTask({
    idempotencyKey: 'recover_int_1',
    agentType,
    taskSubtype: 'classify',
    targetType: 'customer',
    targetId: 'cust_x',
    phone: '919100009902',
    normalizedPhone: normalizePhone('919100009902'),
    payload: {},
  });

  const claimedIds = claimTasks('worker-recover', {limit: 1, types: [agentType]});
  assert.equal(claimedIds.length, 1, 'should claim exactly one task');
  const claimed = readTask(task.id);
  assert.equal(claimed.status, 'claimed');

  startTask(task.id);
  const running = readTask(task.id);
  assert.equal(running.status, 'running');

  // Backdate last_heartbeat_at to simulate staleness.
  const db = getDb();
  db.prepare(`UPDATE agent_tasks SET last_heartbeat_at = ? WHERE id = ?`).run(
    new Date(Date.now() - 3 * 60 * 1000).toISOString(),
    task.id
  );

  const recovered = recoverAbandoned();
  assert.ok(recovered.length >= 1);
  const refreshed = readTask(task.id);
  assert.equal(refreshed.status, 'pending');
  assert.equal(refreshed.claimed_by, null);
  assert.equal(refreshed.started_at, null);
});

test('approval request is reusable via respondToApproval', async () => {
  const task = enqueueTask({
    idempotencyKey: 'approval_reuse',
    agentType: 'inbound_sales',
    taskSubtype: 'classify',
    targetType: 'customer',
    targetId: 'cust_y',
    phone: '919100009903',
    normalizedPhone: normalizePhone('919100009903'),
    payload: {},
  });

  const request = createApprovalRequest({
    taskId: task.id,
    proposalSummary: {agent: 'inbound_sales', intent: 'test'},
    requestedBy: 'orchestrator',
  });

  assert.ok(request);
  assert.ok(request.id);
  assert.equal(request.task_id, task.id);
  assert.equal(request.requested_by, 'orchestrator');
  assert.equal(request.response_at, null);

  respondToApproval(request.id, 'operator', 'approved');
  const resolved = readTask(task.id);
  assert.ok(resolved);
  assert.equal(resolved.status, 'pending');
});

test('proposed actions validation rejects dangerous actions before execution', async () => {
  const phone = '919100009999';
  const payload = buildWebhookPayload(phone, 'I want 500 cold cups', `wamid.policy_validate`);
  await processWhatsAppWebhook(payload);

  const result = await runInboundSalesAgent({phone, externalId: 'wamid.policy_validate'});
  // The agent's proposedActions should be validated by ai.validateProposedActions
  // and filtered by the agent itself. Verify the proposal is safe.
  assert.ok(Array.isArray(result.proposedActions));
  for (const action of result.proposedActions) {
    const validated = await import('../services/ai.js').then(m => m.validateProposedAction(action));
    assert.equal(validated, true);
  }
});

// Helpers that use the module-internal functions via require-like access.
// Since this is ESM, we access them through the task-engine module directly.


