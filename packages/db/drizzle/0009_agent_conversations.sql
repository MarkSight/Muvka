ALTER TABLE `agent_sessions` ADD `title` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `agent_sessions` ADD `deleted_at` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `agent_sessions` ADD `last_message_at` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
UPDATE `agent_sessions` SET `last_message_at` = `updated_at` WHERE `last_message_at` = 0;
