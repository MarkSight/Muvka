ALTER TABLE `video_candidates` ADD `origin` text DEFAULT 'generated' NOT NULL;--> statement-breakpoint
ALTER TABLE `video_candidates` ADD `source_candidate_id` text;--> statement-breakpoint
ALTER TABLE `video_candidates` ADD `source_track_id` text;--> statement-breakpoint
ALTER TABLE `video_track_references` ADD `hold_sec` real;--> statement-breakpoint
ALTER TABLE `video_track_references` ADD `segment_note` text;