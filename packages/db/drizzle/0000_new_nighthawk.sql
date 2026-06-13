CREATE TABLE `agent_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`system_prompt` text NOT NULL,
	`messages` text DEFAULT '[]' NOT NULL,
	`chunks` text DEFAULT '[]' NOT NULL,
	`model` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `sessions_project_idx` ON `agent_sessions` (`project_id`);--> statement-breakpoint
CREATE TABLE `assets` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`type` text NOT NULL,
	`name` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`prompt` text DEFAULT '' NOT NULL,
	`reference_image_path` text,
	`generated_image_path` text,
	`generation_state` text DEFAULT 'idle' NOT NULL,
	`error_reason` text,
	`related_script_ids` text DEFAULT '[]' NOT NULL,
	`related_storyboard_ids` text DEFAULT '[]' NOT NULL,
	`voice_id` text,
	`voice_bind_state` text DEFAULT 'idle' NOT NULL,
	`file_path` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `assets_project_idx` ON `assets` (`project_id`);--> statement-breakpoint
CREATE INDEX `assets_type_idx` ON `assets` (`type`);--> statement-breakpoint
CREATE TABLE `audio_bindings` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`character_asset_id` text NOT NULL,
	`audio_asset_id` text,
	`tts_model` text,
	`voice_id` text,
	`matched_on` text DEFAULT '{}' NOT NULL,
	`state` text DEFAULT 'idle' NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `audio_bind_project_idx` ON `audio_bindings` (`project_id`);--> statement-breakpoint
CREATE TABLE `chapter_events` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`chapter_id` text NOT NULL,
	`ord` integer NOT NULL,
	`chapter_title` text NOT NULL,
	`characters` text DEFAULT '[]' NOT NULL,
	`core_event` text NOT NULL,
	`main_plot_relevance` real DEFAULT 0 NOT NULL,
	`information_density` real DEFAULT 0 NOT NULL,
	`estimated_duration_sec` integer DEFAULT 0 NOT NULL,
	`emotional_intensity` real DEFAULT 0 NOT NULL,
	`adaptation_value` real DEFAULT 0 NOT NULL,
	`notes` text DEFAULT '' NOT NULL,
	FOREIGN KEY (`chapter_id`) REFERENCES `chapters`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `events_project_idx` ON `chapter_events` (`project_id`);--> statement-breakpoint
CREATE INDEX `events_chapter_idx` ON `chapter_events` (`chapter_id`);--> statement-breakpoint
CREATE TABLE `chapters` (
	`id` text PRIMARY KEY NOT NULL,
	`novel_id` text NOT NULL,
	`project_id` text NOT NULL,
	`idx` integer NOT NULL,
	`title` text NOT NULL,
	`content` text NOT NULL,
	`word_count` integer DEFAULT 0 NOT NULL,
	`event_state` text DEFAULT 'idle' NOT NULL,
	`event_error` text,
	FOREIGN KEY (`novel_id`) REFERENCES `novels`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `chapters_novel_idx` ON `chapters` (`novel_id`);--> statement-breakpoint
CREATE INDEX `chapters_project_idx` ON `chapters` (`project_id`);--> statement-breakpoint
CREATE TABLE `character_bios` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`name` text NOT NULL,
	`gender` text DEFAULT '' NOT NULL,
	`age` text DEFAULT '' NOT NULL,
	`identity` text DEFAULT '' NOT NULL,
	`personality` text DEFAULT '' NOT NULL,
	`appearance` text DEFAULT '' NOT NULL,
	`arc` text DEFAULT '' NOT NULL,
	`speech_style` text DEFAULT '' NOT NULL,
	`bio` text DEFAULT '' NOT NULL
);
--> statement-breakpoint
CREATE INDEX `bios_project_idx` ON `character_bios` (`project_id`);--> statement-breakpoint
CREATE TABLE `creative_memory` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`kind` text NOT NULL,
	`title` text NOT NULL,
	`content` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `memory_project_idx` ON `creative_memory` (`project_id`);--> statement-breakpoint
CREATE TABLE `derived_assets` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`base_asset_id` text NOT NULL,
	`kind` text NOT NULL,
	`name` text NOT NULL,
	`prompt` text DEFAULT '' NOT NULL,
	`reference_image_path` text,
	`generated_image_path` text,
	`generation_state` text DEFAULT 'idle' NOT NULL,
	`error_reason` text,
	`usage_scenario` text DEFAULT '' NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`base_asset_id`) REFERENCES `assets`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `derived_project_idx` ON `derived_assets` (`project_id`);--> statement-breakpoint
CREATE INDEX `derived_base_idx` ON `derived_assets` (`base_asset_id`);--> statement-breakpoint
CREATE TABLE `director_styles` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`project_id` text,
	`art_style` text DEFAULT '' NOT NULL,
	`camera_language` text DEFAULT '' NOT NULL,
	`color_rules` text DEFAULT '' NOT NULL,
	`line_art` text DEFAULT '' NOT NULL,
	`storyboard_density` text DEFAULT '' NOT NULL,
	`lighting` text DEFAULT '' NOT NULL,
	`pacing` text DEFAULT '' NOT NULL,
	`performance_rules` text DEFAULT '' NOT NULL,
	`prompt_fragment` text DEFAULT '' NOT NULL
);
--> statement-breakpoint
CREATE TABLE `episode_outlines` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`episode` integer NOT NULL,
	`title` text DEFAULT '' NOT NULL,
	`summary` text DEFAULT '' NOT NULL,
	`hook` text DEFAULT '' NOT NULL,
	`paywall_point` integer DEFAULT false NOT NULL,
	`covered_event_ids` text DEFAULT '[]' NOT NULL,
	`duration_sec` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE INDEX `outlines_project_idx` ON `episode_outlines` (`project_id`);--> statement-breakpoint
CREATE TABLE `genre_strategies` (
	`id` text PRIMARY KEY NOT NULL,
	`genre` text NOT NULL,
	`display_name` text NOT NULL,
	`adaptation_strategy` text DEFAULT '' NOT NULL,
	`narrative_pacing` text DEFAULT '' NOT NULL,
	`hook_patterns` text DEFAULT '' NOT NULL,
	`audience_notes` text DEFAULT '' NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `genre_strategies_genre_unique` ON `genre_strategies` (`genre`);--> statement-breakpoint
CREATE TABLE `image_flows` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`name` text DEFAULT '' NOT NULL,
	`reference_image_paths` text DEFAULT '[]' NOT NULL,
	`prompt` text NOT NULL,
	`model` text NOT NULL,
	`aspect_ratio` text DEFAULT '9:16' NOT NULL,
	`quality` text DEFAULT 'standard' NOT NULL,
	`style_note` text DEFAULT '' NOT NULL,
	`result_image_path` text,
	`state` text DEFAULT 'idle' NOT NULL,
	`error_reason` text,
	`target_kind` text,
	`target_id` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `flows_project_idx` ON `image_flows` (`project_id`);--> statement-breakpoint
CREATE TABLE `model_bindings` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text,
	`kind` text NOT NULL,
	`slot` text NOT NULL,
	`provider_id` text NOT NULL,
	`model_name` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `bindings_unique` ON `model_bindings` (`project_id`,`kind`,`slot`);--> statement-breakpoint
CREATE TABLE `novels` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`title` text NOT NULL,
	`author` text DEFAULT '' NOT NULL,
	`source_path` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `novels_project_idx` ON `novels` (`project_id`);--> statement-breakpoint
CREATE TABLE `production_workspaces` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`kind` text NOT NULL,
	`content` text DEFAULT '' NOT NULL,
	`structured` text DEFAULT '{}' NOT NULL,
	`version` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `prod_ws_unique` ON `production_workspaces` (`project_id`,`kind`);--> statement-breakpoint
CREATE TABLE `projects` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`name` text NOT NULL,
	`intro` text DEFAULT '' NOT NULL,
	`project_type` text DEFAULT 'comic_drama' NOT NULL,
	`art_style` text DEFAULT '' NOT NULL,
	`director_style_id` text,
	`genre` text DEFAULT '' NOT NULL,
	`episode_count` integer DEFAULT 60 NOT NULL,
	`episode_duration_sec` integer DEFAULT 90 NOT NULL,
	`video_ratio` text DEFAULT '9:16' NOT NULL,
	`image_quality` text DEFAULT 'standard' NOT NULL,
	`default_text_model` text,
	`default_image_model` text,
	`default_video_model` text,
	`default_tts_model` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `projects_user_idx` ON `projects` (`user_id`);--> statement-breakpoint
CREATE TABLE `provider_configs` (
	`id` text PRIMARY KEY NOT NULL,
	`provider_id` text NOT NULL,
	`enabled` integer DEFAULT false NOT NULL,
	`input_values` text DEFAULT '{}' NOT NULL,
	`enabled_models` text DEFAULT '[]' NOT NULL,
	`last_test_at` integer,
	`last_test_ok` integer
);
--> statement-breakpoint
CREATE TABLE `script_workspaces` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`kind` text NOT NULL,
	`content` text DEFAULT '' NOT NULL,
	`structured` text DEFAULT '{}' NOT NULL,
	`version` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `script_ws_unique` ON `script_workspaces` (`project_id`,`kind`);--> statement-breakpoint
CREATE TABLE `settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `skill_registry` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`path` text NOT NULL,
	`md5` text DEFAULT '' NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `skill_registry_name_unique` ON `skill_registry` (`name`);--> statement-breakpoint
