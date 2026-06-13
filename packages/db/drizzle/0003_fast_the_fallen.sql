CREATE TABLE `episode_production_workspaces` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`script_episode_id` text NOT NULL,
	`kind` text NOT NULL,
	`content` text DEFAULT '' NOT NULL,
	`structured` text DEFAULT '{}' NOT NULL,
	`version` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`script_episode_id`) REFERENCES `script_episodes`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `ep_prod_ws_unique` ON `episode_production_workspaces` (`project_id`,`script_episode_id`,`kind`);--> statement-breakpoint
CREATE INDEX `ep_prod_ws_project_idx` ON `episode_production_workspaces` (`project_id`);--> statement-breakpoint
CREATE TABLE `script_episode_assets` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`script_episode_id` text NOT NULL,
	`asset_id` text NOT NULL,
	`asset_kind` text DEFAULT 'asset' NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`script_episode_id`) REFERENCES `script_episodes`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sea_unique` ON `script_episode_assets` (`script_episode_id`,`asset_id`,`asset_kind`);--> statement-breakpoint
CREATE INDEX `sea_project_idx` ON `script_episode_assets` (`project_id`);--> statement-breakpoint
CREATE INDEX `sea_asset_idx` ON `script_episode_assets` (`asset_id`);--> statement-breakpoint
CREATE TABLE `script_episodes` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`episode` integer DEFAULT 1 NOT NULL,
	`name` text DEFAULT '' NOT NULL,
	`content` text DEFAULT '' NOT NULL,
	`structured` text DEFAULT '{}' NOT NULL,
	`extract_state` text DEFAULT 'idle' NOT NULL,
	`error_reason` text,
	`version` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `script_episodes_project_idx` ON `script_episodes` (`project_id`);--> statement-breakpoint
CREATE INDEX `script_episodes_ep_idx` ON `script_episodes` (`project_id`,`episode`);--> statement-breakpoint
CREATE TABLE `storyboard_assets` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`storyboard_id` text NOT NULL,
	`asset_id` text NOT NULL,
	`asset_kind` text DEFAULT 'asset' NOT NULL,
	`ord` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`storyboard_id`) REFERENCES `storyboards`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sba_unique` ON `storyboard_assets` (`storyboard_id`,`asset_id`,`asset_kind`);--> statement-breakpoint
CREATE INDEX `sba_project_idx` ON `storyboard_assets` (`project_id`);--> statement-breakpoint
CREATE TABLE `video_track_references` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`video_track_id` text NOT NULL,
	`source_kind` text NOT NULL,
	`source_id` text NOT NULL,
	`role` text DEFAULT 'reference_image' NOT NULL,
	`ord` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`video_track_id`) REFERENCES `video_tracks`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `vtr_unique` ON `video_track_references` (`video_track_id`,`source_kind`,`source_id`,`role`);--> statement-breakpoint
CREATE INDEX `vtr_project_idx` ON `video_track_references` (`project_id`);--> statement-breakpoint
CREATE TABLE `video_track_storyboards` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`video_track_id` text NOT NULL,
	`storyboard_id` text NOT NULL,
	`ord` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`video_track_id`) REFERENCES `video_tracks`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`storyboard_id`) REFERENCES `storyboards`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `vts_unique` ON `video_track_storyboards` (`video_track_id`,`storyboard_id`);--> statement-breakpoint
CREATE INDEX `vts_project_idx` ON `video_track_storyboards` (`project_id`);--> statement-breakpoint
CREATE INDEX `vts_storyboard_idx` ON `video_track_storyboards` (`storyboard_id`);--> statement-breakpoint
ALTER TABLE `storyboards` ADD `script_episode_id` text;--> statement-breakpoint
CREATE INDEX `storyboards_script_ep_idx` ON `storyboards` (`script_episode_id`);--> statement-breakpoint
ALTER TABLE `video_tracks` ADD `script_episode_id` text;--> statement-breakpoint
CREATE INDEX `tracks_script_ep_idx` ON `video_tracks` (`script_episode_id`);