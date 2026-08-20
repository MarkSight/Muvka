CREATE TABLE `agent_context_pins` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`session_id` text NOT NULL,
	`episode_id` text DEFAULT '' NOT NULL,
	`message_id` text NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`ord` integer DEFAULT 0 NOT NULL,
	`snapshot` text NOT NULL,
	`content_hash` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`session_id`) REFERENCES `agent_sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "agent_context_pins_enabled_check" CHECK("agent_context_pins"."enabled" IN (0,1)),
	CONSTRAINT "agent_context_pins_order_check" CHECK("agent_context_pins"."ord" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `agent_context_pins_scope_message_unique` ON `agent_context_pins` (`project_id`,`session_id`,`episode_id`,`message_id`);--> statement-breakpoint
CREATE INDEX `agent_context_pins_recall_idx` ON `agent_context_pins` (`project_id`,`session_id`,`episode_id`,`enabled`,`ord`);--> statement-breakpoint
CREATE TABLE `agent_decision_candidates` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`session_id` text NOT NULL,
	`turn_id` text NOT NULL,
	`fingerprint` text NOT NULL,
	`decision_key` text NOT NULL,
	`title` text DEFAULT '' NOT NULL,
	`content` text NOT NULL,
	`status` text DEFAULT 'provisional' NOT NULL,
	`confirmed_memory_id` text,
	`confirmed_at` integer,
	`confirmed_by` text,
	`rejected_at` integer,
	`rejected_by` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`session_id`) REFERENCES `agent_sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`confirmed_memory_id`) REFERENCES `creative_memory`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "agent_decision_candidates_status_check" CHECK("agent_decision_candidates"."status" IN ('provisional','confirmed','rejected'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `agent_decision_candidate_idempotency_unique` ON `agent_decision_candidates` (`project_id`,`session_id`,`turn_id`,`fingerprint`);--> statement-breakpoint
CREATE INDEX `agent_decision_candidates_project_status_idx` ON `agent_decision_candidates` (`project_id`,`status`,`updated_at`);--> statement-breakpoint
CREATE INDEX `agent_decision_candidates_session_idx` ON `agent_decision_candidates` (`session_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `delivery_gate_results` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`gate_run_id` text NOT NULL,
	`check_source` text NOT NULL,
	`check_id` text NOT NULL,
	`status` text NOT NULL,
	`rule_source` text DEFAULT '' NOT NULL,
	`expected` text,
	`actual` text,
	`detail` text DEFAULT '' NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`gate_run_id`) REFERENCES `delivery_gate_runs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `delivery_gate_results_check_unique` ON `delivery_gate_results` (`gate_run_id`,`check_source`,`check_id`);--> statement-breakpoint
CREATE INDEX `delivery_gate_results_run_idx` ON `delivery_gate_results` (`gate_run_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `delivery_gate_results_project_status_idx` ON `delivery_gate_results` (`project_id`,`status`);--> statement-breakpoint
CREATE TABLE `delivery_gate_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`candidate_kind` text NOT NULL,
	`candidate_id` text NOT NULL,
	`policy_version` text NOT NULL,
	`source_fingerprint` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`manual_decision` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`completed_at` integer,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `delivery_gate_runs_fingerprint_unique` ON `delivery_gate_runs` (`project_id`,`candidate_kind`,`candidate_id`,`policy_version`,`source_fingerprint`);--> statement-breakpoint
CREATE INDEX `delivery_gate_runs_candidate_idx` ON `delivery_gate_runs` (`project_id`,`candidate_kind`,`candidate_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `delivery_gate_runs_status_idx` ON `delivery_gate_runs` (`project_id`,`status`,`updated_at`);--> statement-breakpoint
CREATE TABLE `delivery_timeline_items` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`timeline_id` text NOT NULL,
	`script_episode_id` text NOT NULL,
	`video_track_id` text NOT NULL,
	`selected_composite_id` text NOT NULL,
	`ord` integer NOT NULL,
	`episode_ord` integer NOT NULL,
	`clip_ord` integer NOT NULL,
	`in_ms` integer NOT NULL,
	`out_ms` integer NOT NULL,
	`transition` text DEFAULT '{}' NOT NULL,
	`audio` text DEFAULT '{}' NOT NULL,
	`subtitle` text DEFAULT '{}' NOT NULL,
	`overlay` text DEFAULT '{}' NOT NULL,
	`gate_run_ids` text DEFAULT '[]' NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`timeline_id`) REFERENCES `delivery_timelines`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`script_episode_id`) REFERENCES `script_episodes`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`video_track_id`) REFERENCES `video_tracks`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`selected_composite_id`) REFERENCES `media_candidates`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE UNIQUE INDEX `delivery_timeline_items_order_unique` ON `delivery_timeline_items` (`timeline_id`,`ord`);--> statement-breakpoint
CREATE UNIQUE INDEX `delivery_timeline_items_track_unique` ON `delivery_timeline_items` (`timeline_id`,`video_track_id`);--> statement-breakpoint
CREATE INDEX `delivery_timeline_items_project_idx` ON `delivery_timeline_items` (`project_id`,`timeline_id`);--> statement-breakpoint
CREATE INDEX `delivery_timeline_items_episode_idx` ON `delivery_timeline_items` (`timeline_id`,`episode_ord`,`clip_ord`);--> statement-breakpoint
CREATE TABLE `delivery_timelines` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`timeline_key` text NOT NULL,
	`source_fingerprint` text NOT NULL,
	`aspect_ratio` text NOT NULL,
	`locale` text NOT NULL,
	`status` text DEFAULT 'preview' NOT NULL,
	`task_id` text,
	`output_candidate_id` text,
	`error_code` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`started_at` integer,
	`completed_at` integer,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `delivery_timelines_key_unique` ON `delivery_timelines` (`project_id`,`timeline_key`);--> statement-breakpoint
CREATE INDEX `delivery_timelines_project_status_idx` ON `delivery_timelines` (`project_id`,`status`,`updated_at`);--> statement-breakpoint
CREATE INDEX `delivery_timelines_source_idx` ON `delivery_timelines` (`project_id`,`source_fingerprint`);--> statement-breakpoint
CREATE TABLE `delivery_variant_groups` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`group_key` text NOT NULL,
	`target_kind` text NOT NULL,
	`target_id` text NOT NULL,
	`axis` text NOT NULL,
	`baseline_member_id` text,
	`winner_member_id` text,
	`winner_reviewer` text,
	`winner_reason` text,
	`winner_at` integer,
	`status` text DEFAULT 'active' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `delivery_variant_groups_key_unique` ON `delivery_variant_groups` (`project_id`,`group_key`);--> statement-breakpoint
CREATE INDEX `delivery_variant_groups_target_idx` ON `delivery_variant_groups` (`project_id`,`target_kind`,`target_id`,`updated_at`);--> statement-breakpoint
CREATE TABLE `delivery_variant_members` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`group_id` text NOT NULL,
	`candidate_kind` text NOT NULL,
	`candidate_id` text NOT NULL,
	`axis_value` text NOT NULL,
	`aspect_ratio` text NOT NULL,
	`locale` text NOT NULL,
	`baseline_member_id` text,
	`source_member_id` text,
	`supersedes_member_id` text,
	`batch_id` text,
	`clip_id` text,
	`task_id` text,
	`gate_run_id` text,
	`tags` text DEFAULT '{}' NOT NULL,
	`outcome` text,
	`status` text DEFAULT 'active' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`group_id`) REFERENCES `delivery_variant_groups`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`gate_run_id`) REFERENCES `delivery_gate_runs`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `delivery_variant_members_candidate_unique` ON `delivery_variant_members` (`group_id`,`candidate_kind`,`candidate_id`);--> statement-breakpoint
CREATE INDEX `delivery_variant_members_group_idx` ON `delivery_variant_members` (`group_id`,`status`,`created_at`);--> statement-breakpoint
CREATE INDEX `delivery_variant_members_clip_idx` ON `delivery_variant_members` (`project_id`,`batch_id`,`clip_id`);--> statement-breakpoint
CREATE INDEX `delivery_variant_members_lineage_idx` ON `delivery_variant_members` (`group_id`,`supersedes_member_id`);--> statement-breakpoint
ALTER TABLE `creative_memory` ADD `decision_key` text;--> statement-breakpoint
ALTER TABLE `creative_memory` ADD `source_session_id` text;--> statement-breakpoint
ALTER TABLE `creative_memory` ADD `source_turn_id` text;--> statement-breakpoint
ALTER TABLE `creative_memory` ADD `candidate_fingerprint` text;--> statement-breakpoint
ALTER TABLE `creative_memory` ADD `confirmed_at` integer;--> statement-breakpoint
ALTER TABLE `creative_memory` ADD `confirmed_by` text;--> statement-breakpoint
CREATE INDEX `memory_decision_key_idx` ON `creative_memory` (`project_id`,`kind`,`decision_key`);--> statement-breakpoint
CREATE INDEX `memory_candidate_fingerprint_idx` ON `creative_memory` (`project_id`,`candidate_fingerprint`);