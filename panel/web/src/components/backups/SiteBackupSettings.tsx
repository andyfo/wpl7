// @docs backups/overview, backups/delete-old, backups/offsite
import { useEffect, useState } from 'react';
import { MAX_BACKUP_RETENTION, MAX_REMOTE_BACKUP_RETENTION, type SiteBackupSettingsBody } from '../../../../shared/schemas';
import { describeCron } from '../../../../shared/cron';
import type { MetaDto, SiteDetail } from '../../../../shared/types';
import { api } from '../../api/client';
import { CronField } from '../CronField';
import { cronScheduleProblem } from '../../lib/schedules';
import { Button, compactInputClass, Spinner } from '../ui';

/**
 * A site's own backup settings on its Backups tab, each one Settings -> Backups' (the default), or
 * its own: when its scheduled backups run, and how many of them stay on its server and remotely. A
 * choice without a value saves as it is picked; a value of its own waits for Save. What a control
 * shows is what is stored: a save that fails puts the choice back.
 */

interface Props {
  site: SiteDetail;
  meta: MetaDto | undefined;
  /** With the site as it is now. */
  onSaved: (site: SiteDetail) => void;
  onError: (err: unknown) => void;
}

function useSave(slug: string, onSaved: Props['onSaved'], onError: Props['onError']) {
  const [busy, setBusy] = useState(false);
  /** `undo` puts a picked choice back when the save fails; a value typed in stays, to be put right. */
  const save = (body: SiteBackupSettingsBody, undo?: () => void) => {
    setBusy(true);
    onError(null);
    void api<SiteDetail>(`/api/sites/${slug}/backup-settings`, { method: 'PUT', body })
      .then(onSaved)
      .catch((err: unknown) => {
        undo?.();
        onError(err);
      })
      .finally(() => setBusy(false));
  };
  return { busy, save };
}

/** "At 03:00, every day", without the full stop, from a cron expression. */
export const scheduleText = (expr: string | undefined): string =>
  expr ? (describeCron(expr) ?? expr).replace(/\.$/, '') : 'On the schedule in Settings';

type ScheduleMode = 'default' | 'off' | 'custom';
const scheduleModeOf = (site: SiteDetail): ScheduleMode => (!site.backupsEnabled ? 'off' : site.backupCron ? 'custom' : 'default');

/** When this site's scheduled backups run: Settings' schedule, never, or one of its own. */
export function BackupScheduleSetting({ site, meta, onSaved, onError }: Props) {
  const stored = scheduleModeOf(site);
  const [mode, setMode] = useState<ScheduleMode>(stored);
  // Its own, or Settings' to start from: read again once meta is there, until it is edited.
  const [cron, setCron] = useState(site.backupCron ?? meta?.backupCron ?? '0 3 * * *');
  const [edited, setEdited] = useState(false);
  const { busy, save } = useSave(site.slug, onSaved, onError);
  // Saved here or elsewhere: the control shows what is stored.
  useEffect(() => {
    setMode(scheduleModeOf(site));
    if (site.backupCron) setCron(site.backupCron);
  }, [site.backupsEnabled, site.backupCron]);
  useEffect(() => {
    if (!site.backupCron && !edited && meta?.backupCron) setCron(meta.backupCron);
  }, [meta?.backupCron, site.backupCron, edited]);
  const unsaved = mode === 'custom' && (stored !== 'custom' || cron !== site.backupCron);
  // What the panel would refuse, said before Save: a schedule croner cannot run, or one that runs
  // more often than every five minutes.
  const problem = mode === 'custom' ? cronScheduleProblem(cron, meta?.timezone) : null;

  return (
    <div className="flex w-full flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2 text-sm text-neutral-700">
        <span>Schedule</span>
        <select
          className={compactInputClass}
          aria-label="Schedule"
          value={mode}
          disabled={busy}
          onChange={(e) => {
            const next = e.target.value as ScheduleMode;
            setMode(next);
            const undo = () => setMode(stored);
            if (next === 'default') save({ schedule: null }, undo);
            if (next === 'off') save({ schedule: 'off' }, undo);
          }}
        >
          <option value="default">{scheduleText(meta?.backupCron)} (default)</option>
          <option value="off">Off</option>
          <option value="custom">Custom</option>
        </select>
        {unsaved && (
          <span title={problem ?? undefined}>
            <Button small disabled={busy || problem !== null} onClick={() => save({ schedule: cron })}>
              Save
            </Button>
          </span>
        )}
        {busy && <Spinner />}
      </div>
      {mode === 'custom' && (
        <div className="max-w-md">
          <CronField
            label="This site's schedule"
            value={cron}
            onChange={(expr) => {
              setEdited(true);
              setCron(expr);
            }}
            timezone={meta?.timezone}
          />
          {problem && <p className="mt-1 text-xs text-red-700">{problem}</p>}
        </div>
      )}
    </div>
  );
}

