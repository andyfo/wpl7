-- Remote copies kept each destination's own count of scheduled backups (30 unless changed), and
-- none was ever deleted by age. Their retention is now set once, in Settings -> Backups, and
-- follows the server's unless it is set. A panel with a destination the panel prunes keeps what
-- its copies had: the count is set to the old one - a set count is of each destination's own
-- copies, as before, where "as on the server" ranks the site's backups and would take the copies
-- of a destination that missed some -, and a keep period to 0 where the server's would delete.
-- `retention_scheduled` stays, unread, for a panel taken back to an older version.
INSERT OR IGNORE INTO `settings` (`key`, `value`, `updated_at`)
SELECT 'backup.remoteRetention', CAST(`kept` AS TEXT), CAST(strftime('%s', 'now') AS INTEGER) * 1000
FROM (
  SELECT CASE WHEN MIN(`retention_scheduled`) = 0 THEN 0 ELSE MAX(`retention_scheduled`) END AS `kept`, COUNT(*) AS `destinations`
  FROM `backup_destinations` WHERE `retention_mode` = 'panel'
)
WHERE `destinations` > 0;--> statement-breakpoint
INSERT OR IGNORE INTO `settings` (`key`, `value`, `updated_at`)
SELECT 'backup.remoteKeepDays', '0', CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE EXISTS (SELECT 1 FROM `backup_destinations` WHERE `retention_mode` = 'panel')
  AND (COALESCE((SELECT CAST(`value` AS INTEGER) FROM `settings` WHERE `key` = 'backup.keepDays'), 0) <> 0
    OR EXISTS (SELECT 1 FROM `sites` WHERE `backup_keep_days` IS NOT NULL AND `backup_keep_days` <> 0));--> statement-breakpoint
INSERT OR IGNORE INTO `settings` (`key`, `value`, `updated_at`)
SELECT 'backup.remotePanelKeepDays', '0', CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE EXISTS (SELECT 1 FROM `backup_destinations` WHERE `retention_mode` = 'panel')
  AND COALESCE((SELECT CAST(`value` AS INTEGER) FROM `settings` WHERE `key` = 'backup.panelKeepDays'), 0) <> 0;
