-- How long a site keeps the remote copies of its backups taken before an update or a restore, at a
-- move or on import, beside backup_keep_days for the ones on its server. NULL follows Settings ->
-- Backups, as the others do.
ALTER TABLE `sites` ADD `remote_backup_keep_days` integer;
