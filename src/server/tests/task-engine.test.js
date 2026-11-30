import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dbFile = path.join(os.tmpdir(), `sipzy-tasks-${process.pid}-${Date.now()}.db`);
process.env.SIPZY_DB_FILE = dbFile;
process.env.DRY_RUN = 'true';
process.env.WHATSAPP_SENDING_ENABLED = 'false';

const { initDb, closeDb } = await import('../db/index.js');
initDb();

const engine = await import('../services/task-engine.js');
const { getDb } = await import('../db/index.js');
const db = getDb;

after(() => {
  closeDb();
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(dbFile + suffix); } catch {}
  }
});

test('enqueueTask creates a pending task', () => {
  const task = engine.enqueueTask({
    idempotencyKey: 't1',
    agentType: 'inbound_sales',
    taskSubtype: 'classify_and_draft',
    targetType: 'whatsapp_event',
    targetId: 'msg-1',
    phone: '919100000099',
    normalizedPhone: '919100000099',
    payload: { body: 'Need 500 cold cups.' },
  });

  assert.ok(task);
  assert.equal(task.idempotency_key, 't1');
  assert.equal(task.agent_type, 'inbound_sales');
  assert.equal(task.status, 'pending');
  assert.equal(task.attempt, 0);
});

test('enqueueTask is idempotent for the same key', () => {
  const first = engine.enqueueTask({
    idempotencyKey: 't2',
    agentType: 'inbound_sales',
    payload: { body: 'first' },
  });
  const second = engine.enqueueTask({
    idempotencyKey: 't2',
    agentType: 'inbound_sales',
    payload: { body: 'second' },
  });

  assert.equal(first.id, second.id);
  assert.equal(second.payload.body, 'first'); // not overwritten
});

test('enqueueTask revives a hold/pending task with the same key', () => {
  const task = engine.enqueueTask({
    idempotencyKey: 't3',
    agentType: 'inbound_sales',
    payload: { body: 'original' },
  });
  engine.holdTask(task.id, 'manual_hold');

  const revived = engine.enqueueTask({
    idempotencyKey: 't3',
    agentType: 'inbound_sales',
    payload: { body: 'new' },
  });

  assert.equal(revived.status, 'pending');
  assert.equal(revived.payload.body, 'original');
});

test('enqueueTask returns existing terminal task without modification', () => {
  const task = engine.enqueueTask({
    idempotencyKey: 't4',
    agentType: 'inbound_sales',
    payload: { body: 'x' },
  });
  engine.completeTask(task.id, { done: true });

  const again = engine.enqueueTask({
    idempotencyKey: 't4',
    agentType: 'inbound_sales',
    payload: { body: 'y' },
  });

  assert.equal(again.id, task.id);
  assert.equal(again.status, 'completed');
});

test('claimTasks atomically claims pending tasks', () => {
  engine.enqueueTask({ idempotencyKey: 'c1', agentType: 'inbound_sales', payload: {} });
  engine.enqueueTask({ idempotencyKey: 'c2', agentType: 'inbound_sales', payload: {} });
  engine.enqueueTask({ idempotencyKey: 'c3', agentType: 'inbound_sales', payload: {} });

  const claimed = engine.claimTasks('worker-1', { limit: 2 });
  assert.equal(claimed.length, 2);

  const tasks = engine.listTasks({ status: 'claimed' });
  assert.equal(tasks.length, 2);
  assert.deepEqual(tasks.map((t) => t.claimed_by), ['worker-1', 'worker-1']);
});

test('startTask moves a claimed task to running', () => {
  const task = engine.enqueueTask({ idempotencyKey: 's1', agentType: 'start_task_test' });
  const claimedIds = engine.claimTasks('worker-1', { limit: 1, types: ['start_task_test'] });
  assert.equal(claimedIds.length, 1);
  assert.equal(claimedIds[0], task.id, `claimed id ${claimedIds[0]} should equal task id ${task.id}`);

  const started = engine.startTask(task.id);
  assert.ok(started);
  assert.equal(started.status, 'running');
  assert.ok(started.started_at);
});

test('completeTask stores result and records execution', () => {
  const task = engine.enqueueTask({ idempotencyKey: 'x1', agentType: 'complete_task_test' });
  const claimedIds = engine.claimTasks('worker-1', { limit: 1, types: ['complete_task_test'] });
  assert.equal(claimedIds.length, 1);
  assert.equal(claimedIds[0], task.id);
  engine.startTask(task.id);

  const completed = engine.completeTask(task.id, { reply: 'Thanks.' }, ['store_draft_reply']);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.result.reply, 'Thanks.');

  const executions = engine.listExecutionsForTask(task.id);
  assert.ok(executions.length >= 1);
  assert.equal(executions[0].outcome, 'completed');
  assert.deepEqual(executions[0].actions_taken, ['store_draft_reply']);
});

test('failTask with retryable error schedules backoff and keeps pending', () => {
  const task = engine.enqueueTask({
    idempotencyKey: 'f1',
    agentType: 'fail_task_test',
    maxAttempts: 3,
    timeoutMs: 1000,
  });
  engine.claimTasks('worker-1', { limit: 1, types: ['fail_task_test'] });
  engine.startTask(task.id);

  const failed = engine.failTask(task.id, 'transient_error', true);
  assert.equal(failed.status, 'pending');
  assert.equal(failed.attempt, 1);
  assert.ok(failed.next_run_at);
  assert.ok(failed.backoff_ms > 0);
});

