CREATE TABLE `site_group_sites` (
	`group_id` integer NOT NULL,
	`site_id` integer NOT NULL,
	`position` integer NOT NULL,
	PRIMARY KEY(`group_id`, `site_id`),
	FOREIGN KEY (`group_id`) REFERENCES `site_groups`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`site_id`) REFERENCES `sites`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `site_group_sites_site_idx` ON `site_group_sites` (`site_id`);--> statement-breakpoint
CREATE TABLE `site_groups` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`sort` text DEFAULT 'custom' NOT NULL,
	`position` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
INSERT INTO `site_groups` (`id`, `name`, `sort`, `position`, `created_at`, `updated_at`) VALUES (0, 'All websites', 'custom', 0, 0, 0);