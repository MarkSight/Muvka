CREATE TABLE `novel_memory` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`novel_id` text NOT NULL,
	`rolling_synopsis` text DEFAULT '' NOT NULL,
	`key_facts` text DEFAULT '{}' NOT NULL,
	`last_chapter_index` integer DEFAULT -1 NOT NULL,
	`tail` text DEFAULT '' NOT NULL,
	`version` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`novel_id`) REFERENCES `novels`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `novel_memory_novel_unique` ON `novel_memory` (`novel_id`);--> statement-breakpoint
CREATE TABLE `story_bible` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`novel_id` text NOT NULL,
	`structured` text DEFAULT '{}' NOT NULL,
	`content` text DEFAULT '' NOT NULL,
	`state` text DEFAULT 'idle' NOT NULL,
	`error_reason` text,
	`version` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`novel_id`) REFERENCES `novels`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `story_bible_project_unique` ON `story_bible` (`project_id`);--> statement-breakpoint
ALTER TABLE `chapters` ADD `outline` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `chapters` ADD `summary` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `chapters` ADD `write_state` text DEFAULT 'idle' NOT NULL;--> statement-breakpoint
ALTER TABLE `chapters` ADD `write_error` text;--> statement-breakpoint
ALTER TABLE `novels` ADD `mode` text DEFAULT 'import' NOT NULL;--> statement-breakpoint
ALTER TABLE `novels` ADD `idea` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `novels` ADD `style_id` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `novels` ADD `setup` text DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE `novels` ADD `status` text DEFAULT 'draft' NOT NULL;