CREATE TABLE `media_candidates` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`target_kind` text NOT NULL,
	`target_id` text NOT NULL,
	`media_kind` text NOT NULL,
	`file_path` text,
	`state` text DEFAULT 'idle' NOT NULL,
	`error_reason` text,
	`selected` integer DEFAULT false NOT NULL,
	`prompt` text,
	`model` text,
	`created_at` integer NOT NULL,
	`selected_at` integer
);
--> statement-breakpoint
CREATE INDEX `media_candidates_target_idx` ON `media_candidates` (`project_id`,`target_kind`,`target_id`,`media_kind`);--> statement-breakpoint
CREATE INDEX `media_candidates_selected_idx` ON `media_candidates` (`project_id`,`selected`);--> statement-breakpoint
INSERT INTO `media_candidates` (
	`id`,
	`project_id`,
	`target_kind`,
	`target_id`,
	`media_kind`,
	`file_path`,
	`state`,
	`selected`,
	`created_at`,
	`selected_at`
)
SELECT
	'mcd_' || lower(hex(randomblob(12))),
	`project_id`,
	'asset',
	`id`,
	'image',
	`generated_image_path`,
	'succeeded',
	1,
	`updated_at`,
	`updated_at`
FROM `assets`
WHERE `generated_image_path` IS NOT NULL;--> statement-breakpoint
INSERT INTO `media_candidates` (
	`id`,
	`project_id`,
	`target_kind`,
	`target_id`,
	`media_kind`,
	`file_path`,
	`state`,
	`selected`,
	`created_at`,
	`selected_at`
)
SELECT
	'mcd_' || lower(hex(randomblob(12))),
	`project_id`,
	'derived_asset',
	`id`,
	'image',
	`generated_image_path`,
	'succeeded',
	1,
	`created_at`,
	`created_at`
FROM `derived_assets`
WHERE `generated_image_path` IS NOT NULL;--> statement-breakpoint
INSERT INTO `media_candidates` (
	`id`,
	`project_id`,
	`target_kind`,
	`target_id`,
	`media_kind`,
	`file_path`,
	`state`,
	`selected`,
	`created_at`,
	`selected_at`
)
SELECT
	'mcd_' || lower(hex(randomblob(12))),
	`project_id`,
	'storyboard',
	`id`,
	'image',
	`image_path`,
	'succeeded',
	1,
	`updated_at`,
	`updated_at`
FROM `storyboards`
WHERE `image_path` IS NOT NULL;--> statement-breakpoint
INSERT INTO `media_candidates` (
	`id`,
	`project_id`,
	`target_kind`,
	`target_id`,
	`media_kind`,
	`file_path`,
	`state`,
	`selected`,
	`created_at`,
	`selected_at`
)
SELECT
	'mcd_' || lower(hex(randomblob(12))),
	`project_id`,
	'storyboard',
	`id`,
	'audio',
	`audio_path`,
	'succeeded',
	1,
	`updated_at`,
	`updated_at`
FROM `storyboards`
WHERE `audio_path` IS NOT NULL;--> statement-breakpoint
INSERT INTO `media_candidates` (
	`id`,
	`project_id`,
	`target_kind`,
	`target_id`,
	`media_kind`,
	`file_path`,
	`state`,
	`selected`,
	`created_at`,
	`selected_at`
)
SELECT
	'mcd_' || lower(hex(randomblob(12))),
	`project_id`,
	'image_flow',
	`id`,
	'image',
	`result_image_path`,
	'succeeded',
	1,
	`created_at`,
	`created_at`
FROM `image_flows`
WHERE `result_image_path` IS NOT NULL;
