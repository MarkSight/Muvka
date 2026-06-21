ALTER TABLE `usage_records` ADD `purpose` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `usage_records` ADD `max_output_tokens` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `usage_records` ADD `timeout_ms` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `usage_records` ADD `finish_reason` text;--> statement-breakpoint
ALTER TABLE `usage_records` ADD `error_code` text;