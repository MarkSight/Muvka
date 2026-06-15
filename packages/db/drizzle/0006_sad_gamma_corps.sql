ALTER TABLE `storyboards` ADD `audio_path` text;--> statement-breakpoint
ALTER TABLE `storyboards` ADD `audio_state` text DEFAULT 'idle' NOT NULL;--> statement-breakpoint
ALTER TABLE `storyboards` ADD `audio_error` text;