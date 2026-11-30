-- 002-agent-tasks.sql
-- Additive only. No existing tables or columns are altered.
-- Safe to run idempotently via IF NOT EXISTS.

CREATE TABLE IF NOT EXISTS agent_tasks (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT UNIQUE,
  agent_type TEXT NOT NULL DEFAULT '',
  task_subtype TEXT,
  target_type TEXT,
  target_id TEXT,
  phone TEXT,
  normalized_phone TEXT,
  payload JSON NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending',
  priority INTEGER NOT NULL DEFAULT 0,
  attempt INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  backoff_ms INTEGER NOT NULL DEFAULT 0,
  claimed_by TEXT,
  claimed_at TEXT,
  started_at TEXT,
  last_heartbeat_at TEXT,
  timeout_ms INTEGER NOT NULL DEFAULT 60000,
  abandon_after_ms INTEGER NOT NULL DEFAULT 180000,
  proposal JSON,
  approval_status TEXT NOT NULL DEFAULT 'none',
  approved_by TEXT,
  result JSON,
  error TEXT,
  dead_letter_reason TEXT,
  next_run_at TEXT,
  hold_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_executions (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  agent_type TEXT NOT NULL DEFAULT '',
  input_summary JSON,
  decision JSON,
  actions_taken JSON NOT NULL DEFAULT '[]',
  approval TEXT NOT NULL DEFAULT 'none',
  dry_run INTEGER NOT NULL DEFAULT 0,
  model_used TEXT,
  latency_ms INTEGER,
  outcome TEXT NOT NULL DEFAULT 'pending',
  error TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_approval_requests (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  proposal_summary JSON,
  requested_by TEXT NOT NULL DEFAULT '',
  requested_at TEXT NOT NULL,
  responded_by TEXT,
  response TEXT,
  response_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_agent_tasks_status ON agent_tasks(status);
CREATE INDEX IF NOT EXISTS idx_agent_tasks_agent_type ON agent_tasks(agent_type);
CREATE INDEX IF NOT EXISTS idx_agent_tasks_next_run ON agent_tasks(next_run_at);
CREATE INDEX IF NOT EXISTS idx_agent_tasks_idempotency ON agent_tasks(idempotency_key);
CREATE INDEX IF NOT EXISTS idx_agent_tasks_target ON agent_tasks(target_type, target_id);
CREATE INDEX IF NOT EXISTS idx_agent_tasks_created ON agent_tasks(created_at);
CREATE INDEX IF NOT EXISTS idx_agent_executions_task ON agent_executions(task_id);
CREATE INDEX IF NOT EXISTS idx_agent_executions_agent ON agent_executions(agent_type);
CREATE INDEX IF NOT EXISTS idx_agent_executions_created ON agent_executions(created_at);
CREATE INDEX IF NOT EXISTS idx_agent_approval_requests_task ON agent_approval_requests(task_id);
CREATE INDEX IF NOT EXISTS idx_agent_approval_requests_created ON agent_approval_requests(created_at);
