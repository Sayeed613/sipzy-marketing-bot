import crypto from 'node:crypto';
import { getDb } from '../db/index.js';

const db = () => getDb();

function nowIso() {
  return new Date().toISOString();
}

function parseJson(value, fallback) {
  try { return value ? JSON.parse(value) : fallback; } catch { return fallback; }
}

function rowToTask(row) {
  if (!row) return null;
  return {
    ...row,
    payload: parseJson(row.payload, {}),
    proposal: parseJson(row.proposal, null),
    result: parseJson(row.result, null),
  };
}

function rowToExecution(row) {
  if (!row) return null;
  return {
    ...row,
    input_summary: parseJson(row.input_summary, {}),
    decision: parseJson(row.decision, {}),
    actions_taken: parseJson(row.actions_taken, []),
  };
}

function rowToApproval(row) {
  if (!row) return null;
  return {
    ...row,
    proposal_summary: parseJson(row.proposal_summary, {}),
  };
}

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'dead_letter']);
const CLAIMABLE_STATUSES = new Set(['pending', 'hold']);

/**
 * Enqueue a task idempotently.
 * If a task with the same idempotency_key exists and is terminal,
 * returns the existing task without modification. Otherwise inserts
 * or returns the existing pending/hold task.
 */
export function enqueueTask({
  idempotencyKey,
  agentType,
  taskSubtype,
  targetType,
  targetId,
  phone,
  normalizedPhone,
  payload = {},
  priority = 0,
  maxAttempts = 5,
  timeoutMs = 60000,
  abandonAfterMs = 180000,
} = {}) {
  if (!idempotencyKey || !agentType) {
    throw new Error('enqueueTask requires idempotencyKey and agentType');
  }
  const dbNow = nowIso();
  const existing = db().prepare(
    'SELECT * FROM agent_tasks WHERE idempotency_key = ?'
  ).get(idempotencyKey);

  if (existing) {
    if (TERMINAL_STATUSES.has(existing.status)) {
      // Idempotent no-op: do not modify a completed/failed/dead_letter task.
      return rowToTask(existing);
    }
    if (CLAIMABLE_STATUSES.has(existing.status)) {
      // Revive a hold/pending task for retry/replay without overwriting payload.
      db().prepare(
        `UPDATE agent_tasks
         SET status = 'pending', hold_reason = NULL, priority = ?,
             max_attempts = ?, timeout_ms = ?, abandon_after_ms = ?,
             updated_at = ?
         WHERE id = ?`
      ).run(priority, maxAttempts, timeoutMs, abandonAfterMs, dbNow, existing.id);
      return rowToTask(db().prepare('SELECT * FROM agent_tasks WHERE id = ?').get(existing.id));
    }
    // running/claimed etc.: do not override; return existing.
    return rowToTask(existing);
  }

  const id = crypto.randomUUID();
  db().prepare(
    `INSERT INTO agent_tasks
      (id, idempotency_key, agent_type, task_subtype, target_type, target_id, phone,
       normalized_phone, payload, status, priority, max_attempts, timeout_ms,
       abandon_after_ms, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`
  ).run(
    id, idempotencyKey, agentType, taskSubtype, targetType, targetId, phone,
    normalizedPhone, JSON.stringify(payload), priority, maxAttempts, timeoutMs,
    abandonAfterMs, dbNow, dbNow
  );
  return rowToTask(db().prepare('SELECT * FROM agent_tasks WHERE id = ?').get(id));
}

/**
 * Atomically claim pending/hold tasks for a worker.
 * Claims up to `limit` tasks, ordered by priority desc then created_at asc,
 * with next_run_at <= now.
 */
export function claimTasks(workerId, { limit = 1, types = null } = {}) {
  const dbNow = nowIso();
  const selectSql = (
    `SELECT id FROM agent_tasks
     WHERE status IN ('pending','hold')
       AND (next_run_at IS NULL OR next_run_at <= ?)` +
    (types && types.length
      ? ` AND agent_type IN (${types.map(() => '?').join(',')})`
      : '') +
    ' ORDER BY priority DESC, created_at ASC LIMIT ?'
  );
  const selectParams = types && types.length
    ? [dbNow, ...types, limit]
    : [dbNow, limit];
  const selected = db().prepare(selectSql).all(...selectParams);
  if (!selected.length) return [];

  const ids = selected.map((r) => r.id);
  const placeholders = ids.map(() => '?').join(',');
  db().prepare(
    `UPDATE agent_tasks
     SET status = 'claimed', claimed_by = ?, claimed_at = ?,
         updated_at = ?
     WHERE id IN (${placeholders})`
  ).run(workerId, dbNow, dbNow, ...ids);

  return ids;
}

