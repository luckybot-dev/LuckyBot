ALTER TABLE `turn_responses_v2` ADD `request_input_tokens` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `turn_responses_v2` ADD `context_through_ms` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `turn_responses_v2` ADD `compaction_cursor_ms` integer DEFAULT 0 NOT NULL;