// @docs backups/delete-old, backups/offsite, backups/overview, panel/settings, plugins/updates
import { useId, type ReactNode } from 'react';
import { Link } from 'react-router';
import {
  backupBeforeUpdatesValues,
  MAX_BACKUP_KEEP_DAYS,
  MAX_BACKUP_RETENTION,
  MAX_REMOTE_BACKUP_RETENTION,
  type BackupBeforeUpdates,
  type SiteApp,
} from '../../../../shared/schemas';
import { CronField } from '../CronField';
import { BACKUP_BEFORE_UPDATES_LABELS } from '../wp/BulkRunOptions';
import { Field, inputClass, Toggle } from '../ui';

/**
 * Settings -> Backups' fields, and a site's own in its backup settings sheet: the same form in both,
 * as the security settings share theirs. For a site, an empty field follows the default - Settings'
 * value shows in it in grey - and a value typed in is the site's own, in amber.
 */

/** What the form edits. A site's '' (cron) and null (the rest) follow the default. */
export interface BackupFieldValues {
  cron: string;
  /** Scheduled backups kept on the server; 0 = none, once copied. NaN while Settings' is empty. */
  onServer: number | null;
  /** Their copies at each destination; 0 = every one. Settings' null is as on the server. */
  remoteCount: number | null;
  /** Days update, restore, move and import backups are kept; 0 = never. NaN while Settings' is empty. */
  keepDays: number | null;
  /** Days their copies are kept; 0 = never. Settings' null is with their backups. */
  remoteKeepDays: number | null;
  beforeUpdates: BackupBeforeUpdates | null;
}

/** A built-in task that holds the schedule paused: its name, and its key for the link to its row. */
export interface BackupPause {
  name: string;
  key: string;
}

/** Scheduled backups' pause, which holds every site's scheduled backups. */
export const SCHEDULED_BACKUPS_PAUSE: BackupPause = { name: 'Scheduled backups', key: 'backups' };

/** What only a site has: the default it follows, and the two things Settings has no switch for. */
export interface SiteFieldScope {
  /** Settings -> Backups' values, which the site's empty fields show. */
  defaults: { cron: string; onServer: number; remoteCount: number | null; keepDays: number; remoteKeepDays: number | null; beforeUpdates: BackupBeforeUpdates };
  /** Off: no scheduled backups for this site. */
  scheduleOn: boolean;
  onScheduleOn: (on: boolean) => void;
  /** Said in place of the schedule while it is off. */
  offNote?: ReactNode;
  /** Off: its backups are not copied to the remote destinations. */
  copied: boolean;
  onCopied: (copied: boolean) => void;
  app: SiteApp;
}

