CREATE TABLE IF NOT EXISTS `personal_provider_definitions` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`definition` text DEFAULT '{}' NOT NULL,
	`capabilities` text DEFAULT '[]' NOT NULL,
	`revision` integer DEFAULT 1 NOT NULL,
	`request_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `personal_provider_defs_request_unique` ON `personal_provider_definitions` (`user_id`,`request_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `personal_provider_defs_user_idx` ON `personal_provider_definitions` (`user_id`,`created_at`);
--> statement-breakpoint
ALTER TABLE `media_candidates` ADD `generation_snapshot_ref` text;
--> statement-breakpoint
ALTER TABLE `media_candidates` ADD `input_fingerprint` text;
