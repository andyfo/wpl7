// @docs backups/overview
/**
 * A site's backup settings sheet, the part with no screen: the form as the site stands, what Save
 * sends, and what it refuses before the panel would. components/backups/SiteBackupSettings.tsx is
 * the sheet.
 */
import type { BackupType, SiteBackupSettingsBody } from '../../../shared/schemas';
import type { MetaDto, SiteDetail } from '../../../shared/types';
import type { BackupFieldValues } from '../components/backups/BackupSettingsFields';
import { cronPatternError } from './cron';
import { cronScheduleProblem } from './schedules';

/** The sheet's form: Settings -> Backups' fields, and the site's two switches. */
export interface SiteBackupDraft extends BackupFieldValues {
  scheduleOn: boolean;
  copied: boolean;
}

export const draftOf = (s: SiteDetail): SiteBackupDraft => ({
  scheduleOn: s.backupsEnabled,
  cron: s.backupCron ?? '',
  onServer: s.backupRetention,
  copied: s.offsiteEnabled,
  remoteCount: s.remoteBackupRetention,
  keepDays: s.backupKeepDays,
  remoteKeepDays: s.remoteBackupKeepDays,
  beforeUpdates: s.backupBeforeUpdates,
});

/**
 * What Save sends: the fields the form changes from what is stored, and nothing else, so a setting
 * changed elsewhere meanwhile is not put back. Off keeps the site's own schedule, and not copied its
 * remote values, for when they are on again (SitesService.setBackupSettings): what was typed into
 * them before they were switched off is not sent.
 */
export function bodyOf(draft: SiteBackupDraft, saved: SiteBackupDraft): SiteBackupSettingsBody {
  const body: SiteBackupSettingsBody = {};
  const cron = draft.cron.trim() || null;
  if (!draft.scheduleOn) {
    if (saved.scheduleOn) body.schedule = 'off';
  } else if (!saved.scheduleOn || cron !== (saved.cron.trim() || null)) {
    body.schedule = cron;
  }
  if (draft.onServer !== saved.onServer) body.onServer = draft.onServer;
  if (!draft.copied) {
    if (saved.copied) body.remoteCopies = 'none';
  } else {
    if (!saved.copied || draft.remoteCount !== saved.remoteCount) body.remoteCopies = draft.remoteCount;
    if (draft.remoteKeepDays !== saved.remoteKeepDays) body.remoteKeepDays = draft.remoteKeepDays;
  }
  if (draft.keepDays !== saved.keepDays) body.keepDays = draft.keepDays;
  if (draft.beforeUpdates !== saved.beforeUpdates) body.beforeUpdates = draft.beforeUpdates;
  return body;
}

/** The counts a site goes by, its own or Settings', as services/backupPolicy.ts resolveCounts has them. */
function countsOf(d: SiteBackupDraft, meta: MetaDto) {
  const server = d.onServer ?? meta.backupRetention;
  const remote = d.remoteCount ?? meta.remoteBackupRetention;
  return { server, remote: remote ?? server, remoteIsServers: remote === null, copied: d.copied };
}

/**
 * Why the form cannot be saved as it is, or null: what the panel would refuse, said before Save. The
 * counts are asked only when the ones in force change, as the panel asks them
 * (backupPolicy.changeProblem): a destination removed since blocks no other change.
 */
export function problemOf(draft: SiteBackupDraft, saved: SiteBackupDraft, meta: MetaDto | undefined): string | null {
  const cron = draft.cron.trim();
  if (draft.scheduleOn && cron !== '') {
    const problem = cronScheduleProblem(cron, meta?.timezone);
    // The schedule's box says what croner refuses; what croner takes but a schedule may not have is said here.
    if (problem) return cronPatternError(cron, meta?.timezone) === null ? problem : 'Fix the schedule first.';
  }
  if (!meta) return null;
  const before = countsOf(saved, meta);
  const after = countsOf(draft, meta);
  if (JSON.stringify(before) === JSON.stringify(after) || after.server !== 0) return null;
  if (!after.copied) return 'With remote copies off, keep at least 1 on the server.';
  if (!meta.offsiteCopyTypes.includes('scheduled')) return 'None on the server needs a remote destination that copies scheduled backups.';
  if (after.remoteIsServers) return 'With none on the server, enter how many to keep remotely.';
  return null;
}

/**
 * How a site's Backups tab says the remote copies of some kinds of backup are kept. `panel` is the
 * panel's rule ("newest 30 remotely"), which holds only for the copies at a destination the panel
 * prunes: where a destination whose provider keeps its own copies some of these kinds too, the text
 * says that as well, rather than promise the rule for every copy. Null where no destination copies
 * them. `byPanel`: the panel's rule is part of it, so a value of the site's own shows there.
 */
export function remoteCopiesText(
  kinds: readonly BackupType[],
  meta: Pick<MetaDto, 'offsitePrunedCopyTypes' | 'offsiteProviderCopyTypes'>,
  panel: string,
): { text: string; byPanel: boolean } | null {
  const byPanel = kinds.some((kind) => meta.offsitePrunedCopyTypes.includes(kind));
  const byProvider = kinds.some((kind) => meta.offsiteProviderCopyTypes.includes(kind));
  if (!byPanel) return byProvider ? { text: "remotely by each provider's rules", byPanel } : null;
  return { text: byProvider ? `${panel}, or by a provider's rules` : panel, byPanel };
}
