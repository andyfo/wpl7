-- Search Console: the property each site's search numbers come from, and those numbers, one row a day.
-- Unlinking a site deletes both; so does deleting the site.
CREATE TABLE `site_search_console` (
	`site_id` integer PRIMARY KEY NOT NULL,
	`property` text NOT NULL,
	`linked_by` text,
	`linked_at` integer NOT NULL,
	`synced_at` integer,
	`sync_error` text,
	`incomplete_from` text,
	FOREIGN KEY (`site_id`) REFERENCES `sites`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `site_search_daily` (
	`site_id` integer NOT NULL,
	`day` text NOT NULL,
	`clicks` integer NOT NULL,
	`impressions` integer NOT NULL,
	`position` real NOT NULL,
	PRIMARY KEY(`site_id`, `day`),
	FOREIGN KEY (`site_id`) REFERENCES `sites`(`id`) ON UPDATE no action ON DELETE cascade
);
