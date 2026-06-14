ALTER TABLE `comfy_api_files` ADD `status` text DEFAULT 'ready' NOT NULL;--> statement-breakpoint
ALTER TABLE `comfy_api_files` ADD `error_reason` text;--> statement-breakpoint
ALTER TABLE `comfy_api_files` ADD `meta` text;