import { claimTasks, startTask, heartbeat, completeTask, failTask, readTask, recoverAbandoned, pauseAll, resumeAll, emergencyStop, listTasks, isDryRun } from './task-engine.js';
import { executeTask, PIPELINE_AGENT_TYPE, LEAF_AGENT_TYPES } from './sales-manager.js';
import { getDb } from '../db/index.js';

/**
 * Phase 4.6 — Background Worker.
 *
 * A reliable worker that reuses the existing task engine:
 *   1. Claim eligible tasks atomically (claimTasks).
 *   2. Start them (startTask).
 *   3. Execute through the Sales Manager's executeTask (which dispatches to
 *      leaf outbound agents, pipeline coordination, or the existing inbound
 *      orchestrator — no duplication).
 *   4. Heartbeat while running.
 *   5. Complete on success; fail with retry/backoff on transient error; dead-letter
 *      on non-retryable or max-attempts-exceeded.
 *   6. Recover abandoned tasks (recoverAbandoned).
 *   7. Support pause/resume and emergency stop using the existing engine operators.
 *
 * Does NOT create a second task queue. All state lives in agent_tasks via the
 * existing task engine.
 *
 * The worker does NOT start automatically. It is exported for explicit use, and
 * the default startWorker() entrypoint respects SCHEDULER_ENABLED (off by default
 * in this project's config). No external API calls are made by the worker itself;
 * any outbound API calls happen inside the leaf agents when they run, under the
 * existing DRY_RUN / sending-disabled / paid-AI-disabled guards.
 */

const DEFAULT_LIMIT = 5;
const DEFAULT_TYPES = [
  'lead_discovery',
  'market_research',
  'lead_qualification',
  'outreach_drafting',
  'followup_coordination',
  PIPELINE_AGENT_TYPE,
  'inbound_sales',
];

/** @type {boolean | null} */
let started = null;

/** @type {string} worker identity used for claimTasks */
let workerId = '';

/** @type {boolean} whether the worker should keep looping */
let running = false;

/** @type {boolean} whether a cycle is in progress (prevents overlapping cycles) */
let busy = false;

/** @type {ReturnType<import('node:timers').setInterval> | null} */
let timer = null;

/** @type {number} milliseconds between claim+execute cycles */
let intervalMs = 5000;

/**
 * Start the worker loop.
 *
 * Respects SCHEDULER_ENABLED: if it is not explicitly 'true', the worker logs a
 * warning and does not enter the loop. This matches the project's current config
 * (SCHEDULER_ENABLED is not set). To run the worker, set SCHEDULER_ENABLED=true
 * explicitly.
 *
 * The worker claims tasks across all outbound leaf types plus pipelines plus the
 * existing inbound_sales type, so it can drive both inbound and outbound work from
 * one loop when enabled.
 */
export function startWorker(options = {}) {
  if (started === true) {
    return { started: true, workerId };
  }

  const enabled = process.env.SCHEDULER_ENABLED === 'true';
  if (!enabled) {
    console.warn(
      '[worker] startWorker() called but SCHEDULER_ENABLED is not "true".',
      'The worker loop will not start. Set SCHEDULER_ENABLED=true to enable.'
    );
    started = false;
    return { started: false, reason: 'SCHEDULER_ENABLED not true' };
  }

  workerId = options.workerId || `worker-${(process.pid || 0)}-${Date.now()}`;
  intervalMs = Number(options.intervalMs) || 5000;
  running = true;
  started = true;

  timer = setInterval(async () => {
      if (!running || busy) return;
      busy = true;
      try {
        await runOneCycle();
      } catch (err) {
        console.error(`[worker:${workerId}] cycle error: ${err.message}`);
      } finally {
        busy = false;
      }
    }, Math.max(1000, intervalMs));

  return { started: true, workerId, intervalMs };
}

/**
 * Stop the worker loop gracefully.
 */
