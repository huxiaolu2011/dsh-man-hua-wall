CREATE TABLE releases (
  id integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  title text NOT NULL,
  publisher text NOT NULL,
  publisher_label text NOT NULL,
  character text NOT NULL,
  release_date text NOT NULL,
  kind text NOT NULL DEFAULT '单刊',
  price_cents integer,
  creators text,
  note text,
  variants text NOT NULL DEFAULT '[]',
  source_name text NOT NULL,
  source_url text NOT NULL,
  created_at integer NOT NULL,
  updated_at integer NOT NULL
);
