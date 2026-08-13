CREATE TABLE `episode_character_bindings` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`script_episode_id` text NOT NULL,
	`character_asset_id` text NOT NULL,
	`bound_asset_kind` text DEFAULT 'asset' NOT NULL,
	`bound_asset_id` text NOT NULL,
	FOREIGN KEY (`script_episode_id`) REFERENCES `script_episodes`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`character_asset_id`) REFERENCES `assets`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "ecb_bound_asset_kind_check" CHECK("episode_character_bindings"."bound_asset_kind" IN ('asset','derived_asset'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `ecb_episode_character_unique` ON `episode_character_bindings` (`script_episode_id`,`character_asset_id`);--> statement-breakpoint
CREATE INDEX `ecb_project_idx` ON `episode_character_bindings` (`project_id`);--> statement-breakpoint
CREATE INDEX `ecb_character_idx` ON `episode_character_bindings` (`character_asset_id`);--> statement-breakpoint
CREATE INDEX `ecb_bound_target_idx` ON `episode_character_bindings` (`bound_asset_kind`,`bound_asset_id`);--> statement-breakpoint
CREATE TABLE `episode_revision_heads` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`episode_id` text NOT NULL,
	`version` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`episode_id`) REFERENCES `script_episodes`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `episode_revision_heads_episode_unique` ON `episode_revision_heads` (`project_id`,`episode_id`);--> statement-breakpoint
CREATE INDEX `episode_revision_heads_project_idx` ON `episode_revision_heads` (`project_id`);--> statement-breakpoint
CREATE TABLE `review_annotations` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`target_kind` text NOT NULL,
	`target_id` text NOT NULL,
	`body` text NOT NULL,
	`status` text DEFAULT 'open' NOT NULL,
	`actor` text NOT NULL,
	`source` text NOT NULL,
	`snapshot_version` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `review_annotations_project_status_idx` ON `review_annotations` (`project_id`,`status`,`updated_at`);--> statement-breakpoint
CREATE INDEX `review_annotations_target_idx` ON `review_annotations` (`project_id`,`target_kind`,`target_id`);--> statement-breakpoint
ALTER TABLE `chapter_events` ADD `source_start` integer;--> statement-breakpoint
ALTER TABLE `chapter_events` ADD `source_end` integer;--> statement-breakpoint
ALTER TABLE `chapter_events` ADD `source_quote` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `chapter_events` ADD `confirm_state` text DEFAULT 'pending' NOT NULL;--> statement-breakpoint
ALTER TABLE `chapter_events` ADD `confirmed_at` integer;--> statement-breakpoint
ALTER TABLE `script_episodes` ADD `continuity_policy` text DEFAULT 'manual' NOT NULL;--> statement-breakpoint
ALTER TABLE `script_episodes` ADD `continuity_enforcement` text DEFAULT 'off' NOT NULL;