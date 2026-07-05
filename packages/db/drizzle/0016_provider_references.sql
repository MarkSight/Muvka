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
	`provider_reference` text DEFAULT null,
	`state` text DEFAULT 'uploading' NOT NULL,
	`error_code` text,
	`error_reason` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`last_verified_at` integer,
	`expires_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `provider_file_refs_key_unique` ON `provider_file_references` (`sha256`,`byte_length`,`media_type`,`provider_id`,`model_name`,`purpose`,`source_kind`,`source_id`);
--> statement-breakpoint
CREATE INDEX `provider_file_refs_state_idx` ON `provider_file_references` (`state`);
--> statement-breakpoint
CREATE INDEX `provider_file_refs_local_idx` ON `provider_file_references` (`local_ref`);
--> statement-breakpoint
CREATE TABLE `provider_skill_references` (
	`id` text PRIMARY KEY NOT NULL,
	`skill_name` text NOT NULL,
	`skill_md5` text NOT NULL,
	`provider_id` text NOT NULL,
	`model_name` text NOT NULL,
	`provider_reference` text DEFAULT null,
	`state` text DEFAULT 'uploading' NOT NULL,
	`error_code` text,
	`error_reason` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`last_verified_at` integer,
	`expires_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `provider_skill_refs_key_unique` ON `provider_skill_references` (`skill_name`,`skill_md5`,`provider_id`,`model_name`);
--> statement-breakpoint
CREATE INDEX `provider_skill_refs_state_idx` ON `provider_skill_references` (`state`);
--> statement-breakpoint
CREATE INDEX `provider_skill_refs_skill_idx` ON `provider_skill_references` (`skill_name`);
