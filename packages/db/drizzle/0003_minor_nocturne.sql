ALTER TABLE `assets` ADD `tags` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `assets` ADD `project_default_visible` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `derived_assets` ADD `tags` text DEFAULT '[]' NOT NULL;
