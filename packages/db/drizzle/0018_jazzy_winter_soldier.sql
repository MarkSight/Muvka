CREATE TABLE `delivery_compilation_members` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`compilation_id` text NOT NULL,
	`ord` integer NOT NULL,
	`script_episode_id` text NOT NULL,
	`timeline_id` text NOT NULL,
	`output_candidate_id` text NOT NULL,
	`output_gate_run_id` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`compilation_id`) REFERENCES `delivery_compilations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`script_episode_id`) REFERENCES `script_episodes`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`timeline_id`) REFERENCES `delivery_timelines`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`output_candidate_id`) REFERENCES `media_candidates`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`output_gate_run_id`) REFERENCES `delivery_gate_runs`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE UNIQUE INDEX `delivery_compilation_members_order_unique` ON `delivery_compilation_members` (`compilation_id`,`ord`);--> statement-breakpoint
CREATE UNIQUE INDEX `delivery_compilation_members_episode_unique` ON `delivery_compilation_members` (`compilation_id`,`script_episode_id`);--> statement-breakpoint
CREATE INDEX `delivery_compilation_members_project_idx` ON `delivery_compilation_members` (`project_id`,`compilation_id`);--> statement-breakpoint
CREATE TABLE `delivery_compilations` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`compilation_key` text NOT NULL,
	`source_fingerprint` text NOT NULL,
	`aspect_ratio` text NOT NULL,
	`locale` text NOT NULL,
	`status` text DEFAULT 'preview' NOT NULL,
	`task_id` text,
	`output_candidate_id` text,
	`error_code` text,
	`transition` text DEFAULT '{}' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`started_at` integer,
	`completed_at` integer,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "delivery_compilations_status_check" CHECK("delivery_compilations"."status" IN ('preview','queued','running','succeeded','failed','cancelled','stale'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `delivery_compilations_key_unique` ON `delivery_compilations` (`project_id`,`compilation_key`);--> statement-breakpoint
CREATE INDEX `delivery_compilations_project_status_idx` ON `delivery_compilations` (`project_id`,`status`,`updated_at`);