CREATE TABLE series_preferences (
  id integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  name text NOT NULL,
  created_at integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE releases ADD COLUMN series_preference text;
--> statement-breakpoint
ALTER TABLE calendar_refresh_state ADD COLUMN pending_series text NOT NULL DEFAULT '[]';
--> statement-breakpoint
ALTER TABLE calendar_refresh_state ADD COLUMN series_price_spawned_at integer;
--> statement-breakpoint
CREATE TABLE series_key_issues (
  id integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  series_name text NOT NULL,
  series_key text NOT NULL,
  title text NOT NULL,
  title_key text NOT NULL,
  kind text NOT NULL,
  note text,
  cover_blob_key text,
  cover_asset text,
  price_cents integer,
  fmv_cents integer,
  condition text,
  trend_percent real,
  trend_basis text,
  source_name text NOT NULL,
  source_date text,
  source_url text NOT NULL,
  checked_at text NOT NULL,
  created_at integer NOT NULL,
  updated_at integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX series_key_issues_series_title_unique ON series_key_issues (series_key, title_key);
