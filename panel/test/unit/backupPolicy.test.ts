/**
 * A site's backup counts: its own values where it has them, Settings' for the rest, and "as on the
 * server" for remote copies meaning this site's count on the server.
 */
import { describe, expect, it } from 'vitest';
import { countsProblem, resolveCounts } from '../../src/services/backupPolicy.js';

const own = (backupRetention: number | null, remoteBackupRetention: number | null, offsiteEnabled = 1) => ({
  backupRetention,
  remoteBackupRetention,
  offsiteEnabled,
});

describe('backup counts', () => {
  it("takes a site's own values over Settings', and Settings' where it has none", () => {
    expect(resolveCounts({ server: 5, remote: 30 }, own(null, null))).toEqual({ server: 5, remote: 30, remoteIsServers: false, copied: true });
    expect(resolveCounts({ server: 5, remote: 30 }, own(2, 7))).toEqual({ server: 2, remote: 7, remoteIsServers: false, copied: true });
    // A deleted site's backups, and the panel's, have no site: Settings' alone.
    expect(resolveCounts({ server: 5, remote: null }, null)).toEqual({ server: 5, remote: 5, remoteIsServers: true, copied: true });
  });

  it("reads remote copies left as on the server as the site's own count on the server", () => {
    expect(resolveCounts({ server: 5, remote: null }, own(12, null))).toEqual({ server: 12, remote: 12, remoteIsServers: true, copied: true });
    expect(resolveCounts({ server: 5, remote: 30 }, own(12, null))).toMatchObject({ remote: 30, remoteIsServers: false });
  });

  it('refuses none on the server where the backups would be kept nowhere', () => {
    const problem = (server: number | null, remote: number | null, copied = 1, destinations = true) =>
      countsProblem(resolveCounts({ server: 10, remote: null }, own(server, remote, copied)), destinations);
    expect(problem(3, null)).toBeNull();
    expect(problem(0, 5)).toBeNull();
    expect(problem(0, 0)).toBeNull(); // every one, remotely
    expect(problem(0, 5, 0)).toMatch(/not copied/);
    expect(problem(0, null)).toMatch(/need a number/);
    expect(problem(0, 5, 1, false)).toMatch(/remote destination/);
    // Not copied, with a count on the server: they stay there.
    expect(problem(3, null, 0)).toBeNull();
  });
});
