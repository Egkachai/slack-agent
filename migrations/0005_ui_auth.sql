-- One-time links and revocable browser sessions for the Tailscale web UI auth mode.
CREATE TABLE IF NOT EXISTS ui_login_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);

CREATE INDEX IF NOT EXISTS ui_login_tokens_expiry ON ui_login_tokens (expires_at);

CREATE TABLE IF NOT EXISTS ui_sessions (
  jti TEXT PRIMARY KEY,
  sub TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);

CREATE INDEX IF NOT EXISTS ui_sessions_by_user ON ui_sessions (sub, revoked_at, expires_at);
