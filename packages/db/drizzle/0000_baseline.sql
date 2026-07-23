CREATE TABLE `agent_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`system_prompt` text NOT NULL,
	`messages` text DEFAULT '[]' NOT NULL,
	`transcript` text DEFAULT '{"version":1,"messages":[],"pendingUserQuestion":null,"turn":null,"revision":0}' NOT NULL,
	`chunks` text DEFAULT '[]' NOT NULL,
	`model` text NOT NULL,
	`title` text DEFAULT '' NOT NULL,
	`deleted_at` integer DEFAULT 0 NOT NULL,
	`last_message_at` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `sessions_project_idx` ON `agent_sessions` (`project_id`);--> statement-breakpoint
CREATE TABLE `auth_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`token_hash` text NOT NULL,
	`user_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`revoked_at` integer DEFAULT 0 NOT NULL,
	`last_seen_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `auth_sessions_token_hash_unique` ON `auth_sessions` (`token_hash`);--> statement-breakpoint
CREATE INDEX `auth_sessions_user_idx` ON `auth_sessions` (`user_id`);--> statement-breakpoint
CREATE INDEX `auth_sessions_expiry_idx` ON `auth_sessions` (`expires_at`);--> statement-breakpoint
CREATE TABLE `approval_events` (
	`id` text PRIMARY KEY NOT NULL,
	`request_id` text NOT NULL,
	`project_id` text NOT NULL,
	`session_id` text NOT NULL,
	`turn_id` text NOT NULL,
	`tool_call_id` text NOT NULL,
	`tool_name` text NOT NULL,
	`tool_args_hash` text NOT NULL,
	`status` text NOT NULL,
	`expires_at` integer NOT NULL,
	`policy_version` text NOT NULL,
	`signature` text NOT NULL,
	`actor` text NOT NULL,
	`reason` text,
	`created_at` integer NOT NULL,
	CONSTRAINT "approval_events_status_check" CHECK("approval_events"."status" IN ('requested','approved','denied','expired','invalidated')),
	CONSTRAINT "approval_events_actor_check" CHECK("approval_events"."actor" IN ('system','user','policy'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `approval_events_idempotency_unique` ON `approval_events` (`request_id`,`status`,`signature`);--> statement-breakpoint
CREATE INDEX `approval_events_request_idx` ON `approval_events` (`request_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `approval_events_tool_call_idx` ON `approval_events` (`project_id`,`session_id`,`turn_id`,`tool_call_id`);--> statement-breakpoint
CREATE INDEX `approval_events_status_idx` ON `approval_events` (`status`);--> statement-breakpoint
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
CREATE UNIQUE INDEX `events_chapter_order_unique` ON `chapter_events` (`chapter_id`,`ord`);--> statement-breakpoint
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
	`outline` text DEFAULT '' NOT NULL,
	`summary` text DEFAULT '' NOT NULL,
	`write_state` text DEFAULT 'idle' NOT NULL,
	`write_error` text,
	`event_state` text DEFAULT 'idle' NOT NULL,
	`event_error` text,
	FOREIGN KEY (`novel_id`) REFERENCES `novels`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `chapters_novel_order_unique` ON `chapters` (`novel_id`,`idx`);--> statement-breakpoint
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
CREATE TABLE `comfy_api_files` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`kind` text NOT NULL,
	`json` text NOT NULL,
	`status` text DEFAULT 'ready' NOT NULL,
	`error_reason` text,
	`meta` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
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
	`quality` text DEFAULT '720p' NOT NULL,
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
CREATE TABLE `media_candidates` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`target_kind` text NOT NULL,
	`target_id` text NOT NULL,
	`media_kind` text NOT NULL,
	`file_path` text,
	`state` text DEFAULT 'idle' NOT NULL,
	`error_reason` text,
	`selected` integer DEFAULT false NOT NULL,
	`prompt` text,
	`model` text,
	`created_at` integer NOT NULL,
	`selected_at` integer
);
--> statement-breakpoint
CREATE INDEX `media_candidates_target_idx` ON `media_candidates` (`project_id`,`target_kind`,`target_id`,`media_kind`);--> statement-breakpoint
CREATE INDEX `media_candidates_selected_idx` ON `media_candidates` (`project_id`,`selected`);--> statement-breakpoint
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
CREATE TABLE `novels` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`title` text NOT NULL,
	`author` text DEFAULT '' NOT NULL,
	`source_path` text,
	`mode` text DEFAULT 'import' NOT NULL,
	`idea` text DEFAULT '' NOT NULL,
	`style_id` text DEFAULT '' NOT NULL,
	`setup` text DEFAULT '{}' NOT NULL,
	`status` text DEFAULT 'draft' NOT NULL,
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
	`image_quality` text DEFAULT '720p' NOT NULL,
	`deleted_at` integer DEFAULT 0 NOT NULL,
	`purge_media_kinds` text DEFAULT '[]' NOT NULL,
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
	`concurrency` integer,
	`rate_limit_per_min` integer,
	`last_test_at` integer,
	`last_test_ok` integer
);
--> statement-breakpoint
CREATE TABLE `provider_file_references` (
	`id` text PRIMARY KEY NOT NULL,
	`local_ref` text NOT NULL,
	`sha256` text NOT NULL,
	`byte_length` integer NOT NULL,
	`media_type` text NOT NULL,
	`filename` text,
	`provider_id` text NOT NULL,
	`model_name` text NOT NULL,
	`purpose` text DEFAULT 'inference' NOT NULL,
	`source_kind` text DEFAULT 'unknown' NOT NULL,
	`source_id` text DEFAULT '' NOT NULL,
	`provider_reference` text,
	`state` text DEFAULT 'uploading' NOT NULL,
	`error_code` text,
	`error_reason` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`last_verified_at` integer,
	`expires_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `provider_file_refs_key_unique` ON `provider_file_references` (`sha256`,`byte_length`,`media_type`,`provider_id`,`model_name`,`purpose`,`source_kind`,`source_id`);--> statement-breakpoint
CREATE INDEX `provider_file_refs_state_idx` ON `provider_file_references` (`state`);--> statement-breakpoint
CREATE INDEX `provider_file_refs_local_idx` ON `provider_file_references` (`local_ref`);--> statement-breakpoint
CREATE TABLE `provider_skill_references` (
	`id` text PRIMARY KEY NOT NULL,
	`skill_name` text NOT NULL,
	`skill_md5` text NOT NULL,
	`provider_id` text NOT NULL,
	`model_name` text NOT NULL,
	`provider_reference` text,
	`state` text DEFAULT 'uploading' NOT NULL,
	`error_code` text,
	`error_reason` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`last_verified_at` integer,
	`expires_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `provider_skill_refs_key_unique` ON `provider_skill_references` (`skill_name`,`skill_md5`,`provider_id`,`model_name`);--> statement-breakpoint
CREATE INDEX `provider_skill_refs_state_idx` ON `provider_skill_references` (`state`);--> statement-breakpoint
CREATE INDEX `provider_skill_refs_skill_idx` ON `provider_skill_references` (`skill_name`);--> statement-breakpoint
CREATE TABLE `scenario_configs` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`icon` text DEFAULT 'boxes' NOT NULL,
	`published` integer DEFAULT false NOT NULL,
	`entry_stage_id` text,
	`stages` text NOT NULL,
	`skills` text NOT NULL,
	`role_prompt` text,
	`object_graph` text DEFAULT '{"objects":[],"relations":[]}' NOT NULL,
	`stage_graph` text DEFAULT '{"nodes":[],"edges":[]}' NOT NULL,
	`capability_bindings` text DEFAULT '[]' NOT NULL,
	`review_gates` text DEFAULT '[]' NOT NULL,
	`custom_objects` text DEFAULT '[]' NOT NULL,
	`extends` text,
	`parameters` text DEFAULT '[]' NOT NULL,
	`required_providers` text DEFAULT '[]' NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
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
CREATE TABLE `skill_routes` (
	`id` text PRIMARY KEY NOT NULL,
	`slot` text NOT NULL,
	`project_type` text,
	`target_kind` text,
	`art_style` text,
	`genre` text,
	`model_ref` text,
	`skill_name` text NOT NULL,
	`section_key` text,
	`priority` integer DEFAULT 0 NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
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
CREATE TABLE `storyboards` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`script_episode_id` text,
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
	`audio_path` text,
	`audio_state` text DEFAULT 'idle' NOT NULL,
	`audio_error` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `storyboards_project_idx` ON `storyboards` (`project_id`);--> statement-breakpoint
CREATE INDEX `storyboards_episode_idx` ON `storyboards` (`project_id`,`episode`);--> statement-breakpoint
CREATE INDEX `storyboards_script_ep_idx` ON `storyboards` (`script_episode_id`);--> statement-breakpoint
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
CREATE TABLE `usage_records` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text,
	`source` text DEFAULT '' NOT NULL,
	`service_kind` text DEFAULT 'text' NOT NULL,
	`provider_id` text DEFAULT '' NOT NULL,
	`model` text DEFAULT '' NOT NULL,
	`purpose` text DEFAULT '' NOT NULL,
	`max_output_tokens` integer DEFAULT 0 NOT NULL,
	`timeout_ms` integer DEFAULT 0 NOT NULL,
	`finish_reason` text,
	`error_code` text,
	`prompt_tokens` integer DEFAULT 0 NOT NULL,
	`completion_tokens` integer DEFAULT 0 NOT NULL,
	`cache_read_tokens` integer DEFAULT 0 NOT NULL,
	`cache_write_tokens` integer DEFAULT 0 NOT NULL,
	`cache_hit` integer DEFAULT false NOT NULL,
	`units` real DEFAULT 0 NOT NULL,
	`cost_usd` real DEFAULT 0 NOT NULL,
	`cost_source` text DEFAULT 'unknown' NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `usage_project_idx` ON `usage_records` (`project_id`);--> statement-breakpoint
CREATE INDEX `usage_created_idx` ON `usage_records` (`created_at`);--> statement-breakpoint
CREATE INDEX `usage_kind_idx` ON `usage_records` (`service_kind`);--> statement-breakpoint
CREATE TABLE `users` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`password_hash` text NOT NULL,
	`role` text DEFAULT 'user' NOT NULL,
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
	`task_id` text,
	`remote_provider_id` text,
	`remote_model` text,
	`remote_job_id` text,
	`remote_state` text,
	`recovery_state` text DEFAULT 'none' NOT NULL,
	`remote_submitted_at` integer,
	`last_polled_at` integer,
	`recover_after` integer,
	`input_fingerprint` text,
	`state` text DEFAULT 'idle' NOT NULL,
	`error_reason` text,
	`duration_sec` real DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`track_id`) REFERENCES `video_tracks`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `candidates_track_idx` ON `video_candidates` (`track_id`);--> statement-breakpoint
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
CREATE TABLE `video_tracks` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`script_episode_id` text,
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
CREATE INDEX `tracks_script_ep_idx` ON `video_tracks` (`script_episode_id`);--> statement-breakpoint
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
