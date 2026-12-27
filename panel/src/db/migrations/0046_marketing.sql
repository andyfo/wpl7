CREATE TABLE `mkt_ai_prompts` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`site_id` integer NOT NULL,
	`prompt` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`site_id`) REFERENCES `sites`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `mkt_ai_runs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`prompt_id` integer NOT NULL,
	`site_id` integer NOT NULL,
	`provider` text NOT NULL,
	`model` text,
	`asked_at` integer NOT NULL,
	`cited` integer DEFAULT false NOT NULL,
	`position` integer,
	`mentioned` integer DEFAULT false NOT NULL,
	`links` text,
	`others` text,
	`error` text,
	`cost` real,
	FOREIGN KEY (`prompt_id`) REFERENCES `mkt_ai_prompts`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`site_id`) REFERENCES `sites`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `mkt_ai_runs_site` ON `mkt_ai_runs` (`site_id`,`asked_at`);--> statement-breakpoint
CREATE TABLE `mkt_backlinks` (
	`site_id` integer NOT NULL,
	`target` text NOT NULL,
	`source` text NOT NULL,
	`anchor` text,
	`first_seen_at` integer NOT NULL,
	`last_seen_at` integer NOT NULL,
	PRIMARY KEY(`site_id`, `target`, `source`),
	FOREIGN KEY (`site_id`) REFERENCES `sites`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `mkt_bing_daily` (
	`site_id` integer NOT NULL,
	`day` text NOT NULL,
	`clicks` integer,
	`impressions` integer,
	`in_index` integer,
	`crawled` integer,
	`crawl_errors` integer,
	`blocked` integer,
	PRIMARY KEY(`site_id`, `day`),
	FOREIGN KEY (`site_id`) REFERENCES `sites`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `mkt_google_daily` (
	`site_id` integer NOT NULL,
	`day` text NOT NULL,
	`kind` text NOT NULL,
	`clicks` integer NOT NULL,
	`impressions` integer NOT NULL,
	PRIMARY KEY(`site_id`, `day`, `kind`),
	FOREIGN KEY (`site_id`) REFERENCES `sites`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `mkt_index_daily` (
	`site_id` integer NOT NULL,
	`day` text NOT NULL,
	`indexed` integer NOT NULL,
	`not_indexed` integer NOT NULL,
	`unchecked` integer NOT NULL,
	PRIMARY KEY(`site_id`, `day`),
	FOREIGN KEY (`site_id`) REFERENCES `sites`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `mkt_marks` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`site_id` integer NOT NULL,
	`kind` text NOT NULL,
	`at` integer NOT NULL,
	`until` integer,
	`label` text NOT NULL,
	FOREIGN KEY (`site_id`) REFERENCES `sites`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `mkt_marks_site_at` ON `mkt_marks` (`site_id`,`at`);--> statement-breakpoint
CREATE TABLE `mkt_pages` (
	`site_id` integer NOT NULL,
	`url` text NOT NULL,
	`lastmod` text,
	`unseen` integer DEFAULT false NOT NULL,
	`first_seen_at` integer NOT NULL,
	`sent_at` integer,
	`index_state` text,
	`index_detail` text,
	`index_info` text,
	`last_crawl_at` integer,
	`inspected_at` integer,
	PRIMARY KEY(`site_id`, `url`),
	FOREIGN KEY (`site_id`) REFERENCES `sites`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `mkt_queue` (
	`site_id` integer NOT NULL,
	`url` text NOT NULL,
	`kind` text NOT NULL,
	`queued_at` integer NOT NULL,
	PRIMARY KEY(`site_id`, `url`),
	FOREIGN KEY (`site_id`) REFERENCES `sites`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `mkt_sends` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`site_id` integer NOT NULL,
	`service` text NOT NULL,
	`at` integer NOT NULL,
	`urls` integer NOT NULL,
	`ok` integer NOT NULL,
	`status` integer,
	`message` text,
	`sample` text,
	FOREIGN KEY (`site_id`) REFERENCES `sites`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `mkt_sends_site_at` ON `mkt_sends` (`site_id`,`at`);--> statement-breakpoint
CREATE TABLE `mkt_sent_pages` (
	`site_id` integer NOT NULL,
	`url` text NOT NULL,
	`sent_at` integer NOT NULL,
	PRIMARY KEY(`site_id`, `url`),
	FOREIGN KEY (`site_id`) REFERENCES `sites`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `mkt_sites` (
	`site_id` integer PRIMARY KEY NOT NULL,
	`set_up_at` integer,
	`set_up_by` text,
	`on_live` integer,
	`use_google` integer,
	`use_bing` integer,
	`google_unlinked` integer DEFAULT false NOT NULL,
	`notify` integer DEFAULT true NOT NULL,
	`sends_since` integer,
	`index_now_key` text,
	`ai_training` text,
	`bing_site` text,
	`bing_verified` integer DEFAULT false NOT NULL,
	`sitemaps` text,
	`sitemaps_unsure` text,
	`sitemaps_read_at` integer,
	`sitemap_error` text,
	`pages_read_at` integer,
	`reads_since` text,
	`sitemap_offsite` text,
	`checks` text,
	`checked_at` integer,
	`bing_synced_at` integer,
	`bing_sync_error` text,
	`links_read_at` integer,
	`ai_asked_at` integer,
	`brand` text,
	`watched_at` integer,
	FOREIGN KEY (`site_id`) REFERENCES `sites`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `mkt_speed` (
	`site_id` integer PRIMARY KEY NOT NULL,
	`field` text,
	`field_at` integer,
	`field_error` text,
	`history` text,
	`history_at` integer,
	`lab` text,
	`lab_at` integer,
	`lab_error` text,
	FOREIGN KEY (`site_id`) REFERENCES `sites`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `mkt_tracked` (
	`site_id` integer NOT NULL,
	`query` text NOT NULL,
	`added_at` integer NOT NULL,
	`fetched_day` text,
	PRIMARY KEY(`site_id`, `query`),
	FOREIGN KEY (`site_id`) REFERENCES `sites`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `mkt_tracked_daily` (
	`site_id` integer NOT NULL,
	`query` text NOT NULL,
	`day` text NOT NULL,
	`clicks` integer NOT NULL,
	`impressions` integer NOT NULL,
	`position` real NOT NULL,
	PRIMARY KEY(`site_id`, `query`, `day`),
	FOREIGN KEY (`site_id`) REFERENCES `sites`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `mkt_verifications` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`site_id` integer NOT NULL,
	`method` text NOT NULL,
	`name` text NOT NULL,
	`value` text NOT NULL,
	`label` text,
	`fqdn` text,
	`created_at` integer NOT NULL,
	`placed_at` integer,
	`error` text,
	FOREIGN KEY (`site_id`) REFERENCES `sites`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `mkt_watch` (
	`site_id` integer NOT NULL,
	`url` text NOT NULL,
	`snapshot` text,
	`previous` text,
	`checked_at` integer,
	`problem` text,
	`broke_at` integer,
	PRIMARY KEY(`site_id`, `url`),
	FOREIGN KEY (`site_id`) REFERENCES `sites`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `site_search_console` ADD `from_day` text;--> statement-breakpoint
ALTER TABLE `site_search_console` ADD `extras_fetched` text;