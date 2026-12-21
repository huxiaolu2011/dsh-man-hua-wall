CREATE TABLE midtown_deals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  publisher TEXT NOT NULL,
  publisher_label TEXT NOT NULL,
  cover_blob_key TEXT,
  cover_asset TEXT,
  original_price_cents INTEGER NOT NULL,
  sale_price_cents INTEGER NOT NULL,
  discount_percent INTEGER NOT NULL,
  product_url TEXT NOT NULL,
  found_date TEXT NOT NULL,
  expires_at INTEGER,
  characters TEXT NOT NULL DEFAULT '[]',
  artist TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE midtown_promos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  subtitle TEXT,
  discount_percent INTEGER,
  url TEXT NOT NULL,
  found_date TEXT NOT NULL,
  expires_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