CREATE TABLE `storyboards` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`episode` integer DEFAULT 1 NOT NULL,
	`scene_no` integer DEFAULT 0 NOT NULL,
	`ord` integer NOT NULL,
	`duration_sec` real DEFAULT 3 NOT NULL,
	`track_id` text,
	`visual_prompt` text DEFAULT '' NOT NULL,
	`video_desc` text DEFAULT '{}' NOT NULL,
	`related_asset_ids` text DEFAULT '[]' NOT NULL,
	`image_path` text,
	`needs_image_generation` integer DEFAULT true NOT NULL,
	`generation_state` text DEFAULT 'idle' NOT NULL,
	`failure_reason` text,
	`retries` text DEFAULT '[]' NOT NULL,
	`subtitle` text DEFAULT '' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `storyboards_project_idx` ON `storyboards` (`project_id`);--> statement-breakpoint
CREATE INDEX `storyboards_episode_idx` ON `storyboards` (`project_id`,`episode`);--> statement-breakpoint
CREATE TABLE `tasks` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`type` text NOT NULL,
	`related_object` text,
	`model` text,
	`description` text DEFAULT '' NOT NULL,
	`state` text DEFAULT 'pending' NOT NULL,
	`start_time` integer,
	`end_time` integer,
	`failure_reason` text,
	`retry_count` integer DEFAULT 0 NOT NULL,
	`max_retries` integer DEFAULT 2 NOT NULL,
	`payload` text DEFAULT '{}' NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `tasks_project_idx` ON `tasks` (`project_id`);--> statement-breakpoint