export function BackupSettingsFields({
  values,
  onChange,
  remoteColumn,
  remoteDestination,
  paused,
  timezone,
  site,
}: {
  values: BackupFieldValues;
  onChange: (patch: Partial<BackupFieldValues>) => void;
  /** Whether the remote copies' column shows: with a destination, or values there to see. */
  remoteColumn: boolean;
  /** Whether a destination copies backups: what keeping none on the server needs. */
  remoteDestination: boolean;
  /** The task on the Schedules page that holds this schedule paused, or null. */
  paused: BackupPause | null;
  timezone?: string;
  /** A site's own settings; left out, Settings -> Backups'. */
  site?: SiteFieldScope;
}) {
  const ids = useId();
  const d = site?.defaults;
  const copied = site?.copied ?? true;
  // What is in force, the site's own or the default's: what the notes speak of.
  const serverCount = values.onServer ?? d?.onServer ?? NaN;
  const remoteCount = values.remoteCount ?? d?.remoteCount ?? null;
  const noneHere = serverCount === 0;
  // With none on the server, the remote count also keeps the backups that are not copied.
  const notCopied = remoteCount === null ? null : remoteCount > 0 ? `the newest ${remoteCount}${site ? '' : ' of each site'}` : 'every one';
  const placeholder = (n: number | null | undefined) => (d === undefined ? undefined : n === null ? 'Same' : String(n));
  const scheduleOn = site?.scheduleOn ?? true;
  const ownCron = site !== undefined && values.cron.trim() !== '';

  return (
    <div className="max-w-xl space-y-4">
      {paused && scheduleOn && (
        <div className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900">
          {paused.name} are paused, so this schedule is not running.{' '}
          <Link className="font-medium underline" to={`/jobs/schedules#schedule-${paused.key}`}>
            Resume them on the Schedules page
          </Link>
          .
        </div>
      )}
      <CronField
        label="Schedule (cron)"
        value={values.cron}
        onChange={(cron) => onChange({ cron })}
        timezone={timezone}
        placeholder={d?.cron}
        header={
          site && (
            <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <Toggle checked={site.scheduleOn} onChange={site.onScheduleOn} label={<span className="font-medium">Schedule (cron)</span>} />
              {site.scheduleOn && ownCron && (
                <button type="button" className="text-xs text-neutral-500 underline hover:text-neutral-800" onClick={() => onChange({ cron: '' })}>
                  Use the default
                </button>
              )}
            </span>
          )
        }
        instead={scheduleOn ? undefined : <p className="text-sm text-neutral-600">{site?.offNote ?? 'Off: no scheduled backups for this site.'}</p>}
      />

      <div className="space-y-2">
        {/* One row per kind of backup, each kept one way: scheduled ones by a count, the ones taken
            when something happens to a site by days, the ones a person asked for until deleted. */}
        <div className={`grid items-center gap-x-3 gap-y-3 ${remoteColumn ? 'grid-cols-[minmax(0,1fr)_6rem_6rem]' : 'grid-cols-[minmax(0,1fr)_6rem]'}`}>
          {remoteColumn && (
            <>
              <span />
              <span className="text-xs font-medium text-neutral-500">On the server</span>
              {site ? (
                // On one line, past the column's edge if it has to: the switch starts where the column does.
                <span className="whitespace-nowrap">
                  <Toggle checked={site.copied} onChange={site.onCopied} label={<span className="text-xs font-medium text-neutral-500">Remote copies</span>} />
                </span>
              ) : (
                <span className="text-xs font-medium text-neutral-500">Remote copies</span>
              )}
            </>
          )}
          <KeepRow
            id={`${ids}-count`}
            kind={site ? 'Scheduled' : "Scheduled, and the panel's own"}
            rule={site ? 'Keep the newest' : 'Keep the newest, per site'}
            max={MAX_BACKUP_RETENTION}
            value={values.onServer}
            placeholder={placeholder(d?.onServer)}
            onChange={(onServer) => onChange({ onServer })}
            remoteMax={MAX_REMOTE_BACKUP_RETENTION}
            remote={remoteColumn ? values.remoteCount : undefined}
            remotePlaceholder={site ? placeholder(d?.remoteCount) : 'Same'}
            remoteOff={!copied}
            onRemote={(remoteCount) => onChange({ remoteCount })}
            own={site !== undefined}
          />
          <KeepRow
            id={`${ids}-days`}
            kind="Before an update or a restore, at a move or an import"
            rule="Delete after this many days"
            max={MAX_BACKUP_KEEP_DAYS}
            value={values.keepDays}
            placeholder={placeholder(d?.keepDays)}
            onChange={(keepDays) => onChange({ keepDays })}
            remoteMax={MAX_BACKUP_KEEP_DAYS}
            remote={remoteColumn ? values.remoteKeepDays : undefined}
            remotePlaceholder={site ? placeholder(d?.remoteKeepDays) : 'Same'}
            remoteOff={!copied}
            onRemote={(remoteKeepDays) => onChange({ remoteKeepDays })}
            own={site !== undefined}
          />
          <div>
            <div className="text-sm font-medium text-neutral-700">Manual and final</div>
          </div>
          <div className={`text-sm text-neutral-500 ${remoteColumn ? 'col-span-2' : ''}`}>Until you delete them</div>
        </div>
        {site && remoteColumn && !copied ? (
          // Its copies made before still go by the column, which shows what they keep.
          <p className="measure text-xs text-neutral-700">
            Remote copies off: this site&apos;s backups are not copied, and stay on its server. Copies made before are kept as
            shown.
          </p>
        ) : noneHere ? (
          <p className="measure text-xs text-neutral-700">
            {remoteDestination ? (
              <>
                None on the server: each backup leaves it once copied{site ? '' : ", but the panel's newest"}.
                {notCopied && ` Ones not copied stay: ${notCopied}.`}
              </>
            ) : (
              // The last destination went after 0 was saved: nothing is copied, so nothing leaves.
              <>No remote destination, so backups stay on the server{notCopied && `: ${notCopied}`}.</>
            )}
          </p>
        ) : null}
        <p className="measure text-xs text-neutral-500">
          0 days: never.{remoteColumn ? ' A remote 0 keeps every one.' : ''} {site ? "The site's" : "Each site's"} newest backup always stays.
        </p>
      </div>

      {(!site || site.app !== 'php') && (
        <div id={site ? undefined : 'before-updates'} className="border-t border-neutral-100 pt-4">
          <Field
            label="Back up before updates"
            hint={
              site?.app === 'container'
                ? 'Before a deploy.'
                : site
                  ? 'Before a plugin, theme or WordPress update. Schedules use their own switch.'
                  : "Before a plugin, theme or WordPress update, and a container app's deploy. Schedules use their own switch."
            }
            width="sm"
          >
            <select
              className={`${inputClass} max-w-56 ${site && values.beforeUpdates !== null ? 'border-amber-400 text-amber-800' : ''}`}
              value={values.beforeUpdates ?? (site ? '' : 'ask')}
              onChange={(e) => onChange({ beforeUpdates: e.target.value === '' ? null : (e.target.value as BackupBeforeUpdates) })}
            >
              {d && <option value="">Default ({BACKUP_BEFORE_UPDATES_LABELS[d.beforeUpdates]})</option>}
              {backupBeforeUpdatesValues.map((v) => (
                <option key={v} value={v}>
                  {BACKUP_BEFORE_UPDATES_LABELS[v]}
                </option>
              ))}
            </select>
          </Field>
        </div>
      )}
    </div>
  );
}

