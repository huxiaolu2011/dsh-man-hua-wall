CREATE TABLE `preference_checks` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`group_key` text NOT NULL,
	`name` text NOT NULL,
	`checked_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `preference_checks_group_name_unique` ON `preference_checks` (`group_key`,`name`);
