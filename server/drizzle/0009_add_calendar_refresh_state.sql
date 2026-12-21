CREATE TABLE calendar_refresh_state (
  id integer PRIMARY KEY,
  last_checked_at integer,
  last_spawned_at integer,
  pending_characters text NOT NULL DEFAULT '[]'
);
