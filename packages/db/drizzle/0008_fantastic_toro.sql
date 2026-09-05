ALTER TABLE `assets` ADD `prompt_status` text DEFAULT 'unauthored' NOT NULL;--> statement-breakpoint
ALTER TABLE `derived_assets` ADD `prompt_status` text DEFAULT 'unauthored' NOT NULL;--> statement-breakpoint
ALTER TABLE `storyboards` ADD `prompt_status` text DEFAULT 'unauthored' NOT NULL;