/**
 * Start a claimed task: move to running, set started_at.
 */
export function startTask(id) {
  const dbNow = nowIso();
  db().prepare(
    `UPDATE agent_tasks
     SET status = 'running', started_at = ?, last_heartbeat_at = ?, updated_at = ?
     WHERE id = ? AND status = 'claimed'`
  ).run(dbNow, dbNow, dbNow, id);
  if (db().prepare('SELECT changes() AS n').get().n === 0) return null;
  return db().prepare('SELECT * FROM agent_tasks WHERE id = ?').get(id);
}

/**
 * Heartbeat for a running task.
 */
export function heartbeat(id) {
  const dbNow = nowIso();
  db().prepare(
    `UPDATE agent_tasks SET last_heartbeat_at = ?, updated_at = ? WHERE id = ? AND status = 'running'`
  ).run(dbNow, dbNow, id);
}

/**
 * Complete a task: store result, move to completed.
 */
export function completeTask(id, result, executedActions = []) {
  const dbNow = nowIso();
  const before = readTask(id);
  db().prepare(
    `UPDATE agent_tasks
     SET status = 'completed', result = ?, updated_at = ?, last_heartbeat_at = ?
     WHERE id = ? AND status IN ('pending','claimed','running','executing','proposal_ready','approval_required','approved')`
  ).run(JSON.stringify(result), dbNow, dbNow, id);

  // record execution entry
  recordExecution({
    taskId: id,
    agentType: before?.agent_type || '',
    decision: before?.proposal || null,
    actionsTaken: executedActions,
    approval: before?.approval_status || 'none',
    dryRun: isDryRun(),
    outcome: 'completed',
  });

  return rowToTask(db().prepare('SELECT * FROM agent_tasks WHERE id = ?').get(id));
}

/**
 * Fail a task with retry semantics.
 * retryable=true -> increment attempt, compute backoff, maybe dead-letter.
 * retryable=false -> immediate dead-letter.
 */
export function failTask(id, errorMessage, retryable = true) {
  const task = readTask(id);
  if (!task) return null;

  const dbNow = nowIso();
  const attempt = (task.attempt || 0) + 1;
  const maxAttempts = task.max_attempts || 5;

  if (!retryable || attempt >= maxAttempts) {
    moveToDeadLetter(id, errorMessage || 'max attempts exceeded');
    return rowToTask(db().prepare('SELECT * FROM agent_tasks WHERE id = ?').get(id));
  }

  const baseBackoffMs = 1000;
  const backoffMs = Math.min(
    baseBackoffMs * Math.pow(2, attempt - 1) + jitterMs(),
    15 * 60 * 1000
  );
  const nextRunAt = new Date(Date.now() + backoffMs).toISOString();

  db().prepare(
    `UPDATE agent_tasks
     SET status = 'pending', attempt = ?, backoff_ms = ?, next_run_at = ?,
         error = ?, updated_at = ?, last_heartbeat_at = ?, started_at = NULL,
         claimed_by = NULL, claimed_at = NULL
     WHERE id = ?`
  ).run(attempt, backoffMs, nextRunAt, errorMessage, dbNow, dbNow, id);

  return rowToTask(db().prepare('SELECT * FROM agent_tasks WHERE id = ?').get(id));
}

/**
 * Move a task to dead_letter with a reason.
 */
export function moveToDeadLetter(id, reason) {
  const dbNow = nowIso();
  const task = readTask(id);
  db().prepare(
    `UPDATE agent_tasks
     SET status = 'dead_letter', dead_letter_reason = ?, error = COALESCE(error, ?),
         updated_at = ?, last_heartbeat_at = ?
     WHERE id = ?`
  ).run(reason, reason, dbNow, dbNow, id);

  recordExecution({
    taskId: id,
    agentType: task?.agent_type || '',
    decision: task?.proposal || null,
    actionsTaken: [],
    approval: task?.approval_status || 'none',
    dryRun: isDryRun(),
    outcome: 'dead_letter',
    error: reason,
  });

  return rowToTask(db().prepare('SELECT * FROM agent_tasks WHERE id = ?').get(id));
}

/**
 * Operator-initiated re-queue of a dead_letter/hold/failed task.
 */
export function rerunTask(id) {
  const task = readTask(id);
  if (!task) return null;
  const dbNow = nowIso();
  db().prepare(
    `UPDATE agent_tasks
     SET status = 'pending', attempt = 0, backoff_ms = 0, next_run_at = NULL,
         dead_letter_reason = NULL, error = NULL, hold_reason = NULL,
         updated_at = ?
     WHERE id = ?`
  ).run(dbNow, id);
  return rowToTask(db().prepare('SELECT * FROM agent_tasks WHERE id = ?').get(id));
}

