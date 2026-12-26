ALTER TABLE purchase_records ADD COLUMN grading_company text;
--> statement-breakpoint
ALTER TABLE purchase_records ADD COLUMN grade real;
--> statement-breakpoint
ALTER TABLE purchase_records ADD COLUMN cert_number text;
--> statement-breakpoint
ALTER TABLE purchase_records ADD COLUMN signed_by text;
--> statement-breakpoint
ALTER TABLE purchase_records ADD COLUMN signature_auth text;
--> statement-breakpoint
ALTER TABLE purchase_records ADD COLUMN condition_grade text;
--> statement-breakpoint
ALTER TABLE purchase_records ADD COLUMN storage_location text;
--> statement-breakpoint
ALTER TABLE purchase_records ADD COLUMN quantity integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE purchase_records ADD COLUMN currency text DEFAULT 'USD' NOT NULL;