/**
 * One kind of backup, and how long it is kept: the server's value and, in the remote copies' column
 * (`remote` not undefined), the copies' own. Digits only, and an empty field is null: Settings' remote
 * "Same", or for a site (`own`) the default, whose value shows in grey. A number field would read a
 * mistyped value as empty, and save it as that while the field still showed the typo.
 */
function KeepRow({
  id,
  kind,
  rule,
  max,
  value,
  placeholder,
  onChange,
  remoteMax,
  remote,
  remotePlaceholder,
  remoteOff,
  onRemote,
  own,
}: {
  id: string;
  kind: string;
  rule: string;
  max: number;
  value: number | null;
  placeholder: string | undefined;
  onChange: (value: number | null) => void;
  remoteMax: number;
  remote: number | null | undefined;
  remotePlaceholder: string | undefined;
  /** A site whose backups are not copied: the copies made before still go by the column, shown but not changed here. */
  remoteOff: boolean;
  onRemote: (value: number | null) => void;
  /** A site's: a value of its own is in amber. */
  own: boolean;
}) {
  return (
    <>
      <label htmlFor={id}>
        <span className="block text-sm font-medium text-neutral-700">{kind}</span>
        <span className="block text-xs text-neutral-500">{rule}</span>
      </label>
      <CountInput id={id} value={value} placeholder={placeholder} max={max} onChange={onChange} own={own} />
      {remote !== undefined && (
        <CountInput
          label={`${kind}, remote copies`}
          value={remote}
          placeholder={remotePlaceholder}
          max={remoteMax}
          onChange={onRemote}
          own={own}
          disabled={remoteOff}
        />
      )}
    </>
  );
}

/** The field of a count or a number of days. One with an `id` is named by its <label>; the remote one by `label`. */
function CountInput({
  id,
  label,
  value,
  placeholder,
  max,
  onChange,
  own,
  disabled = false,
}: {
  id?: string;
  label?: string;
  value: number | null;
  placeholder: string | undefined;
  max: number;
  onChange: (value: number | null) => void;
  own: boolean;
  disabled?: boolean;
}) {
  return (
    <input
      id={id}
      aria-label={label}
      className={`${inputClass} ${own && value !== null && !disabled ? 'border-amber-400 text-amber-800' : ''}`}
      inputMode="numeric"
      placeholder={placeholder}
      disabled={disabled}
      value={value === null || Number.isNaN(value) ? '' : value}
      onChange={(e) => {
        const typed = e.target.value.trim();
        if (typed === '') onChange(null);
        else if (/^\d+$/.test(typed)) onChange(Math.min(Number(typed), max));
      }}
    />
  );
}
