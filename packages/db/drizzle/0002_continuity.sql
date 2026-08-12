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
ALTER TABLE `script_episodes` ADD `continuity_policy` text DEFAULT 'manual' NOT NULL;--> statement-breakpoint
ALTER TABLE `script_episodes` ADD `continuity_enforcement` text DEFAULT 'off' NOT NULL;