test('failTask moves to dead_letter after max attempts', () => {
  const task = engine.enqueueTask({
    idempotencyKey: 'f2',
    agentType: 'fail_task_dead_test',
    maxAttempts: 2,
  });
  engine.claimTasks('worker-1', { limit: 1, types: ['fail_task_dead_test'] });
  engine.startTask(task.id);

  engine.failTask(task.id, 'error', true);
  const afterFirst = engine.readTask(task.id);
  assert.equal(afterFirst.status, 'pending');
  assert.equal(afterFirst.attempt, 1);

  engine.failTask(task.id, 'error', true);
  const afterSecond = engine.readTask(task.id);
  assert.equal(afterSecond.status, 'dead_letter');
  assert.ok(afterSecond.dead_letter_reason);
});

test('failTask with non-retryable error goes straight to dead_letter', () => {
  const task = engine.enqueueTask({ idempotencyKey: 'f3', agentType: 'fail_task_nonretry_test', maxAttempts: 5 });
  engine.claimTasks('worker-1', { limit: 1, types: ['fail_task_nonretry_test'] });
  engine.startTask(task.id);

  const dead = engine.failTask(task.id, 'invalid_proposal', false);
  assert.equal(dead.status, 'dead_letter');
});

test('recoverAbandoned reclaims stale running tasks', () => {
  const task = engine.enqueueTask({ idempotencyKey: 'a1', agentType: 'recover_test' });
  engine.claimTasks('worker-1', { limit: 1, types: ['recover_test'] });
  engine.startTask(task.id);

  // Simulate staleness by backdating last_heartbeat_at on the running task.
  db().prepare("UPDATE agent_tasks SET last_heartbeat_at = ? WHERE id = ?").run(
    new Date(Date.now() - 3 * 60 * 1000).toISOString(),
    task.id
  );

  const recovered = engine.recoverAbandoned();
  assert.ok(recovered.length >= 1);
  const refreshed = engine.readTask(task.id);
  assert.equal(refreshed.status, 'pending');
  assert.equal(refreshed.claimed_by, null);
  assert.equal(refreshed.started_at, null);
});

test('recoverAbandoned reclaims stale claimed tasks too', () => {
  const task = engine.enqueueTask({ idempotencyKey: 'a2', agentType: 'recover_claimed_test' });
  engine.claimTasks('worker-1', { limit: 1, types: ['recover_claimed_test'] });
  // Do NOT start it — leave it claimed but stale.

  // Simulate staleness by backdating claimed_at.
  db().prepare("UPDATE agent_tasks SET claimed_at = ? WHERE id = ?").run(
    new Date(Date.now() - 3 * 60 * 1000).toISOString(),
    task.id
  );

  const recovered = engine.recoverAbandoned();
  assert.ok(recovered.length >= 1);
  const refreshed = engine.readTask(task.id);
  assert.equal(refreshed.status, 'pending');
  assert.equal(refreshed.claimed_by, null);
});

test('holdTask and resumeTask transition correctly', () => {
  const task = engine.enqueueTask({ idempotencyKey: 'h1', agentType: 'inbound_sales' });
  const held = engine.holdTask(task.id, 'operator_pause');
  assert.equal(held.status, 'hold');
  assert.equal(held.hold_reason, 'operator_pause');

  const resumed = engine.resumeTask(task.id);
  assert.equal(resumed.status, 'pending');
  assert.equal(resumed.hold_reason, null);
});

test('pauseAll and resumeAll operate on engine-paused tasks', () => {
  engine.enqueueTask({ idempotencyKey: 'p1', agentType: 'inbound_sales' });
  engine.enqueueTask({ idempotencyKey: 'p2', agentType: 'inbound_sales' });

  engine.pauseAll('operator_pause');
  const paused = engine.listTasks({ status: 'hold' });
  assert.ok(paused.length >= 2);

  engine.resumeAll();
  const resumed = engine.listTasks({ status: 'pending' });
  assert.ok(resumed.length >= 2);
});

test('emergencyStop pauses claimable tasks and marks stale running as hold', () => {
  engine.enqueueTask({ idempotencyKey: 'e1', agentType: 'inbound_sales' });
  const running = engine.enqueueTask({ idempotencyKey: 'e2', agentType: 'inbound_sales' });
  engine.claimTasks('worker-1', { limit: 1, types: ['inbound_sales'] });
  engine.startTask(running.id);

  engine.emergencyStop('operator_emergency_stop');

  const claimable = engine.listTasks({ status: 'hold' });
  assert.ok(claimable.length >= 1);

  const stopped = engine.readTask(running.id);
  assert.equal(stopped.status, 'hold');
});

test('approval request lifecycle', () => {
  const task = engine.enqueueTask({ idempotencyKey: 'ap1', agentType: 'inbound_sales' });

  const request = engine.createApprovalRequest({
    taskId: task.id,
    proposalSummary: { intent: 'quote_requested' },
    requestedBy: 'system',
  });
  assert.ok(request);
  assert.equal(request.task_id, task.id);

  const pending = engine.listApprovalRequests({ status: 'pending' });
  assert.ok(pending.length >= 1);

  const responded = engine.respondToApproval(request.id, 'operator', 'approved');
  assert.equal(responded.response, 'approved');
  assert.equal(responded.responded_by, 'operator');
});

test('listTasks filters by status and agent_type', () => {
  engine.enqueueTask({ idempotencyKey: 'lf1', agentType: 'inbound_sales' });
  engine.enqueueTask({ idempotencyKey: 'lf2', agentType: 'lead_qualification' });

  const inbound = engine.listTasks({ agentType: 'inbound_sales', limit: 10 });
  assert.ok(inbound.length >= 1);
  assert.ok(inbound.every((t) => t.agent_type === 'inbound_sales'));

  const all = engine.listTasks({ status: 'pending', limit: 10 });
  assert.ok(all.length >= 2);
});
