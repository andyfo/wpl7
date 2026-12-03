import { describe, expect, it } from 'vitest';
import type { MetaDto } from '../../shared/types.js';
import { EXPIRING_BACKUP_TYPES } from '../../shared/schemas.js';
import { bodyOf, problemOf, remoteCopiesText, type SiteBackupDraft } from '../../web/src/lib/siteBackupSettings.js';

/**
 * A site's backup settings sheet: Save sends what changed and nothing else, and says what the panel
 * would refuse before it is asked.
 */

const stored: SiteBackupDraft = {
  scheduleOn: true,
  cron: '',
  onServer: null,
  copied: true,
  remoteCount: null,
  keepDays: null,
  remoteKeepDays: null,
  beforeUpdates: null,
};

const meta = (over: Partial<MetaDto> = {}) =>
  ({ timezone: 'UTC', backupRetention: 10, remoteBackupRetention: null, offsiteCopyTypes: ['scheduled', 'manual', 'final'], ...over }) as MetaDto;

describe('bodyOf: what Save sends', () => {
  it('sends nothing for a form as stored, and only the fields that changed', () => {
    expect(bodyOf(stored, stored)).toEqual({});
    expect(bodyOf({ ...stored, onServer: 3, remoteKeepDays: 90, beforeUpdates: 'always' }, stored)).toEqual({
      onServer: 3,
      remoteKeepDays: 90,
      beforeUpdates: 'always',
    });
    // Emptied again: back on the default, sent as null.
    expect(bodyOf({ ...stored, keepDays: null }, { ...stored, keepDays: 14 })).toEqual({ keepDays: null });
  });

  it('sends a schedule of its own, null for the default, and off without touching the one kept for later', () => {
    expect(bodyOf({ ...stored, cron: ' 0 5 * * * ' }, stored)).toEqual({ schedule: '0 5 * * *' });
    expect(bodyOf({ ...stored, cron: '' }, { ...stored, cron: '0 5 * * *' })).toEqual({ schedule: null });
    expect(bodyOf({ ...stored, scheduleOn: false, cron: '0 5 * * *' }, { ...stored, cron: '0 5 * * *' })).toEqual({ schedule: 'off' });
    // On again: its own schedule, which off kept, or the default's.
    const off = { ...stored, scheduleOn: false, cron: '0 5 * * *' };
    expect(bodyOf({ ...off, scheduleOn: true }, off)).toEqual({ schedule: '0 5 * * *' });
    expect(bodyOf({ ...stored }, { ...stored, scheduleOn: false })).toEqual({ schedule: null });
  });

  it("sends 'none' for remote copies off, and its count when they are on again", () => {
    // What was typed into the remote column before it was switched off is not sent: it would apply
    // to the copies made before, which the sheet then shows but does not let change.
    expect(bodyOf({ ...stored, copied: false, remoteCount: 7, remoteKeepDays: 7 }, stored)).toEqual({ remoteCopies: 'none' });
    const notCopied = { ...stored, copied: false, remoteCount: 5 };
    expect(bodyOf({ ...notCopied, copied: true }, notCopied)).toEqual({ remoteCopies: 5 });
    expect(bodyOf({ ...stored, remoteCount: 30 }, stored)).toEqual({ remoteCopies: 30 });
  });
});

describe('problemOf: what the sheet refuses before Save', () => {
  it('refuses a schedule the panel would not run', () => {
    expect(problemOf({ ...stored, cron: '* * * * *' }, stored, meta())).toMatch(/at most every 5 minutes/);
    expect(problemOf({ ...stored, cron: '0 25 * * *' }, stored, meta())).toBe('Fix the schedule first.');
    // Off, its schedule is not run, so not asked.
    expect(problemOf({ ...stored, scheduleOn: false, cron: '* * * * *' }, stored, meta())).toBeNull();
  });

  it('refuses none on the server without its copies, a destination for them and a number of them', () => {
    expect(problemOf({ ...stored, onServer: 0, remoteCount: 5 }, stored, meta())).toBeNull();
    expect(problemOf({ ...stored, onServer: 0, copied: false }, stored, meta())).toMatch(/keep at least 1 on the server/);
    expect(problemOf({ ...stored, onServer: 0, remoteCount: 5 }, stored, meta({ offsiteCopyTypes: ['manual'] }))).toMatch(/remote destination that copies scheduled/);
    // Settings' remote count is "as on the server", which would be none too; Settings' number will do.
    expect(problemOf({ ...stored, onServer: 0 }, stored, meta())).toMatch(/how many to keep remotely/);
    expect(problemOf({ ...stored, onServer: 0 }, stored, meta({ remoteBackupRetention: 5 }))).toBeNull();
    // Settings' 0 is the site's too, while it has no count of its own.
    expect(problemOf({ ...stored, copied: false }, stored, meta({ backupRetention: 0, remoteBackupRetention: 5 }))).toMatch(/at least 1/);
  });

  it('asks the counts only when the ones in force change: a destination removed since blocks no other change', () => {
    const short = { ...stored, onServer: 0, remoteCount: 5 };
    expect(problemOf({ ...short, keepDays: 3 }, short, meta({ offsiteCopyTypes: [] }))).toBeNull();
    // Its own 0 and 5 emptied to follow Settings' same 0 and 5: nothing in force changes.
    const settings = meta({ offsiteCopyTypes: [], backupRetention: 0, remoteBackupRetention: 5 });
    expect(problemOf({ ...short, onServer: null, remoteCount: null }, short, settings)).toBeNull();
    expect(problemOf({ ...short, remoteCount: 6 }, short, settings)).toMatch(/remote destination that copies scheduled/);
  });
});

describe("remoteCopiesText: what a site's Backups tab says of the remote copies", () => {
  const coverage = (pruned: string[], provider: string[]) =>
    ({ offsitePrunedCopyTypes: pruned, offsiteProviderCopyTypes: provider }) as Pick<MetaDto, 'offsitePrunedCopyTypes' | 'offsiteProviderCopyTypes'>;

  it("promises the panel's rule only for the copies it prunes", () => {
    // Pre-update backups at a destination the panel prunes, pre-restore ones only at one whose
    // provider keeps its own: "kept" holds for the first alone.
    expect(remoteCopiesText(EXPIRING_BACKUP_TYPES, coverage(['scheduled', 'pre_update'], ['pre_restore']), 'remote copies kept')).toEqual({
      text: "remote copies kept, or by a provider's rules",
      byPanel: true,
    });
    // The same kind at both: its copies at the provider's go by its rules.
    expect(remoteCopiesText(['scheduled'], coverage(['scheduled'], ['scheduled']), 'newest 30 remotely')?.text).toBe("newest 30 remotely, or by a provider's rules");
    expect(remoteCopiesText(EXPIRING_BACKUP_TYPES, coverage(['pre_update', 'move'], []), 'remote copies after 90 days')).toEqual({
      text: 'remote copies after 90 days',
      byPanel: true,
    });
  });

  it("says a provider's rules where only such a destination copies them, and nothing where none does", () => {
    expect(remoteCopiesText(['scheduled'], coverage(['manual'], ['scheduled']), 'newest 30 remotely')).toEqual({
      text: "remotely by each provider's rules",
      byPanel: false,
    });
    expect(remoteCopiesText(EXPIRING_BACKUP_TYPES, coverage(['scheduled', 'manual'], ['final']), 'remote copies kept')).toBeNull();
  });
});
