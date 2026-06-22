ALTER TABLE `video_candidates` ADD `task_id` text;--> statement-breakpoint
ALTER TABLE `video_candidates` ADD `remote_provider_id` text;--> statement-breakpoint
ALTER TABLE `video_candidates` ADD `remote_model` text;--> statement-breakpoint
ALTER TABLE `video_candidates` ADD `remote_state` text;--> statement-breakpoint
ALTER TABLE `video_candidates` ADD `recovery_state` text DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE `video_candidates` ADD `remote_submitted_at` integer;--> statement-breakpoint
ALTER TABLE `video_candidates` ADD `last_polled_at` integer;--> statement-breakpoint
ALTER TABLE `video_candidates` ADD `recover_after` integer;--> statement-breakpoint
ALTER TABLE `video_candidates` ADD `input_fingerprint` text;