CREATE INDEX `tasks_state_idx` ON `tasks` (`state`);--> statement-breakpoint
CREATE TABLE `users` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`password_hash` text NOT NULL,
	`locale` text DEFAULT 'en' NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `users_name_unique` ON `users` (`name`);--> statement-breakpoint
CREATE TABLE `version_snapshots` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`object_kind` text NOT NULL,
	`object_id` text NOT NULL,
	`version` integer NOT NULL,
	`snapshot` text NOT NULL,
	`note` text DEFAULT '' NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `versions_object_idx` ON `version_snapshots` (`project_id`,`object_kind`,`object_id`);--> statement-breakpoint
CREATE TABLE `video_candidates` (
	`id` text PRIMARY KEY NOT NULL,
	`track_id` text NOT NULL,
	`project_id` text NOT NULL,
	`file_path` text,
	`remote_job_id` text,
	`state` text DEFAULT 'idle' NOT NULL,
	`error_reason` text,
	`duration_sec` real DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`track_id`) REFERENCES `video_tracks`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `candidates_track_idx` ON `video_candidates` (`track_id`);--> statement-breakpoint
CREATE TABLE `video_tracks` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`ord` integer NOT NULL,
	`storyboard_id` text,
	`prompt` text DEFAULT '' NOT NULL,
	`reference_asset_ids` text DEFAULT '[]' NOT NULL,
	`storyboard_image_path` text,
	`last_frame_image_path` text,
	`duration_sec` real DEFAULT 5 NOT NULL,
	`model` text,
	`selected_candidate_id` text,
	`state` text DEFAULT 'idle' NOT NULL,
	`failure_reason` text,
	`audio_asset_ids` text DEFAULT '[]' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `tracks_project_idx` ON `video_tracks` (`project_id`);--> statement-breakpoint
CREATE TABLE `worldbuilding` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`title` text NOT NULL,
	`category` text DEFAULT 'general' NOT NULL,
	`content` text NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `world_project_idx` ON `worldbuilding` (`project_id`);