CREATE TABLE `operation_command_receipts` (
	`project_id` text NOT NULL,
	`request_id` text NOT NULL,
	`command` text NOT NULL,
	`request_hash` text NOT NULL,
	`result` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `operation_command_receipts_request_unique` ON `operation_command_receipts` (`project_id`,`request_id`);--> statement-breakpoint
CREATE TABLE `operation_edges` (
	`id` text PRIMARY KEY NOT NULL,
	`workflow_id` text NOT NULL,
	`project_id` text NOT NULL,
	`type` text NOT NULL,
	`source_node_id` text NOT NULL,
	`source_port_id` text,
	`target_node_id` text NOT NULL,
	`target_port_id` text,
	`condition` text DEFAULT 'null',
	`label` text DEFAULT '' NOT NULL,
	`ordinal` integer DEFAULT 0 NOT NULL,
	`revision` integer DEFAULT 1 NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`workflow_id`) REFERENCES `workflow_definitions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `operation_edges_project_idx` ON `operation_edges` (`project_id`);--> statement-breakpoint
CREATE INDEX `operation_edges_source_idx` ON `operation_edges` (`source_node_id`);--> statement-breakpoint
CREATE INDEX `operation_edges_target_idx` ON `operation_edges` (`target_node_id`);--> statement-breakpoint
CREATE TABLE `operation_node_revisions` (
	`id` text PRIMARY KEY NOT NULL,
	`operation_id` text NOT NULL,
	`workflow_id` text NOT NULL,
	`project_id` text NOT NULL,
	`revision` integer NOT NULL,
	`category` text NOT NULL,
	`kind` text,
	`label` text DEFAULT '' NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`ports` text DEFAULT '[]' NOT NULL,
	`max_attempts` integer DEFAULT 3 NOT NULL,
	`legacy_only` integer DEFAULT false NOT NULL,
	`when_condition` text DEFAULT 'null',
	`state` text DEFAULT 'draft' NOT NULL,
	`binding_snapshot` text DEFAULT 'null',
	`prompt_revision_id` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`workflow_id`) REFERENCES `workflow_definitions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `op_node_revisions_workflow_op_rev_unique` ON `operation_node_revisions` (`workflow_id`,`operation_id`,`revision`);--> statement-breakpoint
CREATE INDEX `op_node_revisions_project_idx` ON `operation_node_revisions` (`project_id`);--> statement-breakpoint
CREATE INDEX `op_node_revisions_workflow_idx` ON `operation_node_revisions` (`workflow_id`);--> statement-breakpoint
CREATE TABLE `production_budget_events` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`run_id` text NOT NULL,
	`operation_key` text,
	`attempt` integer,
	`type` text NOT NULL,
	`currency` text NOT NULL,
	`amount_minor` integer,
	`amount_unknown` integer DEFAULT false NOT NULL,
	`quote_version` text,
	`source_id` text,
	`event_key` text NOT NULL,
	`reversal_of` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `production_runs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `production_budget_events_event_key_unique` ON `production_budget_events` (`event_key`);--> statement-breakpoint
CREATE INDEX `production_budget_events_run_idx` ON `production_budget_events` (`run_id`);--> statement-breakpoint
CREATE TABLE `production_events` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`run_id` text NOT NULL,
	`seq` integer NOT NULL,
	`type` text NOT NULL,
	`operation_id` text,
	`payload_schema_version` integer DEFAULT 1 NOT NULL,
	`payload` text DEFAULT '{}' NOT NULL,
	`actor` text,
	`request_id` text,
	`request_hash` text,
	`dispatched_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `production_runs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `production_events_seq_unique` ON `production_events` (`run_id`,`seq`);--> statement-breakpoint
CREATE UNIQUE INDEX `production_events_request_unique` ON `production_events` (`run_id`,`request_id`,`request_hash`);--> statement-breakpoint
CREATE INDEX `production_events_outbox_idx` ON `production_events` (`dispatched_at`,`run_id`);--> statement-breakpoint
CREATE TABLE `production_operations` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`run_id` text NOT NULL,
	`operation_key` text NOT NULL,
	`attempt` integer DEFAULT 1 NOT NULL,
	`input_hash` text NOT NULL,
	`state` text DEFAULT 'registered' NOT NULL,
	`snapshot_ref` text,
	`task_id` text,
	`remote_handle` text,
	`output_refs` text DEFAULT '[]' NOT NULL,
	`native_output_kind` text,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `production_runs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `production_operations_attempt_unique` ON `production_operations` (`run_id`,`operation_key`,`attempt`);--> statement-breakpoint
CREATE INDEX `production_operations_project_idx` ON `production_operations` (`project_id`);--> statement-breakpoint
CREATE INDEX `production_operations_state_idx` ON `production_operations` (`run_id`,`state`);--> statement-breakpoint
CREATE INDEX `production_operations_native_idx` ON `production_operations` (`run_id`,`native_output_kind`);--> statement-breakpoint
CREATE TABLE `production_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`scenario` text NOT NULL,
	`plan_id` text NOT NULL,
	`plan_revision` integer NOT NULL,
	`schema_version` integer DEFAULT 1 NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`status` text DEFAULT 'planning' NOT NULL,
	`execution_mode` text DEFAULT 'auto' NOT NULL,
	`expected_deliverables` text DEFAULT '[]' NOT NULL,
	`control_intent` text,
	`blocked_reason` text,
	`request_id` text NOT NULL,
	`request_hash` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `production_runs_request_unique` ON `production_runs` (`project_id`,`request_id`,`request_hash`);--> statement-breakpoint
CREATE INDEX `production_runs_project_idx` ON `production_runs` (`project_id`);--> statement-breakpoint
CREATE INDEX `production_runs_status_idx` ON `production_runs` (`status`,`updated_at`);--> statement-breakpoint
CREATE TABLE `workflow_definitions` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`label` text DEFAULT '' NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`state` text DEFAULT 'draft' NOT NULL,
	`default_binding` text DEFAULT 'null',
	`budget` text DEFAULT '{}',
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `workflow_definitions_project_idx` ON `workflow_definitions` (`project_id`);--> statement-breakpoint
ALTER TABLE `media_candidates` ADD `has_native_audio` integer DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX `media_candidates_native_audio_idx` ON `media_candidates` (`project_id`,`has_native_audio`);--> statement-breakpoint
ALTER TABLE `video_candidates` ADD `generation_snapshot_ref` text;--> statement-breakpoint
ALTER TABLE `video_candidates` ADD `billing_reference` text;--> statement-breakpoint
ALTER TABLE `video_tracks` ADD `remote_job_id` text;--> statement-breakpoint
ALTER TABLE `video_tracks` ADD `generation_snapshot_ref` text;