/**
 * Hold a task (operator pause or safety block).
 */
export function holdTask(id, reason) {
  const dbNow = nowIso();
  db().prepare(
    `UPDATE agent_tasks SET status = 'hold', hold_reason = ?, updated_at = ? WHERE id = ?`
  ).run(reason, dbNow, id);
  return rowToTask(db().prepare('SELECT * FROM agent_tasks WHERE id = ?').get(id));
}

/**
 * Resume a held task back to pending.
 */
export function resumeTask(id) {
  const dbNow = nowIso();
  db().prepare(
    `UPDATE agent_tasks SET status = 'pending', hold_reason = NULL, updated_at = ? WHERE id = ?`
  ).run(dbNow, id);
  return rowToTask(db().prepare('SELECT * FROM agent_tasks WHERE id = ?').get(id));
}

/**
 * Recover abandoned tasks: reclaim claimed/running tasks whose
 * claimed_at/heartbeat are stale.
 */
export function recoverAbandoned() {
  const dbNow = nowIso();
  const abandonBefore = new Date(Date.now() - 2 * 60 * 1000).toISOString();
  const recovered = [];

  const reclaimStmt = db().prepare(
    `UPDATE agent_tasks
     SET status = 'pending', claimed_by = NULL, claimed_at = NULL,
         started_at = NULL, last_heartbeat_at = NULL, updated_at = ?
     WHERE id = ?`
  );

  const staleClaimed = db().prepare(
    `SELECT id FROM agent_tasks WHERE status = 'claimed' AND claimed_at < ?`
  ).all(abandonBefore);
  for (const row of staleClaimed) {
    reclaimStmt.run(dbNow, row.id);
    recovered.push(row.id);
  }

  const staleRunning = db().prepare(
    `SELECT id FROM agent_tasks WHERE status = 'running' AND (last_heartbeat_at IS NULL OR last_heartbeat_at < ?)`
  ).all(abandonBefore);
  for (const row of staleRunning) {
    reclaimStmt.run(dbNow, row.id);
    recovered.push(row.id);
  }

  return recovered;
}

/**
 * Global pause: move newly claimable tasks to hold.
 * Does not forcibly interrupt in-flight running tasks; those are handled
 * by emergency stop if needed.
 */
export function pauseAll(reason = 'operator_pause') {
  const dbNow = nowIso();
  const stmt = db().prepare(
    `UPDATE agent_tasks SET status = 'hold', hold_reason = ?, updated_at = ? WHERE status IN ('pending','hold')`
  );
  stmt.run(reason, dbNow);
  return { paused: stmt.changes };
}

/**
 * Resume all held tasks that were paused by the engine.
 */
export function resumeAll() {
  const dbNow = nowIso();
  const stmt = db().prepare(
    `UPDATE agent_tasks SET status = 'pending', hold_reason = NULL, updated_at = ? WHERE status = 'hold' AND hold_reason = 'operator_pause'`
  );
  stmt.run(dbNow);
  return { resumed: stmt.changes };
}

/**
 * Emergency stop: hold newly claimable tasks and mark stale running tasks
 * as held so they are reclaimed by the next recover pass.
 */
export function emergencyStop(reason = 'operator_emergency_stop') {
  const paused = pauseAll(reason);
  const dbNow = nowIso();
  const stopBefore = new Date(Date.now() - 1 * 60 * 1000).toISOString();
  const stmt = db().prepare(
    `UPDATE agent_tasks
     SET status = 'hold', hold_reason = ?, updated_at = ?, last_heartbeat_at = ?
     WHERE status = 'running' AND (last_heartbeat_at < ? OR last_heartbeat_at IS NULL)`
  );
  stmt.run(reason, dbNow, dbNow, stopBefore);
  return { paused: paused.paused, stopped: stmt.changes };
}

/**
 * Read a task by id.
 */
export function readTask(id) {
  return rowToTask(db().prepare('SELECT * FROM agent_tasks WHERE id = ?').get(id));
}

/**
 * List tasks with optional filters.
 */
export function listTasks(filters = {}) {
  const { status, agentType, targetType, targetId, phone, limit } = filters;
  const conditions = [];
  const params = [];
  if (status) { conditions.push('status = ?'); params.push(status); }
  if (agentType) { conditions.push('agent_type = ?'); params.push(agentType); }
  if (targetType) { conditions.push('target_type = ?'); params.push(targetType); }
  if (targetId) { conditions.push('target_id = ?'); params.push(targetId); }
  if (phone) { conditions.push('normalized_phone = ?'); params.push(phone); }

  let sql = 'SELECT * FROM agent_tasks';
  if (conditions.length) sql += ' WHERE ' + conditions.join(' AND ');
  sql += ' ORDER BY created_at DESC';
  if (limit) { sql += ' LIMIT ?'; params.push(Number(limit)); }

  return db().prepare(sql).all(...params).map(rowToTask);
}

