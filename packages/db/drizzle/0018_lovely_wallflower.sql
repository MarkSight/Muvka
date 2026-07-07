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
