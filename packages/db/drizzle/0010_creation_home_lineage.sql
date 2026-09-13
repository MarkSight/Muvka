CREATE TABLE `creation_scopes` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`owner_user_id` text NOT NULL,
	`project_id` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`owner_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "creation_scopes_kind_check" CHECK("creation_scopes"."kind" IN ('private','project')),
	CONSTRAINT "creation_scopes_owner_check" CHECK(("creation_scopes"."kind" = 'private' AND "creation_scopes"."project_id" IS NULL) OR ("creation_scopes"."kind" = 'project' AND "creation_scopes"."project_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `creation_scopes_private_user_unique` ON `creation_scopes` (`owner_user_id`) WHERE "creation_scopes"."kind" = 'private';--> statement-breakpoint
CREATE UNIQUE INDEX `creation_scopes_project_unique` ON `creation_scopes` (`project_id`) WHERE "creation_scopes"."kind" = 'project';--> statement-breakpoint
CREATE INDEX `creation_scopes_owner_idx` ON `creation_scopes` (`owner_user_id`,`kind`);--> statement-breakpoint
CREATE TABLE `creation_threads` (
	`id` text PRIMARY KEY NOT NULL,
	`scope_id` text NOT NULL,
	`title` text DEFAULT '' NOT NULL,
	`title_source` text DEFAULT 'auto' NOT NULL,
	`forked_from_thread_id` text,
	`favorite` integer DEFAULT false NOT NULL,
	`deleted_at` integer DEFAULT 0 NOT NULL,
	`last_submitted_at` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`scope_id`) REFERENCES `creation_scopes`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`forked_from_thread_id`) REFERENCES `creation_threads`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "creation_threads_title_source_check" CHECK("creation_threads"."title_source" IN ('auto','user'))
);
--> statement-breakpoint
CREATE INDEX `creation_threads_scope_activity_idx` ON `creation_threads` (`scope_id`,`last_submitted_at`,`id`);--> statement-breakpoint
CREATE INDEX `creation_threads_scope_deleted_idx` ON `creation_threads` (`scope_id`,`deleted_at`);--> statement-breakpoint
CREATE TABLE `generation_attempts` (
	`id` text PRIMARY KEY NOT NULL,
	`request_id` text NOT NULL,
	`ordinal` integer NOT NULL,
	`state` text DEFAULT 'created' NOT NULL,
	`provider_id` text NOT NULL,
	`profile_id` text NOT NULL,
	`profile_version` integer NOT NULL,
	`wire_summary` text NOT NULL,
	`remote_job_id` text,
	`billing_reference` text,
	`error_code` text,
	`error_message` text,
	`created_at` integer NOT NULL,
	`submitted_at` integer,
	`completed_at` integer,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`request_id`) REFERENCES `generation_requests`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "generation_attempts_state_check" CHECK("generation_attempts"."state" IN ('created','dispatching','accepted','acceptance_unknown','polling','succeeded','failed','cancelled')),
	CONSTRAINT "generation_attempts_terminal_check" CHECK(("generation_attempts"."state" NOT IN ('succeeded','failed','cancelled') OR "generation_attempts"."completed_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `generation_attempts_request_ordinal_unique` ON `generation_attempts` (`request_id`,`ordinal`);--> statement-breakpoint
CREATE UNIQUE INDEX `generation_attempts_id_request_unique` ON `generation_attempts` (`id`,`request_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `generation_attempts_remote_job_unique` ON `generation_attempts` (`provider_id`,`remote_job_id`) WHERE "generation_attempts"."remote_job_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `generation_attempts_billing_unique` ON `generation_attempts` (`billing_reference`) WHERE "generation_attempts"."billing_reference" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `generation_attempts_request_state_idx` ON `generation_attempts` (`request_id`,`state`);--> statement-breakpoint
CREATE TABLE `generation_events` (
	`id` text PRIMARY KEY NOT NULL,
	`request_id` text NOT NULL,
	`seq` integer NOT NULL,
	`type` text NOT NULL,
	`payload` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`request_id`) REFERENCES `generation_requests`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `generation_events_request_seq_unique` ON `generation_events` (`request_id`,`seq`);--> statement-breakpoint
