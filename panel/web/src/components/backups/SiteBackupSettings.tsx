// @docs backups/overview, backups/delete-old, backups/offsite
import { useState } from 'react';
import { Link } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import { describeCron } from '../../../../shared/cron';
import { EXPIRING_BACKUP_TYPES, type BackupType } from '../../../../shared/schemas';
import { backupBeforeUpdatesOf } from '../../../../shared/updateBackups';
import type { MetaDto, SiteDetail } from '../../../../shared/types';
import { api } from '../../api/client';
import { useMeta, useSchedules, useSite } from '../../api/hooks';
import { bodyOf, draftOf, problemOf, remoteCopiesText, type SiteBackupDraft } from '../../lib/siteBackupSettings';
import { Icon } from '../Icon';
import { Button, ErrorNote, Modal, Spinner } from '../ui';
import { BACKUP_BEFORE_UPDATES_LABELS } from '../wp/BulkRunOptions';
import { BackupSettingsFields, SCHEDULED_BACKUPS_PAUSE, type BackupPause } from './BackupSettingsFields';

/**
 * What the Schedules page holds for one site's scheduled backups. `named`: a backup schedule of the
 * operator's own names it, so its scheduled backups also come from there (resolveSites in
 * jobs/actions.ts takes a named list as written), and still run with its own schedule off.
 * `pausedBy`: the task that holds them paused - Scheduled backups for every site, and Sites' own
 * backup schedules for a site with a schedule of its own (`ownCron`) - or null.
 */
function useBackupSchedules(slug: string, meta: MetaDto | undefined) {
  const schedules = useSchedules({ live: false });
  const items = schedules.data ?? [];
  const named = items.some((s) => s.kind === 'custom' && s.action === 'backup' && s.enabled && s.target?.kind === 'sites' && s.target.slugs.includes(slug));
  const builtin = (key: string) => items.find((s) => s.kind === 'builtin' && s.key === key);
  const pausedBy = (ownCron: boolean): BackupPause | null => {
    const all = builtin('backups');
    if (all ? !all.enabled : meta?.backupsPaused) return SCHEDULED_BACKUPS_PAUSE;
    if (ownCron && builtin('site-backups')?.enabled === false) return { name: "Sites' own backup schedules", key: 'site-backups' };
    return null;
  };
  return { named, pausedBy };
}

/**
 * A site's backup settings, in a sheet over the page that opened it - its Backups tab, or the list on
 * Settings -> Backups of the sites with settings of their own: Settings -> Backups' fields, each the
 * default until the site has its own, and the site's two switches. One Save for all of it.
 */
