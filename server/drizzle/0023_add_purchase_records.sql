CREATE TABLE purchase_records (
  title_key text PRIMARY KEY NOT NULL,
  title text NOT NULL,
  release_date text NOT NULL,
  purchased_at text,
  price_cents integer,
  channel text,
  stage text DEFAULT 'ordered' NOT NULL,
  rating integer,
  note text,
  updated_at integer NOT NULL
);
--> statement-breakpoint
INSERT OR IGNORE INTO purchase_records (title_key, title, release_date, stage, updated_at)
SELECT title_key, MIN(title), MIN(release_date), 'ordered', CAST(strftime('%s', 'now') AS INTEGER) * 1000
FROM variant_purchase_marks
GROUP BY title_key;