CREATE INDEX `generation_events_request_created_idx` ON `generation_events` (`request_id`,`created_at`,`seq`);--> statement-breakpoint
CREATE TABLE `generation_request_inputs` (
	`id` text PRIMARY KEY NOT NULL,
	`request_id` text NOT NULL,
	`media_version_id` text NOT NULL,
	`role` text NOT NULL,
	`ordinal` integer NOT NULL,
	`label` text,
	`frozen_hash` text NOT NULL,
	`source_scope_id` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`request_id`) REFERENCES `generation_requests`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`media_version_id`) REFERENCES `media_asset_versions`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`source_scope_id`) REFERENCES `creation_scopes`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "generation_request_inputs_ordinal_check" CHECK("generation_request_inputs"."ordinal" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `generation_request_inputs_role_ordinal_unique` ON `generation_request_inputs` (`request_id`,`role`,`ordinal`);--> statement-breakpoint
CREATE UNIQUE INDEX `generation_request_inputs_version_role_unique` ON `generation_request_inputs` (`request_id`,`media_version_id`,`role`);--> statement-breakpoint
CREATE INDEX `generation_request_inputs_version_idx` ON `generation_request_inputs` (`media_version_id`);--> statement-breakpoint
CREATE TABLE `generation_request_outputs` (
	`id` text PRIMARY KEY NOT NULL,
	`request_id` text NOT NULL,
	`attempt_id` text NOT NULL,
	`ordinal` integer NOT NULL,
	`state` text DEFAULT 'placeholder' NOT NULL,
	`media_version_id` text,
	`media_kind` text NOT NULL,
	`has_native_audio` integer DEFAULT false NOT NULL,
	`late_result` integer DEFAULT false NOT NULL,
	`selected` integer DEFAULT false NOT NULL,
	`error_reason` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`ready_at` integer,
	FOREIGN KEY (`media_version_id`) REFERENCES `media_asset_versions`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`attempt_id`,`request_id`) REFERENCES `generation_attempts`(`id`,`request_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "generation_request_outputs_state_check" CHECK("generation_request_outputs"."state" IN ('placeholder','materializing','ready','failed','quarantined','deleted')),
	CONSTRAINT "generation_request_outputs_ready_check" CHECK(("generation_request_outputs"."state" NOT IN ('ready') OR "generation_request_outputs"."media_version_id" IS NOT NULL)),
	CONSTRAINT "generation_request_outputs_failure_check" CHECK(("generation_request_outputs"."state" NOT IN ('failed','quarantined') OR "generation_request_outputs"."error_reason" IS NOT NULL)),
	CONSTRAINT "generation_request_outputs_kind_check" CHECK("generation_request_outputs"."media_kind" IN ('image','video','audio'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `generation_request_outputs_attempt_ordinal_unique` ON `generation_request_outputs` (`attempt_id`,`ordinal`);--> statement-breakpoint
CREATE INDEX `generation_request_outputs_request_idx` ON `generation_request_outputs` (`request_id`,`state`);--> statement-breakpoint
CREATE INDEX `generation_request_outputs_version_idx` ON `generation_request_outputs` (`media_version_id`);--> statement-breakpoint
CREATE TABLE `generation_requests` (
	`id` text PRIMARY KEY NOT NULL,
	`scope_id` text NOT NULL,
	`thread_id` text NOT NULL,
	`client_request_id` text NOT NULL,
	`modality` text NOT NULL,
	`operation` text DEFAULT 'generate' NOT NULL,
	`state` text DEFAULT 'accepted' NOT NULL,
	`prompt_text` text DEFAULT '' NOT NULL,
	`prompt_negative` text,
	`recipe` text NOT NULL,
	`recipe_hash` text NOT NULL,
	`capability_snapshot` text NOT NULL,
	`resolver_trace` text NOT NULL,
	`parent_request_id` text,
	`source_candidate_id` text,
	`task_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`scope_id`) REFERENCES `creation_scopes`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`thread_id`) REFERENCES `creation_threads`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`parent_request_id`) REFERENCES `generation_requests`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "generation_requests_modality_check" CHECK("generation_requests"."modality" IN ('image','video')),
	CONSTRAINT "generation_requests_operation_check" CHECK("generation_requests"."operation" IN ('generate','variant','edit','extend','regenerate','remaster_2k','first_last_convert')),
	CONSTRAINT "generation_requests_state_check" CHECK("generation_requests"."state" IN ('accepted','queued','running','partially_succeeded','succeeded','failed','cancelled'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `generation_requests_thread_client_unique` ON `generation_requests` (`thread_id`,`client_request_id`);--> statement-breakpoint
CREATE INDEX `generation_requests_scope_created_idx` ON `generation_requests` (`scope_id`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `generation_requests_thread_created_idx` ON `generation_requests` (`thread_id`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `generation_requests_parent_idx` ON `generation_requests` (`parent_request_id`);--> statement-breakpoint
CREATE TABLE `media_asset_memberships` (
	`id` text PRIMARY KEY NOT NULL,
	`scope_id` text NOT NULL,
	`media_version_id` text NOT NULL,
	`source_kind` text NOT NULL,
	`source_id` text NOT NULL,
	`state` text DEFAULT 'active' NOT NULL,
	`created_at` integer NOT NULL,
	`removed_at` integer,
	FOREIGN KEY (`scope_id`) REFERENCES `creation_scopes`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`media_version_id`) REFERENCES `media_asset_versions`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "media_asset_memberships_state_check" CHECK("media_asset_memberships"."state" IN ('active','removed')),
	CONSTRAINT "media_asset_memberships_removed_check" CHECK(("media_asset_memberships"."state" = 'active' AND "media_asset_memberships"."removed_at" IS NULL) OR ("media_asset_memberships"."state" = 'removed' AND "media_asset_memberships"."removed_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `media_asset_memberships_scope_version_unique` ON `media_asset_memberships` (`scope_id`,`media_version_id`);--> statement-breakpoint
CREATE INDEX `media_asset_memberships_scope_state_idx` ON `media_asset_memberships` (`scope_id`,`state`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `media_asset_memberships_version_idx` ON `media_asset_memberships` (`media_version_id`,`state`);--> statement-breakpoint
CREATE TABLE `media_asset_versions` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_user_id` text NOT NULL,
	`data_ref` text NOT NULL,
	`sha256` text NOT NULL,
	`byte_length` integer NOT NULL,
	`media_kind` text NOT NULL,
	`media_type` text NOT NULL,
	`width` integer,
	`height` integer,
	`duration_ms` integer,
	`fps` real,
	`audio_codec` text,
	`audio_sample_rate_hz` integer,
	`audio_channels` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`owner_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "media_asset_versions_kind_check" CHECK("media_asset_versions"."media_kind" IN ('image','video','audio')),
	CONSTRAINT "media_asset_versions_byte_length_check" CHECK("media_asset_versions"."byte_length" >= 0),
	CONSTRAINT "media_asset_versions_dimensions_check" CHECK(("media_asset_versions"."width" IS NULL OR "media_asset_versions"."width" > 0) AND ("media_asset_versions"."height" IS NULL OR "media_asset_versions"."height" > 0)),
	CONSTRAINT "media_asset_versions_time_check" CHECK(("media_asset_versions"."duration_ms" IS NULL OR "media_asset_versions"."duration_ms" >= 0) AND ("media_asset_versions"."fps" IS NULL OR "media_asset_versions"."fps" > 0)),
	CONSTRAINT "media_asset_versions_audio_check" CHECK(("media_asset_versions"."audio_sample_rate_hz" IS NULL OR "media_asset_versions"."audio_sample_rate_hz" > 0) AND ("media_asset_versions"."audio_channels" IS NULL OR "media_asset_versions"."audio_channels" > 0))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `media_asset_versions_owner_hash_unique` ON `media_asset_versions` (`owner_user_id`,`sha256`,`byte_length`,`media_type`);--> statement-breakpoint
CREATE INDEX `media_asset_versions_owner_created_idx` ON `media_asset_versions` (`owner_user_id`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `media_asset_versions_data_ref_idx` ON `media_asset_versions` (`data_ref`);--> statement-breakpoint
ALTER TABLE `media_candidates` ADD `scope_id` text;--> statement-breakpoint
CREATE INDEX `media_candidates_scope_idx` ON `media_candidates` (`scope_id`,`created_at`);--> statement-breakpoint
ALTER TABLE `tasks` ADD `scope_id` text;--> statement-breakpoint
CREATE INDEX `tasks_scope_idx` ON `tasks` (`scope_id`,`state`,`created_at`);