export function SiteBackupSettings({ slug, title, onClose }: { slug: string; title: string; onClose: () => void }) {
  const site = useSite(slug);
  const meta = useMeta();
  const qc = useQueryClient();
  // Only what was changed here, over the panel's latest answer: a field left alone shows what a
  // change elsewhere (another tab, the API) stored meanwhile, and Save never sends it back.
  const [edits, setEdits] = useState<Partial<SiteBackupDraft>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const { named, pausedBy } = useBackupSchedules(slug, meta.data);

  const saved = site.data ? draftOf(site.data) : null;
  const draft = saved ? { ...saved, ...edits } : null;
  const body = draft && saved ? bodyOf(draft, saved) : {};
  const dirty = Object.keys(body).length > 0;
  const problem = draft && saved ? problemOf(draft, saved, meta.data) : null;
  const edit = (change: Partial<SiteBackupDraft>) => setEdits((e) => ({ ...e, ...change }));
  /** A switch turned off drops what was typed into what it switches off: Save would not send it. */
  const without = (...keys: (keyof SiteBackupDraft)[]) =>
    setEdits((e) => Object.fromEntries(Object.entries(e).filter(([key]) => !keys.includes(key as keyof SiteBackupDraft))));

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const detail = await api<SiteDetail>(`/api/sites/${slug}/backup-settings`, { method: 'PUT', body });
      qc.setQueryData(['site', slug], detail);
      void qc.invalidateQueries({ queryKey: ['sites'] });
      // Settings -> Backups lists the sites with their own, and the Schedules page their schedules.
      void qc.invalidateQueries({ queryKey: ['settings', 'own'] });
      void qc.invalidateQueries({ queryKey: ['schedules'] });
      onClose();
    } catch (err) {
      setError(err);
      setSaving(false);
    }
  };

  const footer = (
    <div className="flex flex-wrap items-center justify-end gap-3">
      <div className="mr-auto min-w-0">
        <ErrorNote error={error} />
        {problem && <span className="text-xs text-red-700">{problem}</span>}
      </div>
      <Button variant="secondary" onClick={onClose}>
        {dirty ? 'Cancel' : 'Close'}
      </Button>
      <Button disabled={!dirty || problem !== null || saving} onClick={() => void save()}>
        {saving ? 'Saving…' : 'Save'}
      </Button>
    </div>
  );

  const m = meta.data;
  return (
    <Modal sheet narrow title={`Backup settings: ${title}`} onClose={onClose} dismissible={!dirty} footer={footer}>
      {/* The form while there is one: a failed poll keeps the last answer, and the form with it. */}
      {!site.data || !draft || !saved || !m ? (
        site.error ? (
          <ErrorNote error={site.error} />
        ) : (
          <div className="flex justify-center py-12">
            <Spinner />
          </div>
        )
      ) : (
        <div className="space-y-4">
          <p className="measure text-sm text-neutral-600">
            Empty fields use the default from Settings → Backups, shown in grey. Values in amber are this site&apos;s own.
          </p>
          <BackupSettingsFields
            values={draft}
            onChange={edit}
            remoteColumn={m.offsiteConfigured || saved.remoteCount !== null || saved.remoteKeepDays !== null || !saved.copied}
            remoteDestination={m.offsiteConfigured}
            paused={pausedBy(draft.cron.trim() !== '')}
            timezone={m.timezone}
            site={{
              defaults: {
                cron: m.backupCron,
                onServer: m.backupRetention,
                remoteCount: m.remoteBackupRetention,
                keepDays: m.backupKeepDays,
                remoteKeepDays: m.remoteBackupKeepDays,
                beforeUpdates: m.backupBeforeUpdates,
              },
              scheduleOn: draft.scheduleOn,
              onScheduleOn: (scheduleOn) => {
                if (!scheduleOn) without('cron');
                edit({ scheduleOn });
              },
              offNote: named ? (
                <>
                  Off: no scheduled backups of its own. A{' '}
                  <Link className="underline" to="/jobs/schedules">
                    backup schedule
                  </Link>{' '}
                  that names this site still backs it up.
                </>
              ) : (
                'Off: no scheduled backups for this site.'
              ),
              copied: draft.copied,
              onCopied: (copied) => {
                if (!copied) without('remoteCount', 'remoteKeepDays');
                edit({ copied });
              },
              app: site.data.app,
            }}
          />
        </div>
      )}
    </Modal>
  );
}

const OWN = 'text-amber-700';

/**
 * How a site's backups are set, a line for each of Settings -> Backups' rows - what the site chose
 * for itself in the amber the settings sheet uses - and the way into the sheet: on its Backups tab,
 * as its Security tab sums up its protection.
 */
