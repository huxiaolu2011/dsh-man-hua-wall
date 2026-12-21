DROP TABLE entry_details;
--> statement-breakpoint
DROP TABLE entries;
--> statement-breakpoint
CREATE TABLE recommendations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date TEXT NOT NULL,
  publisher TEXT NOT NULL,
  title_zh TEXT NOT NULL,
  title_en TEXT NOT NULL,
  creators TEXT NOT NULL,
  start_from TEXT NOT NULL,
  synopsis TEXT NOT NULL,
  reason TEXT NOT NULL,
  cover_blob_key TEXT,
  cover_asset TEXT,
  status TEXT NOT NULL DEFAULT 'none',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX recommendations_date_title_en_unique
  ON recommendations (date, lower(title_en));
