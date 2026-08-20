DROP INDEX IF EXISTS `provider_file_refs_key_unique`;--> statement-breakpoint
ALTER TABLE `provider_file_references` ADD `config_id` text REFERENCES provider_configs(id);--> statement-breakpoint
CREATE UNIQUE INDEX `provider_file_refs_key_unique` ON `provider_file_references` (`sha256`,`byte_length`,`media_type`,`provider_id`,`model_name`,`purpose`,`source_kind`,`source_id`,`config_id`);--> statement-breakpoint
DROP INDEX IF EXISTS `provider_skill_refs_key_unique`;--> statement-breakpoint
ALTER TABLE `provider_skill_references` ADD `config_id` text REFERENCES provider_configs(id);--> statement-breakpoint
CREATE UNIQUE INDEX `provider_skill_refs_key_unique` ON `provider_skill_references` (`skill_name`,`skill_md5`,`provider_id`,`model_name`,`config_id`);--> statement-breakpoint
ALTER TABLE `provider_configs` ADD `user_id` text REFERENCES users(id);--> statement-breakpoint
CREATE UNIQUE INDEX `provider_configs_user_unique` ON `provider_configs` (`provider_id`,`user_id`) WHERE "provider_configs"."user_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX `provider_configs_system_unique` ON `provider_configs` (`provider_id`) WHERE "provider_configs"."user_id" is null;--> statement-breakpoint
CREATE INDEX `provider_configs_user_idx` ON `provider_configs` (`user_id`);