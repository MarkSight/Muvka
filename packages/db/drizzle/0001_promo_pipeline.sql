CREATE TABLE `promo_batch_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`name` text DEFAULT '' NOT NULL,
	`params` text DEFAULT '{}' NOT NULL,
	`state` text DEFAULT 'pending' NOT NULL,
	`stop_requested` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `promo_batch_runs_project_idx` ON `promo_batch_runs` (`project_id`);--> statement-breakpoint
ALTER TABLE `projects` ADD `promo_purpose` text DEFAULT 'ua_creative' NOT NULL;--> statement-breakpoint
ALTER TABLE `assets` ADD `sheet_kind` text;--> statement-breakpoint
ALTER TABLE `assets` ADD `structured` text DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE `video_tracks` ADD `aspect_ratio` text;--> statement-breakpoint
ALTER TABLE `video_tracks` ADD `resolution` text;
