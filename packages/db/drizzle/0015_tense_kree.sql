ALTER TABLE `assets` ADD `sheet_confirmed_image_path` text;
--> statement-breakpoint
UPDATE `assets` SET `sheet_confirmed_image_path` = COALESCE(`generated_image_path`, `reference_image_path`) WHERE `type` = 'character' AND `sheet_confirmed_image_path` IS NULL;