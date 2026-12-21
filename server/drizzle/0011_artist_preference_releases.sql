CREATE TABLE releases_new (
  id integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  title text NOT NULL,
  publisher text NOT NULL,
  publisher_label text NOT NULL,
  character text,
  artist_preference text,
  release_date text NOT NULL,
  kind text NOT NULL DEFAULT '单刊',
  price_cents integer,
  creators text,
  note text,
  variants text NOT NULL DEFAULT '[]',
  source_name text NOT NULL,
  source_url text NOT NULL,
  created_at integer NOT NULL,
  updated_at integer NOT NULL,
  foc_date text,
  buzz_score integer,
  buzz_basis text,
  buzz_checked_at text
);
--> statement-breakpoint
INSERT INTO releases_new (id, title, publisher, publisher_label, character, artist_preference, release_date, kind, price_cents, creators, note, variants, source_name, source_url, created_at, updated_at, foc_date, buzz_score, buzz_basis, buzz_checked_at)
SELECT id, title, publisher, publisher_label, character, NULL, release_date, kind, price_cents, creators, note, variants, source_name, source_url, created_at, updated_at, foc_date, buzz_score, buzz_basis, buzz_checked_at FROM releases;
--> statement-breakpoint
DROP TABLE releases;
--> statement-breakpoint
ALTER TABLE releases_new RENAME TO releases;
--> statement-breakpoint
ALTER TABLE calendar_refresh_state ADD COLUMN pending_artists text NOT NULL DEFAULT '[]';
