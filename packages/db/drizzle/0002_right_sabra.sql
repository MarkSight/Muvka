CREATE TABLE `usage_records` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text,
	`source` text DEFAULT '' NOT NULL,
	`service_kind` text DEFAULT 'text' NOT NULL,
	`provider_id` text DEFAULT '' NOT NULL,
	`model` text DEFAULT '' NOT NULL,
	`prompt_tokens` integer DEFAULT 0 NOT NULL,
	`completion_tokens` integer DEFAULT 0 NOT NULL,
	`cache_read_tokens` integer DEFAULT 0 NOT NULL,
	`cache_write_tokens` integer DEFAULT 0 NOT NULL,
	`cache_hit` integer DEFAULT false NOT NULL,
	`units` real DEFAULT 0 NOT NULL,
	`cost_usd` real DEFAULT 0 NOT NULL,
	`cost_source` text DEFAULT 'unknown' NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `usage_project_idx` ON `usage_records` (`project_id`);--> statement-breakpoint
CREATE INDEX `usage_created_idx` ON `usage_records` (`created_at`);--> statement-breakpoint
CREATE INDEX `usage_kind_idx` ON `usage_records` (`service_kind`);