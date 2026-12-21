CREATE TABLE variant_purchase_marks (
  id integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  title_key text NOT NULL,
  title text NOT NULL,
  release_date text NOT NULL,
  variant_key text NOT NULL,
  variant_name text NOT NULL,
  created_at integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX variant_purchase_marks_book_variant_unique ON variant_purchase_marks (title_key, variant_key);
