ALTER TABLE `projects` RENAME COLUMN `narration_voice_id` TO `narrator_voice_profile_id`;--> statement-breakpoint
ALTER TABLE `assets` ADD `voice_profile_id` text REFERENCES voice_profiles(id);--> statement-breakpoint
ALTER TABLE `assets` ADD `voice_locked_at` integer;--> statement-breakpoint
INSERT OR IGNORE INTO `voice_profiles` (`id`, `project_id`, `name`, `source_kind`, `state`, `source_voice_id`, `consent`, `created_at`, `updated_at`) SELECT 'vp_' || lower(hex(randomblob(8))), `project_id`, `voice_id`, 'preset', 'draft', `voice_id`, '{"kind":"synthetic"}', CAST(strftime('%s','now') AS INTEGER) * 1000, CAST(strftime('%s','now') AS INTEGER) * 1000 FROM `assets` WHERE `voice_id` IS NOT NULL AND `voice_id` <> '' GROUP BY `project_id`, `voice_id`;--> statement-breakpoint
UPDATE `assets` SET `voice_profile_id` = (SELECT `vp`.`id` FROM `voice_profiles` AS `vp` WHERE `vp`.`project_id` = `assets`.`project_id` AND `vp`.`source_kind` = 'preset' AND `vp`.`source_voice_id` = `assets`.`voice_id`) WHERE `voice_id` IS NOT NULL AND `voice_id` <> '' AND `id` = (SELECT MIN(`other`.`id`) FROM `assets` AS `other` WHERE `other`.`project_id` = `assets`.`project_id` AND `other`.`voice_id` = `assets`.`voice_id`);--> statement-breakpoint
UPDATE `assets` SET `voice_bind_state` = 'idle' WHERE `voice_id` IS NOT NULL AND `voice_id` <> '';--> statement-breakpoint
CREATE UNIQUE INDEX `assets_voice_profile_unique` ON `assets` (`project_id`,`voice_profile_id`) WHERE "assets"."voice_profile_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE `assets` DROP COLUMN `voice_id`;--> statement-breakpoint
DROP TABLE IF EXISTS `audio_bindings`;
