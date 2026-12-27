CREATE TABLE `site_traffic_missing` (
	`site_id` integer NOT NULL,
	`day` integer NOT NULL,
	`path` text NOT NULL,
	`requests` integer DEFAULT 0 NOT NULL,
	`crawler_requests` integer DEFAULT 0 NOT NULL,
	`last_seen_at` integer DEFAULT 0 NOT NULL,
	`referrer` text,
	PRIMARY KEY(`site_id`, `day`, `path`),
	FOREIGN KEY (`site_id`) REFERENCES `sites`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `site_traffic_crawlers` ADD `missing` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `site_traffic_crawlers` ADD `refused` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `site_traffic_crawlers` ADD `failed` integer DEFAULT 0 NOT NULL;