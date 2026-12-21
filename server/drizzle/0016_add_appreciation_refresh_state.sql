CREATE TABLE appreciation_refresh_state (
  id INTEGER PRIMARY KEY,
  pending_titles TEXT NOT NULL DEFAULT '[]',
  total INTEGER NOT NULL DEFAULT 0,
  spawned_at INTEGER,
  finished_at INTEGER
);
