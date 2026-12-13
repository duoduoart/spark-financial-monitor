CREATE TABLE IF NOT EXISTS monitor_updates (
  id TEXT PRIMARY KEY,
  observed_at TEXT NOT NULL,
  payload TEXT NOT NULL
);
