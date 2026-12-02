-- Settings -> Backups keeps each kind of backup one way: scheduled backups and the panel's own by a
-- count, the ones taken before an update or a restore, at a server move or on import by days.
-- "Keep backups on the server too" is gone: a count of 0 on the server does its work, and the
-- remote count then also keeps the backups no copy is made of. Nothing kept so far may go:
-- * A count below 1 was read as 10. From here on 0 is none on the server, so it becomes 10.
-- * A panel that had the switch off keeps none on the server. Its remote count was the old count
--   where it was as on the server; one of its own below the old count is raised to it, because the
--   backups that were not copied stayed by the old count. 0, every one, stays. Without a
--   destination nothing was copied and nothing left the server: that panel keeps its count.
-- * Scheduled backups and the panel's own no longer go by age, so they are kept longer if anything.
--   The settings that said otherwise go.
UPDATE `settings`
SET `value` = '10', `updated_at` = CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE `key` = 'backup.retention' AND CAST(`value` AS INTEGER) < 1;--> statement-breakpoint
UPDATE `settings`
SET `value` = COALESCE((SELECT `value` FROM `settings` WHERE `key` = 'backup.retention'), '10'),
    `updated_at` = CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE `key` = 'backup.remoteRetention'
  AND (`value` = 'null'
    OR (CAST(`value` AS INTEGER) > 0
      AND CAST(`value` AS INTEGER) < COALESCE((SELECT CAST(`value` AS INTEGER) FROM `settings` WHERE `key` = 'backup.retention'), 10)))
  AND EXISTS (SELECT 1 FROM `settings` WHERE `key` = 'backup.keepLocal' AND `value` = 'false')
  AND EXISTS (SELECT 1 FROM `backup_destinations`);--> statement-breakpoint
INSERT OR IGNORE INTO `settings` (`key`, `value`, `updated_at`)
SELECT 'backup.remoteRetention', COALESCE((SELECT `value` FROM `settings` WHERE `key` = 'backup.retention'), '10'),
       CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE EXISTS (SELECT 1 FROM `settings` WHERE `key` = 'backup.keepLocal' AND `value` = 'false')
  AND EXISTS (SELECT 1 FROM `backup_destinations`);--> statement-breakpoint
INSERT INTO `settings` (`key`, `value`, `updated_at`)
SELECT 'backup.retention', '0', CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE EXISTS (SELECT 1 FROM `settings` WHERE `key` = 'backup.keepLocal' AND `value` = 'false')
  AND EXISTS (SELECT 1 FROM `backup_destinations`)
ON CONFLICT (`key`) DO UPDATE SET `value` = '0', `updated_at` = excluded.`updated_at`;--> statement-breakpoint
DELETE FROM `settings` WHERE `key` IN ('backup.keepLocal', 'backup.panelKeepDays', 'backup.remotePanelKeepDays');