/**
 * Read the execution log for a task.
 */
export function listExecutionsForTask(taskId, { limit } = {}) {
  let sql = 'SELECT * FROM agent_executions WHERE task_id = ? ORDER BY created_at DESC';
  const params = [taskId];
  if (limit) { sql += ' LIMIT ?'; params.push(Number(limit)); }
  return db().prepare(sql).all(...params).map(rowToExecution);
}

/**
 * List executions with optional filters.
 */
export function listExecutions(filters = {}) {
  const { agentType, outcome, limit } = filters;
  const conditions = [];
  const params = [];
  if (agentType) { conditions.push('agent_type = ?'); params.push(agentType); }
  if (outcome) { conditions.push('outcome = ?'); params.push(outcome); }

  let sql = 'SELECT * FROM agent_executions';
  if (conditions.length) sql += ' WHERE ' + conditions.join(' AND ');
  sql += ' ORDER BY created_at DESC';
  if (limit) { sql += ' LIMIT ?'; params.push(Number(limit)); }

  return db().prepare(sql).all(...params).map(rowToExecution);
}

/**
 * Create an approval request for a task whose proposal needs human review.
 */
export function createApprovalRequest({ taskId, proposalSummary, requestedBy = 'system' } = {}) {
  const dbNow = nowIso();
  const id = crypto.randomUUID();
  db().prepare(
    `INSERT INTO agent_approval_requests
      (id, task_id, proposal_summary, requested_by, requested_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(id, taskId, JSON.stringify(proposalSummary), requestedBy, dbNow, dbNow);
  return rowToApproval(db().prepare('SELECT * FROM agent_approval_requests WHERE id = ?').get(id));
}

/**
 * Respond to an approval request.
 */
export function respondToApproval(requestId, respondedBy, response) {
  const dbNow = nowIso();
  const validResponses = new Set(['approved', 'rejected']);
  if (!validResponses.has(response)) throw new Error('invalid approval response');
  db().prepare(
    `UPDATE agent_approval_requests
     SET responded_by = ?, response = ?, response_at = ?, created_at = ?
     WHERE id = ?`
  ).run(respondedBy, response, dbNow, dbNow, requestId);
  return rowToApproval(db().prepare('SELECT * FROM agent_approval_requests WHERE id = ?').get(requestId));
}

/**
 * Read an approval request by id.
 */
export function readApprovalRequest(id) {
  return rowToApproval(db().prepare('SELECT * FROM agent_approval_requests WHERE id = ?').get(id));
}

/**
 * List approval requests.
 */
export function listApprovalRequests({ status } = {}) {
  let sql = 'SELECT * FROM agent_approval_requests ORDER BY created_at DESC';
  const params = [];
  if (status === 'pending') {
    // pending = has no response yet
    sql = 'SELECT * FROM agent_approval_requests WHERE response_at IS NULL ORDER BY created_at DESC';
  }
  return db().prepare(sql).all(...params).map(rowToApproval);
}

/**
 * Record an execution log entry for auditing and analytics.
 */
function recordExecution({
  taskId,
  agentType,
  inputSummary = {},
  decision = null,
  actionsTaken = [],
  approval = 'none',
  dryRun = false,
  outcome = 'pending',
  error = null,
  modelUsed = null,
  latencyMs = null,
} = {}) {
  const id = crypto.randomUUID();
  const dbNow = nowIso();
  db().prepare(
    `INSERT INTO agent_executions
      (id, task_id, agent_type, input_summary, decision, actions_taken,
       approval, dry_run, model_used, latency_ms, outcome, error, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id, taskId, agentType,
    JSON.stringify(inputSummary),
    decision ? JSON.stringify(decision) : null,
    JSON.stringify(actionsTaken),
    approval,
    dryRun ? 1 : 0,
    modelUsed || null,
    latencyMs || null,
    outcome,
    error || null,
    dbNow
  );
}

function jitterMs() {
  return Math.floor(Math.random() * 200);
}

export function isDryRun() {
  return process.env.DRY_RUN !== 'false';
}

export default {
  enqueueTask,
  claimTasks,
  startTask,
  heartbeat,
  completeTask,
  failTask,
  moveToDeadLetter,
  rerunTask,
  holdTask,
  resumeTask,
  recoverAbandoned,
  pauseAll,
  resumeAll,
  emergencyStop,
  readTask,
  listTasks,
  listExecutionsForTask,
  listExecutions,
  createApprovalRequest,
  respondToApproval,
  readApprovalRequest,
  listApprovalRequests,
  isDryRun,
};
