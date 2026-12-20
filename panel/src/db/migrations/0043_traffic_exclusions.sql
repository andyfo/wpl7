-- Addresses and ranges the visitor statistics leave out, on one site (site_id) or on every site
-- (NULL). The ingest skips their requests from when a row is added until it is removed.
CREATE TABLE `traffic_exclusions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`address` text NOT NULL,
	`site_id` integer,
	`note` text,
	`created_by` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`site_id`) REFERENCES `sites`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `traffic_exclusions_all_idx` ON `traffic_exclusions` (`address`) WHERE site_id IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `traffic_exclusions_site_idx` ON `traffic_exclusions` (`site_id`,`address`) WHERE site_id IS NOT NULL;