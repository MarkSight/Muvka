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
	`updated_at` integer NOT NULL
);
