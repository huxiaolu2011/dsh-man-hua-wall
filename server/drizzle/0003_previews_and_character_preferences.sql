ALTER TABLE recommendations ADD COLUMN characters TEXT NOT NULL DEFAULT '[]';
--> statement-breakpoint
ALTER TABLE recommendations ADD COLUMN art_style TEXT;
--> statement-breakpoint
ALTER TABLE recommendations ADD COLUMN preview_items TEXT NOT NULL DEFAULT '[]';
--> statement-breakpoint
CREATE TABLE character_preferences (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  publisher TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX character_preferences_publisher_name_unique
  ON character_preferences (publisher, lower(name));
--> statement-breakpoint
ALTER TABLE recommendations ADD COLUMN artist TEXT;
--> statement-breakpoint
CREATE TABLE artist_preferences (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX artist_preferences_name_unique
  ON artist_preferences (lower(name));
