CREATE TABLE `project_sound_choices` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`target_kind` text NOT NULL,
	`target_key` text NOT NULL,
	`category` text DEFAULT '' NOT NULL,
	`entry_id` text,
	`disabled` integer DEFAULT false NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`entry_id`) REFERENCES `sound_library_entries`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "project_sound_choices_kind_check" CHECK("project_sound_choices"."target_kind" IN ('scene_bed','episode_music')),
	CONSTRAINT "project_sound_choices_choice_check" CHECK(("project_sound_choices"."entry_id" IS NULL AND "project_sound_choices"."disabled" = 1) OR ("project_sound_choices"."entry_id" IS NOT NULL AND "project_sound_choices"."disabled" = 0))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `project_sound_choices_target_unique` ON `project_sound_choices` (`project_id`,`target_kind`,`target_key`,`category`);--> statement-breakpoint
CREATE TABLE `sound_library_entries` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`media_version_id` text NOT NULL,
	`layer` text NOT NULL,
	`category` text NOT NULL,
	`tags` text DEFAULT '[]' NOT NULL,
	`title` text DEFAULT '' NOT NULL,
	`title_key` text,
	`duration_ms` integer,
	`loopable` integer DEFAULT false NOT NULL,
	`loop_start_ms` integer,
	`loop_end_ms` integer,
	`integrated_lufs` real,
	`true_peak_db` real,
	`sample_rate_hz` integer,
	`channels` integer,
	`source` text NOT NULL,
	`recipe_id` text,
	`recipe_version` integer,
	`model_info` text,
	`license` text NOT NULL,
	`qa_state` text DEFAULT 'passed' NOT NULL,
	`qa_report` text,
	`listening_review` text DEFAULT 'unreviewed' NOT NULL,
	`state` text DEFAULT 'active' NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`media_version_id`) REFERENCES `media_asset_versions`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "sound_library_entries_layer_check" CHECK("sound_library_entries"."layer" IN ('ambient','sfx','music')),
	CONSTRAINT "sound_library_entries_source_check" CHECK("sound_library_entries"."source" IN ('procedural','user_recorded','licensed_upload','local_model')),
	CONSTRAINT "sound_library_entries_qa_check" CHECK("sound_library_entries"."qa_state" IN ('passed','failed')),
	CONSTRAINT "sound_library_entries_review_check" CHECK("sound_library_entries"."listening_review" IN ('unreviewed','approved','rejected')),
	CONSTRAINT "sound_library_entries_state_check" CHECK("sound_library_entries"."state" IN ('active','retired')),
	CONSTRAINT "sound_library_entries_license_check" CHECK(json_extract("sound_library_entries"."license", '$.kind') IN ('own','cc0','cc_by','commercial_license') AND (json_extract("sound_library_entries"."license", '$.kind') <> 'cc_by' OR coalesce(json_extract("sound_library_entries"."license", '$.attribution'), '') <> ''))
);
--> statement-breakpoint
CREATE INDEX `sound_library_entries_pick_idx` ON `sound_library_entries` (`project_id`,`layer`,`category`,`state`);--> statement-breakpoint
CREATE UNIQUE INDEX `sound_library_entries_recipe_unique` ON `sound_library_entries` (`project_id`,`recipe_id`,`recipe_version`) WHERE "sound_library_entries"."recipe_id" IS NOT NULL;--> statement-breakpoint
CREATE TABLE `voice_profiles` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`name` text NOT NULL,
	`source_kind` text NOT NULL,
	`state` text DEFAULT 'draft' NOT NULL,
	`anchor_media_version_id` text,
	`anchor_transcript` text DEFAULT '' NOT NULL,
	`language` text DEFAULT '' NOT NULL,
	`gender` text DEFAULT '' NOT NULL,
	`age_hint` text DEFAULT '' NOT NULL,
	`style_hint` text DEFAULT '' NOT NULL,
	`design_instructions` text,
	`source_tts_model` text,
	`source_voice_id` text,
	`consent` text NOT NULL,
	`qa` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`anchor_media_version_id`) REFERENCES `media_asset_versions`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "voice_profiles_source_kind_check" CHECK("voice_profiles"."source_kind" IN ('preset','designed','uploaded')),
	CONSTRAINT "voice_profiles_state_check" CHECK("voice_profiles"."state" IN ('draft','ready','retired')),
	CONSTRAINT "voice_profiles_ready_anchor_check" CHECK("voice_profiles"."state" <> 'ready' OR "voice_profiles"."anchor_media_version_id" IS NOT NULL),
	CONSTRAINT "voice_profiles_consent_check" CHECK(("voice_profiles"."source_kind" = 'uploaded' AND json_extract("voice_profiles"."consent", '$.kind') IN ('own_voice','authorized_speaker')) OR ("voice_profiles"."source_kind" <> 'uploaded' AND json_extract("voice_profiles"."consent", '$.kind') = 'synthetic')),
	CONSTRAINT "voice_profiles_designed_check" CHECK("voice_profiles"."source_kind" <> 'designed' OR coalesce("voice_profiles"."design_instructions", '') <> ''),
	CONSTRAINT "voice_profiles_preset_check" CHECK("voice_profiles"."source_kind" <> 'preset' OR coalesce("voice_profiles"."source_voice_id", '') <> '')
);
--> statement-breakpoint
CREATE INDEX `voice_profiles_project_state_idx` ON `voice_profiles` (`project_id`,`state`);--> statement-breakpoint
CREATE UNIQUE INDEX `voice_profiles_project_preset_unique` ON `voice_profiles` (`project_id`,`source_voice_id`) WHERE "voice_profiles"."source_kind" = 'preset';