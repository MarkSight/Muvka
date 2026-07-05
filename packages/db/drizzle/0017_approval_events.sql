CREATE TABLE `approval_events` (
	`id` text PRIMARY KEY NOT NULL,
	`request_id` text NOT NULL,
	`project_id` text NOT NULL,
	`session_id` text NOT NULL,
	`turn_id` text NOT NULL,
	`tool_call_id` text NOT NULL,
	`tool_name` text NOT NULL,
	`tool_args_hash` text NOT NULL,
	`status` text NOT NULL CHECK (`status` IN ('requested','approved','denied','expired','invalidated')),
	`expires_at` integer NOT NULL,
	`policy_version` text NOT NULL,
	`signature` text NOT NULL,
	`actor` text NOT NULL CHECK (`actor` IN ('system','user','policy')),
	`reason` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `approval_events_idempotency_unique` ON `approval_events` (`request_id`,`status`,`signature`);
--> statement-breakpoint
CREATE INDEX `approval_events_request_idx` ON `approval_events` (`request_id`,`created_at`);
--> statement-breakpoint
CREATE INDEX `approval_events_tool_call_idx` ON `approval_events` (`project_id`,`session_id`,`turn_id`,`tool_call_id`);
--> statement-breakpoint
CREATE INDEX `approval_events_status_idx` ON `approval_events` (`status`);
