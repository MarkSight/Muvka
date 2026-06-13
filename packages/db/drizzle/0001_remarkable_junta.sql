CREATE TABLE `comfy_api_files` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`kind` text NOT NULL,
	`json` text NOT NULL,
	`created_at` integer NOT NULL
);
