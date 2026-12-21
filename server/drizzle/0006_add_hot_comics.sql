CREATE TABLE hot_comics (
  id integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  title text NOT NULL,
  publisher text NOT NULL,
  publisher_label text NOT NULL,
  reason text NOT NULL,
  price_evidence text NOT NULL,
  source_name text NOT NULL,
  source_date text,
  source_url text NOT NULL,
  checked_at text NOT NULL,
  created_at integer NOT NULL,
  updated_at integer NOT NULL
);
