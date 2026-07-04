ALTER TABLE `projects` ADD `deleted_at` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `projects` ADD `purge_media_kinds` text DEFAULT '[]' NOT NULL;