export function BackupSettingsSummary({ site, meta, onEdit }: { site: SiteDetail; meta: MetaDto | undefined; onEdit: () => void }) {
  const { named, pausedBy } = useBackupSchedules(site.slug, meta);
  const paused = pausedBy(site.backupCron !== null);
  // What is in force: the site's own, or Settings'.
  const cron = site.backupCron ?? meta?.backupCron;
  const server = site.backupRetention ?? meta?.backupRetention ?? 10;
  const remoteCount = site.remoteBackupRetention ?? meta?.remoteBackupRetention ?? null;
  const days = site.backupKeepDays ?? meta?.backupKeepDays ?? 0;
  const remoteDays = site.remoteBackupKeepDays ?? meta?.remoteBackupKeepDays ?? null;
  const before = backupBeforeUpdatesOf(site.backupBeforeUpdates, meta?.backupBeforeUpdates);
  const scheduledCopied = site.offsiteEnabled && (meta?.offsiteCopyTypes ?? []).includes('scheduled');
  // The remote copies of each row's kinds: by the panel's counts and days where a destination it
  // prunes copies them, by a provider's own rules where one that keeps its own does, both where each
  // does (remoteCopiesText). None of the site's is copied with its copies off.
  const coverage = { offsitePrunedCopyTypes: meta?.offsitePrunedCopyTypes ?? [], offsiteProviderCopyTypes: meta?.offsiteProviderCopyTypes ?? [] };
  const copies = (kinds: readonly BackupType[], panel: string) => (site.offsiteEnabled ? remoteCopiesText(kinds, coverage, panel) : null);
  const scheduledRemote = copies(['scheduled'], remoteCount === null ? 'the same remotely' : remoteCount === 0 ? 'every one remotely' : `newest ${remoteCount} remotely`);
  const daysRemote = copies(
    EXPIRING_BACKUP_TYPES,
    remoteDays === null ? 'the same remotely' : remoteDays === 0 ? 'remote copies kept' : `remote copies after ${remoteDays} days`,
  );

  const part = (text: string, own: boolean) => <b className={`font-semibold ${own ? OWN : 'text-neutral-900'}`}>{text}</b>;
  const source = (own: boolean) => (own ? <span className={OWN}> - changed for this site</span> : <span> - the default</span>);

  // Scheduled backups: none on the server leaves them there only once copied; the remote count keeps
  // the ones nothing copies (BackupService.prune), 0 every one.
  const kept = remoteCount ?? server;
  const serverWords =
    server !== 0 ? `Newest ${server} on the server` : scheduledCopied ? 'None on the server once copied' : kept === 0 ? 'Every one on the server' : `Newest ${kept} on the server`;
  const remoteWords = !site.offsiteEnabled ? (meta?.offsiteConfigured ? 'not copied' : null) : (scheduledRemote?.text ?? null);
  const remoteOwn = !site.offsiteEnabled || (scheduledRemote?.byPanel === true && site.remoteBackupRetention !== null);
  const serverOwn = site.backupRetention !== null || (server === 0 && !scheduledCopied && site.remoteBackupRetention !== null);
  const daysRemoteOwn = daysRemote?.byPanel === true && site.remoteBackupKeepDays !== null;

  return (
    <div className="panel-card flex flex-wrap items-center justify-between gap-x-6 gap-y-3 px-[22px] py-4">
      <dl className="grid grid-cols-[auto_1fr] items-baseline gap-x-5 gap-y-1 text-sm">
        <dt className="text-neutral-500">Schedule</dt>
        <dd className="text-neutral-600">
          {site.backupsEnabled ? part(scheduleText(cron), site.backupCron !== null) : part('Off', true)}
          {source(!site.backupsEnabled || site.backupCron !== null)}
          {site.backupsEnabled && paused && (
            <>
              {' · '}
              <Link className="text-amber-800 underline" to={`/jobs/schedules#schedule-${paused.key}`} title={`${paused.name} are paused`}>
                paused on the Schedules page
              </Link>
            </>
          )}
          {!site.backupsEnabled && named && (
            <>
              {' · a '}
              <Link className="underline" to="/jobs/schedules">
                backup schedule
              </Link>{' '}
              that names this site still backs it up
            </>
          )}
        </dd>
        <dt className="text-neutral-500">Scheduled backups</dt>
        <dd className="text-neutral-600">
          {part(serverWords, serverOwn)}
          {remoteWords && (
            <>
              {', '}
              {part(remoteWords, remoteOwn)}
            </>
          )}
          {source(serverOwn || (remoteWords !== null && remoteOwn))}
        </dd>
        <dt className="text-neutral-500">Update and restore backups</dt>
        <dd className="text-neutral-600">
          {part(days === 0 ? 'Kept until deleted' : `Deleted after ${days} days`, site.backupKeepDays !== null)}
          {daysRemote && (
            <>
              {', '}
              {part(daysRemote.text, daysRemoteOwn)}
            </>
          )}
          {source(site.backupKeepDays !== null || daysRemoteOwn)}
        </dd>
        {site.app !== 'php' && (
          <>
            <dt className="text-neutral-500">{site.app === 'container' ? 'Before a deploy' : 'Before updates'}</dt>
            <dd className="text-neutral-600">
              {part(BACKUP_BEFORE_UPDATES_LABELS[before], site.backupBeforeUpdates !== null)}
              {source(site.backupBeforeUpdates !== null)}
            </dd>
          </>
        )}
      </dl>
      <Button variant="secondary" onClick={onEdit}>
        <Icon name="settings" size={15} />
        Settings
      </Button>
    </div>
  );
}

/** "At 03:00, every day", without the full stop, from a cron expression. */
const scheduleText = (expr: string | undefined): string => (expr ? (describeCron(expr) ?? expr).replace(/\.$/, '') : 'On the schedule in Settings');