export function stopWorker() {
  running = false;
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  started = false;
}

/**
 * Pause the worker: stop claiming new tasks, but let the current cycle finish.
 * Already-claimed tasks continue to run (the engine does not forcibly interrupt
 * in-flight tasks; use emergencyStop for that).
 */
export function pauseWorker() {
  running = false;
}

/**
 * Resume a paused worker.
 */
export function resumeWorker() {
  if (started !== true) {
    return { started: false, reason: 'worker not started' };
  }
  running = true;
  return { started: true, workerId };
}

/**
 * Emergency stop: pause claiming and mark stale running tasks as hold so they
 * are reclaimed by the next recoverAbandoned pass.
 */
export function emergencyStopWorker(reason = 'operator_emergency_stop') {
  pauseWorker();
  emergencyStop(reason);
}

/**
 * Run one claim→execute→retry cycle.
 *
 * Claims up to DEFAULT_LIMIT tasks across the configured types, starts each,
 * executes via executeTask, and heartbeats throughout. On failure, delegates to
 * failTask which applies retry/backoff/dead-letter semantics.
 */
async function runOneCycle() {
  const claimed = claimTasks(workerId, { limit: DEFAULT_LIMIT, types: DEFAULT_TYPES });
  if (!claimed.length) {
    recoverAbandoned(); // periodic recovery even when nothing was claimed
    return;
  }

  for (const taskId of claimed) {
    await runOneTask(taskId);
  }
}

/**
 * Claim → start → execute one task with heartbeat and error handling.
 */
async function runOneTask(taskId) {
  // Re-read to be safe; claimTasks already moved it to claimed.
  const task = readTask(taskId);
  if (!task) return;
  if (task.status !== 'claimed') return;

  const started = startTask(taskId);
  if (!started) {
    // Another worker may have run it already, or it was recovered in the meantime.
    return;
  }

  heartbeat(taskId);

  let result;
  try {
    result = await executeTask(taskId);
  } catch (err) {
    console.error(`[worker:${workerId}] executeTask error for ${taskId}: ${err.message}`);
    result = failTask(taskId, `worker_execute_error:${err.message}`, true);
  }

  // If executeTask completed the task, result.status will be terminal.
  // If it held for approval, status will be 'hold' — that's fine, worker moves on.
  if (!result) {
    // executeTask returned null (e.g. no task claimed); nothing to do.
    return;
  }

  if (result.status === 'completed' || result.status === 'failed' || result.status === 'dead_letter' || result.status === 'hold') {
    // Terminal or held; worker done with this task.
    return;
  }

  // If the task is still pending/running after executeTask, something unexpected
  // happened. Fail it as non-retryable to avoid a stuck task.
  if (result.status === 'pending' || result.status === 'running' || result.status === 'claimed') {
    failTask(taskId, `unexpected_post_execute_status:${result.status}`, false);
  }
}

// ── Diagnostics ──────────────────────────────────────────────────────────────

/**
 * Return worker status.
 */
export function workerStatus() {
  return {
    started: started === true,
    workerId,
    intervalMs,
    schedulerEnabled: process.env.SCHEDULER_ENABLED === 'true',
    dryRun: isDryRun(),
    sendingEnabled: process.env.WHATSAPP_SENDING_ENABLED === 'true',
    paidAiEnabled: process.env.AI_PAID_CALLS_ENABLED === 'true',
  };
}

/**
 * List currently claimable tasks for observability.
 */
export async function listClaimableTasks({ limit = 20 } = {}) {
  const engine = await import('./task-engine.js');
  return engine.listTasks({ status: 'pending', limit });
}

// ── Exports ──────────────────────────────────────────────────────────────────
export { started, running, timer, workerId };
export default {
  startWorker,
  stopWorker,
  pauseWorker,
  resumeWorker,
  emergencyStopWorker,
  workerStatus,
  listClaimableTasks,
};