type CountMode = 'default' | 'none' | 'custom';

/**
 * How many of this site's scheduled backups stay: on its server (`where` 'server'; 0 = none, each
 * leaves once copied) or at each remote destination ('remote'; 0 = every one, or none at all: its
 * backups are not copied).
 */
export function BackupCountSetting({ site, meta, where, onSaved, onError }: Props & { where: 'server' | 'remote' }) {
  const own = where === 'server' ? site.backupRetention : site.remoteBackupRetention;
  const storedMode: CountMode = where === 'remote' && !site.offsiteEnabled ? 'none' : own === null ? 'default' : 'custom';
  const [mode, setMode] = useState<CountMode>(storedMode);
  const [text, setText] = useState(String(own ?? ''));
  const { busy, save } = useSave(site.slug, onSaved, onError);
  useEffect(() => {
    setMode(storedMode);
    if (own !== null) setText(String(own));
  }, [storedMode, own]);

  const max = where === 'server' ? MAX_BACKUP_RETENTION : MAX_REMOTE_BACKUP_RETENTION;
  const n = Number(text);
  const valid = text.trim() !== '' && Number.isInteger(n) && n >= 0 && n <= max;
  const unsaved = mode === 'custom' && (storedMode !== 'custom' || n !== own);
  const key = where === 'server' ? 'onServer' : 'remoteCopies';
  const label = where === 'server' ? 'Kept on this server' : 'Kept remotely';
  const defaultText = where === 'server' ? serverCountText(meta?.backupRetention ?? 10) : remoteCountText(meta?.remoteBackupRetention ?? null);

  return (
    <div className="flex flex-wrap items-center gap-2 text-sm text-neutral-700">
      <span>{label}</span>
      <select
        className={compactInputClass}
        aria-label={label}
        value={mode}
        disabled={busy}
        onChange={(e) => {
          const next = e.target.value as CountMode;
          setMode(next);
          const undo = () => setMode(storedMode);
          if (next === 'default') save({ [key]: null }, undo);
          if (next === 'none') save({ remoteCopies: 'none' }, undo);
        }}
      >
        <option value="default">{defaultText} (default)</option>
        {where === 'remote' && <option value="none">None, not copied</option>}
        <option value="custom">Custom</option>
      </select>
      {mode === 'custom' && (
        <>
          <input
            type="number"
            className={`${compactInputClass} w-20`}
            aria-label={`${label}, how many`}
            min={0}
            max={max}
            value={text}
            disabled={busy}
            onChange={(e) => setText(e.target.value)}
          />
          {unsaved && (
            <Button small disabled={!valid || busy} title={valid ? undefined : `0 to ${max}`} onClick={() => save({ [key]: n })}>
              Save
            </Button>
          )}
        </>
      )}
      {busy && <Spinner />}
    </div>
  );
}

/** A count on the server in words: "Newest 5", or "None once copied" for 0. */
export const serverCountText = (n: number): string => (n === 0 ? 'None once copied' : `Newest ${n}`);

/** A remote count in words: "Newest 5", "Every one" for 0, "Same as on this server" for null. */
export const remoteCountText = (n: number | null): string => (n === null ? 'Same as on this server' : n === 0 ? 'Every one' : `Newest ${n}`);
