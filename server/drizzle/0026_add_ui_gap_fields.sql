ALTER TABLE recommendations ADD COLUMN highlight_tags text NOT NULL DEFAULT '[]';
--> statement-breakpoint
ALTER TABLE releases ADD COLUMN locg_id text;
--> statement-breakpoint
ALTER TABLE releases ADD COLUMN edition text;
--> statement-breakpoint
ALTER TABLE releases ADD COLUMN cover_status text;
--> statement-breakpoint
ALTER TABLE purchase_records ADD COLUMN unpaid_price_cents integer;
--> statement-breakpoint
ALTER TABLE purchase_records ADD COLUMN expected_arrival_date text;
--> statement-breakpoint
ALTER TABLE purchase_records ADD COLUMN sale_status text NOT NULL DEFAULT 'holding';
--> statement-breakpoint
ALTER TABLE purchase_records ADD COLUMN sold_price_cents integer;
--> statement-breakpoint
ALTER TABLE purchase_records ADD COLUMN sold_currency text NOT NULL DEFAULT 'USD';
--> statement-breakpoint
ALTER TABLE purchase_records ADD COLUMN seller text;
