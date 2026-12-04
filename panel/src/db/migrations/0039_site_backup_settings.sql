-- A site's own backup settings, beside the ones it had already (backups_enabled = its schedule off,
-- offsite_enabled = its remote copies none, backup_keep_days, backup_before_updates). NULL follows
-- Settings -> Backups, as those do.
ALTER TABLE `sites` ADD `backup_cron` text;--> statement-breakpoint
ALTER TABLE `sites` ADD `backup_retention` integer;--> statement-breakpoint
ALTER TABLE `sites` ADD `remote_backup_retention` integer;
