-- Settings -> Backups keeps each kind of backup one way: scheduled backups and the panel's own by a
-- count, the ones taken before an update or a restore, at a server move or on import by days.
-- "Keep backups on the server too" is gone: a count of 0 on the server does its work. A panel that
-- had it off goes on as it did: its count goes to 0, and where its remote count was as on the
-- server, the remote count gets the old count, which "as on the server" was. Without a destination
-- nothing was copied, so nothing left the server: that panel keeps its count.
-- Scheduled backups and the panel's own no longer go by age, so nothing kept so far is deleted. The
-- settings that said otherwise go.
UPDATE `settings`
SET `value` = COALESCE((SELECT `value` FROM `settings` WHERE `key` = 'backup.retention'), '10'),
    `updated_at` = CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE `key` = 'backup.remoteRetention' AND `value` = 'null'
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
