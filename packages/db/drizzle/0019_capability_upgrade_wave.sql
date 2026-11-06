CREATE TABLE `agent_queued_inputs` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`session_id` text NOT NULL,
	`seq` integer NOT NULL,
	`text` text NOT NULL,
	`steer` integer DEFAULT 0 NOT NULL,
	`actor_id` text NOT NULL,
	`model` text,
	`effort` text,
	`context` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`session_id`) REFERENCES `agent_sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "agent_queued_inputs_steer_check" CHECK("agent_queued_inputs"."steer" IN (0,1))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `agent_queued_inputs_session_seq_unique` ON `agent_queued_inputs` (`session_id`,`seq`);--> statement-breakpoint
CREATE TABLE `media_candidate_sources` (
	`candidate_id` text NOT NULL,
	`ordinal` integer NOT NULL,
	`project_id` text NOT NULL,
	`role` text NOT NULL,
	`source_candidate_id` text,
	`source_ref` text NOT NULL,
	`source_sha256` text,
	PRIMARY KEY(`candidate_id`, `ordinal`),
	FOREIGN KEY (`candidate_id`) REFERENCES `media_candidates`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `media_candidate_sources_parent_idx` ON `media_candidate_sources` (`project_id`,`source_candidate_id`);--> statement-breakpoint
CREATE TABLE `provider_trials` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`provider_config_id` text NOT NULL,
	`provider_id` text NOT NULL,
	`model_name` text NOT NULL,
	`kind` text NOT NULL,
	`state` text NOT NULL,
	`task_id` text,
	`credential_fingerprint` text NOT NULL,
	`request_params` text NOT NULL,
	`exchanges` text DEFAULT '[]' NOT NULL,
	`omitted_exchanges` integer DEFAULT 0 NOT NULL,
	`result_ref` text,
	`result_media_type` text,
	`error_code` text,
	`error_detail` text,
	`created_at` integer NOT NULL,
	`started_at` integer,
	`finished_at` integer
);
--> statement-breakpoint
CREATE INDEX `provider_trials_owner_idx` ON `provider_trials` (`user_id`,`provider_config_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `reference_breakdown_shots` (
	`id` text PRIMARY KEY NOT NULL,
	`breakdown_id` text NOT NULL,
	`project_id` text NOT NULL,
	`ord` integer NOT NULL,
	`start_ms` integer NOT NULL,
	`end_ms` integer NOT NULL,
	`cut_score` real,
	`keyframe_ref` text,
	`vision_state` text DEFAULT 'pending' NOT NULL,
	`vision` text,
	`dialogue_lines` text DEFAULT '[]' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`breakdown_id`) REFERENCES `reference_breakdowns`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `reference_breakdown_shots_ord_unique` ON `reference_breakdown_shots` (`breakdown_id`,`ord`);--> statement-breakpoint
CREATE INDEX `reference_breakdown_shots_project_idx` ON `reference_breakdown_shots` (`project_id`);--> statement-breakpoint
CREATE TABLE `reference_breakdowns` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`source_media_version_id` text NOT NULL,
	`title` text DEFAULT '' NOT NULL,
	`params` text NOT NULL,
	`source_facts` text,
	`state` text DEFAULT 'queued' NOT NULL,
	`phase` text DEFAULT 'probe' NOT NULL,
	`progress` text DEFAULT '{}' NOT NULL,
	`scan_checkpoint` text,
	`rhythm` text,
	`vision_state` text DEFAULT 'not_requested' NOT NULL,
	`vision_model_ref` text,
	`dialogue` text DEFAULT '{"state":"unrecognized","reason":"not_started"}' NOT NULL,
	`task_id` text,
	`failure_code` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`source_media_version_id`) REFERENCES `media_asset_versions`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE INDEX `reference_breakdowns_project_idx` ON `reference_breakdowns` (`project_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `reference_breakdowns_source_idx` ON `reference_breakdowns` (`source_media_version_id`);--> statement-breakpoint
CREATE TABLE `storyboard_reference_suggestions` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`storyboard_id` text NOT NULL,
	`breakdown_id` text NOT NULL,
	`shot_id` text NOT NULL,
	`suggested` text NOT NULL,
	`baseline` text NOT NULL,
	`field_states` text NOT NULL,
	`adopted_previous` text DEFAULT '{}' NOT NULL,
	`state` text DEFAULT 'pending' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`storyboard_id`) REFERENCES `storyboards`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`breakdown_id`) REFERENCES `reference_breakdowns`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`shot_id`) REFERENCES `reference_breakdown_shots`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `storyboard_reference_suggestions_pending_unique` ON `storyboard_reference_suggestions` (`storyboard_id`) WHERE "storyboard_reference_suggestions"."state" = 'pending';--> statement-breakpoint
CREATE INDEX `storyboard_reference_suggestions_breakdown_idx` ON `storyboard_reference_suggestions` (`project_id`,`breakdown_id`);--> statement-breakpoint
ALTER TABLE `assets` ADD `lighting_baseline` text;--> statement-breakpoint
ALTER TABLE `derived_assets` ADD `view_spec` text;--> statement-breakpoint
ALTER TABLE `media_candidates` ADD `derivation_kind` text;--> statement-breakpoint
ALTER TABLE `media_candidates` ADD `derivation_params` text;--> statement-breakpoint
ALTER TABLE `media_candidates` ADD `derivation_key` text;--> statement-breakpoint
CREATE UNIQUE INDEX `media_candidates_derivation_key_idx` ON `media_candidates` (`project_id`,`derivation_key`);--> statement-breakpoint
ALTER TABLE `projects` ADD `import_state` text DEFAULT 'ready' NOT NULL;--> statement-breakpoint
ALTER TABLE `video_candidates` ADD `recovery_failing_since` integer;--> statement-breakpoint
ALTER TABLE `video_candidates` ADD `link_refresh_count` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
UPDATE `video_candidates` SET `recovery_state` = 'ignored' WHERE `state` IN ('failed','expired') AND `recovery_state` = 'recovered';