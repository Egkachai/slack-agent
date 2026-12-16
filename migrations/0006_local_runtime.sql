CREATE TABLE IF NOT EXISTS thread_states (
  thread_key TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  alarm_at INTEGER,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS thread_states_alarm ON thread_states (alarm_at);

CREATE TABLE IF NOT EXISTS thread_live_logs (
  thread_key TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS turn_jobs (
  id TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  run_after INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_error TEXT
);

CREATE INDEX IF NOT EXISTS turn_jobs_due ON turn_jobs (status, run_after);

CREATE TABLE IF NOT EXISTS daily_counters (
  day TEXT NOT NULL,
  key TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, key)
);
