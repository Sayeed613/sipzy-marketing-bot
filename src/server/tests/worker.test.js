import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';

// Isolated throwaway database for this test file.
const dbFile = path.resolve('data', `sipzy-worker-test-${Date.now()}.db`);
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
const { enqueueTask, readTask, startTask, heartbeat, completeTask, failTask, holdTask, claimTasks, resumeTask, recoverAbandoned, pauseAll, resumeAll, emergencyStop, listTasks, listExecutionsForTask, createApprovalRequest, respondToApproval } = engine;

const sm = await import('../services/sales-manager.js');
const { executeTask, executeLeafTask, PIPELINE_AGENT_TYPE, LEAF_AGENT_TYPES } = sm;

const worker = await import('../services/worker.js');

const leads = await import('../services/leads.js');
const { createLead } = leads;

// ── Helpers ──────────────────────────────────────────────────────────────────

let _priorityCounter = 0;
function nextPriority() {
  return ++_priorityCounter;
}

function createLeafTask(agentType, targetId, payload = {}) {
  return enqueueTask({
    idempotencyKey: `wtest:${agentType}:${targetId}:${Date.now()}`,
    agentType,
    taskSubtype: leafSubtypeFor(agentType),
    targetType: 'lead',
    targetId,
    phone: '',
    normalizedPhone: '',
    payload,
    priority: nextPriority(),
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

function createLeafTaskTyped(agentType, targetId, payload = {}) {
  return createLeafTask(agentType, targetId, payload);
}

// ── Claim + execute a leaf task ──────────────────────────────────────────────

test('worker can claim a leaf task by type and execute it via executeTask', async () => {
  const lead = createLead({
    id: cryptoRandomUuid(),
    business_name: 'Worker Claim Target',
    business_cat: 'Cafés',
    city: 'Pune',
    phone: '919100009920',
    lead_source: 'google_places',
    verification_status: 'unverified',
    approved_for_outreach: 0,
    whatsapp_opt_in: 0,
    place_id: 'worker-claim-1',
    created_at: new Date().toISOString(),
  });

  const task = createLeafTask('outreach_drafting', lead.id, {
    enquiryId: null,
    conversationId: null,
    productType: 'Cold',
  });

  assert.equal(task.status, 'pending');

  const claimed = claimTasks('worker-test-1', { limit: 1, types: ['outreach_drafting'] });
  assert.equal(claimed.length, 1);
  assert.equal(claimed[0], task.id);

  const started = startTask(task.id);
  assert.ok(started);
  assert.equal(started.status, 'running');

  heartbeat(task.id);
  const afterHeartbeat = readTask(task.id);
  assert.ok(afterHeartbeat.last_heartbeat_at);

  const result = await executeTask(task.id);
  assert.ok(result);

  const final = readTask(task.id);
  assert.ok(['completed', 'hold', 'proposal_ready'].includes(final.status), `expected terminal or held status, got ${final.status}`);
});

test('worker claims leaf tasks across multiple types in one cycle', async () => {
  const lead = createLead({
    id: cryptoRandomUuid(),
    business_name: 'Worker Multi Type Target',
    business_cat: 'Cafés',
    city: 'Pune',
    phone: '919100009921',
    lead_source: 'google_places',
    verification_status: 'unverified',
    approved_for_outreach: 0,
    whatsapp_opt_in: 0,
    place_id: 'worker-multi-1',
    created_at: new Date().toISOString(),
  });

  const discovery = createLeafTask('lead_discovery', lead.id, { city: 'Pune', category: 'Cafés' });
  const research = createLeafTask('market_research', lead.id);
  const qualification = createLeafTask('lead_qualification', lead.id);

  const claimed = claimTasks('worker-test-2', { limit: 3, types: ['lead_discovery', 'market_research', 'lead_qualification'] });
  assert.ok(claimed.length >= 1);
});

test('worker does not claim tasks outside its type filter', async () => {
  const lead = createLead({
    id: cryptoRandomUuid(),
    business_name: 'Worker Filter Target',
    business_cat: 'Cafés',
    city: 'Pune',
    phone: '919100009922',
    lead_source: 'google_places',
    verification_status: 'unverified',
    approved_for_outreach: 0,
    whatsapp_opt_in: 0,
    place_id: 'worker-filter-1',
    created_at: new Date().toISOString(),
  });

  const discovery = createLeafTask('lead_discovery', lead.id, { city: 'Pune', category: 'Cafés' });
  const research = createLeafTask('market_research', lead.id);

  const claimed = claimTasks('worker-test-3', { limit: 2, types: ['lead_discovery'] });
  assert.equal(claimed.length, 1);
  assert.equal(claimed[0], discovery.id);
});

// ── Retry / backoff / dead-letter via failTask ───────────────────────────────

test('worker retry path: failTask schedules backoff and keeps pending', async () => {
  const task = createLeafTask('lead_qualification', cryptoRandomUuid());

  const claimed = claimTasks('worker-retry-1', { limit: 1, types: ['lead_qualification'] });
  assert.equal(claimed.length, 1);

  startTask(task.id);

  const failed = failTask(task.id, 'transient_error', true);
  assert.equal(failed.status, 'pending');
  assert.equal(failed.attempt, 1);
  assert.ok(failed.next_run_at);
  assert.ok(failed.backoff_ms > 0);
});

test('worker dead-letter path: failTask moves to dead_letter after max attempts', async () => {
  const task = createLeafTask('lead_qualification', cryptoRandomUuid(), {}, 'wtest:max-attempts');

  // Lower max_attempts so we hit the limit quickly.
  const db = (await import('../db/index.js')).getDb();
  db.prepare("UPDATE agent_tasks SET max_attempts = 2 WHERE id = ?").run(task.id);

  const claimed = claimTasks('worker-dead-1', { limit: 1, types: ['lead_qualification'] });
  assert.equal(claimed.length, 1);

  startTask(task.id);

  failTask(task.id, 'error', true);
  const afterFirst = readTask(task.id);
  assert.equal(afterFirst.status, 'pending');
  assert.equal(afterFirst.attempt, 1);

  failTask(task.id, 'error', true);
  const afterSecond = readTask(task.id);
  assert.equal(afterSecond.status, 'dead_letter');
  assert.ok(afterSecond.dead_letter_reason);
});

test('worker non-retryable path: failTask goes straight to dead_letter', async () => {
  const task = createLeafTask('lead_qualification', cryptoRandomUuid());

  const claimed = claimTasks('worker-nonretry-1', { limit: 1, types: ['lead_qualification'] });
  assert.equal(claimed.length, 1);

  startTask(task.id);

  const dead = failTask(task.id, 'invalid_proposal', false);
  assert.equal(dead.status, 'dead_letter');
});

// ── Abandon recovery ─────────────────────────────────────────────────────────

test('worker can recover abandoned claimed tasks', async () => {
  const task = createLeafTask('lead_discovery', cryptoRandomUuid(), { city: 'Pune', category: 'Cafés' });

  const claimed = claimTasks('worker-recover-1', { limit: 1, types: ['lead_discovery'] });
  assert.equal(claimed.length, 1);

  // Backdate claimed_at to simulate staleness.
  const db = (await import('../db/index.js')).getDb();
  db.prepare("UPDATE agent_tasks SET claimed_at = ? WHERE id = ?").run(
    new Date(Date.now() - 3 * 60 * 1000).toISOString(),
    task.id,
  );

  const recovered = recoverAbandoned();
  assert.ok(recovered.length >= 1);
  const refreshed = readTask(task.id);
  assert.equal(refreshed.status, 'pending');
  assert.equal(refreshed.claimed_by, null);
});

test('worker can recover abandoned running tasks', async () => {
  const task = createLeafTask('lead_discovery', cryptoRandomUuid(), { city: 'Pune', category: 'Cafés' });

  const claimed = claimTasks('worker-recover-2', { limit: 1, types: ['lead_discovery'] });
  assert.equal(claimed.length, 1);

  startTask(task.id);

  // Backdate last_heartbeat_at to simulate staleness.
  const db = (await import('../db/index.js')).getDb();
  db.prepare("UPDATE agent_tasks SET last_heartbeat_at = ? WHERE id = ?").run(
    new Date(Date.now() - 3 * 60 * 1000).toISOString(),
    task.id,
  );

  const recovered = recoverAbandoned();
  assert.ok(recovered.length >= 1);
  const refreshed = readTask(task.id);
  assert.equal(refreshed.status, 'pending');
  assert.equal(refreshed.claimed_by, null);
  assert.equal(refreshed.started_at, null);
});

// ── Pause / resume / emergency stop ─────────────────────────────────────────

test('worker pauseAll holds pending/hold tasks', async () => {
  const task = createLeafTask('lead_discovery', cryptoRandomUuid(), { city: 'Pune', category: 'Cafés' });

  pauseAll('operator_pause');
  const paused = readTask(task.id);
  assert.equal(paused.status, 'hold');
  assert.equal(paused.hold_reason, 'operator_pause');
});

test('worker resumeAll resumes engine-paused tasks', async () => {
  const task = createLeafTask('lead_discovery', cryptoRandomUuid(), { city: 'Pune', category: 'Cafés' });

  pauseAll('operator_pause');
  resumeAll();

  const resumed = readTask(task.id);
  assert.equal(resumed.status, 'pending');
  assert.equal(resumed.hold_reason, null);
});

test('worker emergencyStop holds stale running tasks', async () => {
  const task = createLeafTask('lead_discovery', cryptoRandomUuid(), { city: 'Pune', category: 'Cafés' });

  const claimed = claimTasks('worker-emergency-1', { limit: 1, types: ['lead_discovery'] });
  assert.equal(claimed.length, 1);

  startTask(task.id);
  assert.equal(readTask(task.id).status, 'running', 'task should be running after startTask');

  // Backdate last_heartbeat_at well beyond the 1-minute threshold.
  const db = (await import('../db/index.js')).getDb();
  db.prepare("UPDATE agent_tasks SET last_heartbeat_at = ? WHERE id = ?").run(
    new Date(Date.now() - 5 * 60 * 1000).toISOString(),
    task.id,
  );

  // emergencyStop should transition this stale running task to 'hold'.
  emergencyStop('operator_emergency_stop');
  let t = readTask(task.id);
  assert.equal(t.status, 'hold', 'stale running task should be held by emergencyStop');
  assert.equal(t.hold_reason, 'operator_emergency_stop');

  // Re-start the task so it's running again with a fresh heartbeat.
  // We do this by setting status back to 'claimed' then calling startTask.
  db.prepare("UPDATE agent_tasks SET status = 'claimed', hold_reason = NULL, last_heartbeat_at = ? WHERE id = ?").run(
    new Date().toISOString(),
    task.id,
  );
  startTask(task.id);
  t = readTask(task.id);
  assert.equal(t.status, 'running', 'task should be running after restart');

  // emergencyStop should NOT transition a task with a fresh heartbeat.
  emergencyStop('operator_emergency_stop');
  t = readTask(task.id);
  assert.equal(t.status, 'running', 'task with fresh heartbeat should stay running');

  // Now backdate and call emergencyStop again — should hold the stale task.
  db.prepare("UPDATE agent_tasks SET last_heartbeat_at = ? WHERE id = ?").run(
    new Date(Date.now() - 5 * 60 * 1000).toISOString(),
    task.id,
  );
  emergencyStop('operator_emergency_stop');
  t = readTask(task.id);
  assert.equal(t.status, 'hold');
  assert.equal(t.hold_reason, 'operator_emergency_stop');
});

// ── Worker start semantics ───────────────────────────────────────────────────

test('worker startWorker is a no-op without SCHEDULER_ENABLED=true', async () => {
  // Use a fresh import so module state is clean. Note: Node ESM caches
  // modules within a file, so this returns the same instance as the top-level
  // import. We reset state first via stopWorker, then verify startWorker is a
  // no-op when SCHEDULER_ENABLED is not true.
  const freshWorker = await import('../services/worker.js');

  // Reset any prior state.
  if (freshWorker.timer) {
    clearInterval(freshWorker.timer);
    freshWorker.timer = null;
  }
  freshWorker.stopWorker();

  // After reset, started should be false (stopWorker sets it to false).
  assert.equal(freshWorker.started, false);

  const status = freshWorker.startWorker();
  assert.equal(status.started, false);
  assert.equal(status.reason, 'SCHEDULER_ENABLED not true');
  assert.equal(freshWorker.started, false);
});

test('worker stopWorker clears running flag', async () => {
  // Use a fresh import so we start from a clean module state.
  const freshWorker = await import('../services/worker.js');

  // Ensure not started.
  if (freshWorker.timer) {
    clearInterval(freshWorker.timer);
    freshWorker.timer = null;
  }

  // stopWorker should be idempotent and leave running=false.
  // It also clears any timer that might exist.
  freshWorker.stopWorker();
  assert.equal(freshWorker.running, false);
  assert.equal(freshWorker.started, false);
});

// ── Heartbeat + idempotency guard ────────────────────────────────────────────

test('heartbeat updates last_heartbeat_at on a running task', async () => {
  const task = createLeafTask('lead_discovery', cryptoRandomUuid(), { city: 'Pune', category: 'Cafés' });

  const claimed = claimTasks('worker-heartbeat-1', { limit: 1, types: ['lead_discovery'] });
  assert.equal(claimed.length, 1);

  startTask(task.id);
  const before = readTask(task.id);
  assert.equal(before.last_heartbeat_at, before.started_at);

  heartbeat(task.id);
  const after = readTask(task.id);
  assert.ok(after.last_heartbeat_at);
  assert.ok(new Date(after.last_heartbeat_at).getTime() >= new Date(before.started_at).getTime());
});

// ── Helpers ──────────────────────────────────────────────────────────────────

function cryptoRandomUuid() {
  return crypto.randomUUID();
}

import crypto from 'node:crypto';
