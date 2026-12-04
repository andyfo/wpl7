import { describe, expect, it, vi } from 'vitest';
import { Cron } from 'croner';
import { eq } from 'drizzle-orm';
import { jobs, sites } from '../../src/db/schema.js';
import { Schedulers } from '../../src/jobs/schedulers.js';
import { describeCron } from '../../shared/cron.js';
import { makeApp, makeWorld, type TestWorld } from '../helpers.js';

async function authedApp() {
  const world = await makeWorld();
  const { app } = await makeApp(world);
  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: 'admin', password: 'correct-horse-battery' },
  });
  const c = login.cookies.find((x) => x.name === 'panel.sid')!;
  return { app, world, headers: { cookie: `${c.name}=${c.value}`, 'x-csrf': '1' } };
}

function addRunningSite(w: TestWorld, slug: string): number {
  const now = Date.now();
  return w.db
    .insert(sites)
    .values({
      slug,
      title: slug,
      domains: JSON.stringify([`${slug}.test`]),
      phpVersion: '8.3',
      status: 'running',
      dbName: slug,
      dbUser: slug,
      dbPassword: 'x',
      containerName: `wp-${slug}`,
      createdAt: now,
      updatedAt: now,
    })
    .returning()
    .get().id;
}

const scheduledFor = (w: TestWorld, slug: string) =>
  w.db.select().from(jobs).where(eq(jobs.siteSlug, slug)).all().filter((j) => j.type === 'backup.create');

/** Fire the backup cron once, without waiting for 3am: what its timer does when it goes off. */
async function runBackupCron(w: TestWorld): Promise<void> {
  await w.deps.schedulers.run('backups', 'timer');
}

describe('per-site backup schedule', () => {
  it('skips sites with backups switched off, and keeps backing up the rest', async () => {
    const w = await makeWorld();
    addRunningSite(w, 'keeper');
    addRunningSite(w, 'opted-out');
    w.deps.sites.setBackupSettings('opted-out', { schedule: 'off' });

    await runBackupCron(w);

    expect(scheduledFor(w, 'keeper')).toHaveLength(1);
    expect(scheduledFor(w, 'opted-out')).toHaveLength(0);
  });

  it('still takes a backup on demand for a site that is out of the schedule', async () => {
    const { app, world: w, headers } = await authedApp();
    addRunningSite(w, 'opted-out');
    w.deps.sites.setBackupSettings('opted-out', { schedule: 'off' });

    // Switching the schedule off is about the scheduled run, not about refusing to protect
    // the site: the manual button, the pre-restore copy and the final backup on delete are
    // exactly the ones that exist to catch a mistake in progress.
    const res = await app.inject({ method: 'POST', url: '/api/sites/opted-out/backups', headers, payload: {} });
    expect(res.statusCode).toBe(202);
    expect(scheduledFor(w, 'opted-out')).toHaveLength(1);
    await app.close();
  });

  it('is on for new sites, and the API round-trips both ways', async () => {
    const { app, world: w, headers } = await authedApp();
    addRunningSite(w, 'acme');

    expect((await w.deps.sites.detail('acme')).backupsEnabled).toBe(true);

    const off = await app.inject({
      method: 'PUT',
      url: '/api/sites/acme/backups-enabled',
      headers,
      payload: { enabled: false },
    });
    expect(off.statusCode).toBe(200);
    // The response is the fresh site detail, so the UI does not need a second round trip.
    expect(off.json().backupsEnabled).toBe(false);

    const on = await app.inject({
      method: 'PUT',
      url: '/api/sites/acme/backups-enabled',
      headers,
      payload: { enabled: true },
    });
    expect(on.json().backupsEnabled).toBe(true);
    await app.close();
  });

  it('404s for an unknown site rather than silently doing nothing', async () => {
    const { app, headers } = await authedApp();
    const res = await app.inject({
      method: 'PUT',
      url: '/api/sites/nope/backups-enabled',
      headers,
      payload: { enabled: false },
    });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  /**
   * The schedule is an operator-editable cron expression, so the site page describes it
   * instead of calling it "nightly" - which it only is by default.
   */
  it('publishes the backup schedule so the site page can name it rather than guess', async () => {
    const { app, world: w, headers } = await authedApp();

    const meta = await app.inject({ method: 'GET', url: '/api/meta', headers });
    expect(meta.json().backupCron).toBe(w.deps.settings.get('backupCron'));
    expect(describeCron(meta.json().backupCron)).toBe('At 03:00, every day.');

    // Move it to twice a week and the published value follows, so the page's wording does.
    await app.inject({ method: 'PUT', url: '/api/settings', headers, payload: { backupCron: '30 2 * * 1,4' } });
    const after = await app.inject({ method: 'GET', url: '/api/meta', headers });
    expect(after.json().backupCron).toBe('30 2 * * 1,4');
    expect(describeCron(after.json().backupCron)).toBe('At 02:30 on Mondays and Thursdays.');
    await app.close();
  });

  it('runs the schedule the operator set, not a nightly one', async () => {
    const w = await makeWorld();
    addRunningSite(w, 'acme');
    w.deps.settings.set('backupCron', '0 * * * *'); // hourly

    const schedulers = new Schedulers(w.core, w.worker);
    schedulers.scheduleBackups(w.deps.settings.get('backupCron'));
    const { cadence } = schedulers.get('backups');
    expect(cadence.cron).toBe('0 * * * *');
    const [a, b] = new Cron(cadence.cron!, { paused: true }).nextRuns(2);
    expect(b!.getTime() - a!.getTime()).toBe(3600_000);
    schedulers.stop();
  });
});

describe("a site's own backup schedule", () => {
  it('backs a site up on its own schedule, not on the one in Settings, and never with its schedule off', async () => {
    const w = await makeWorld();
    addRunningSite(w, 'nightly');
    addRunningSite(w, 'hourly');
    addRunningSite(w, 'never');
    w.deps.sites.setBackupSettings('hourly', { schedule: '0 * * * *' });
    w.deps.sites.setBackupSettings('never', { schedule: 'off' });
    const sched = w.deps.schedulers;
    const panelSnapshots = () => w.db.select().from(jobs).where(eq(jobs.type, 'panel.snapshot')).all();

    // The schedule in Settings fires: the sites that follow it, then the panel's snapshot.
    await runBackupCron(w);
    expect(scheduledFor(w, 'nightly')).toHaveLength(1);
    expect(scheduledFor(w, 'hourly')).toHaveLength(0);
    expect(scheduledFor(w, 'never')).toHaveLength(0);
    expect(panelSnapshots()).toHaveLength(1);
    w.db.delete(jobs).run();

    // Every minute the sites' own schedules are looked at: what fell due since the last look. The
    // next top of the hour, whatever the time now: the first look, up to 30 s before it, has none.
    const hour = new Date();
    hour.setMinutes(60, 0, 0);
    const top = hour.getTime();
    await sched.lookAtOwnBackupSchedules(top - 30_000);
    expect(scheduledFor(w, 'hourly')).toHaveLength(0);
    await sched.lookAtOwnBackupSchedules(top + 30_000);
    expect(scheduledFor(w, 'hourly')).toHaveLength(1);
    expect(scheduledFor(w, 'nightly')).toHaveLength(0);
    expect(panelSnapshots()).toHaveLength(0);
    w.db.delete(jobs).run();

    // Paused - Scheduled backups, or Sites' own backup schedules - the looks go on and take nothing;
    // resumed, nothing that fell due meanwhile is caught up.
    for (const key of ['backups', 'site-backups']) {
      const at = top + (key === 'backups' ? 1 : 2) * 3600_000;
      sched.update(key, { enabled: false });
      await sched.lookAtOwnBackupSchedules(at + 30_000);
      sched.update(key, { enabled: true });
      await sched.lookAtOwnBackupSchedules(at + 60_000);
      expect(scheduledFor(w, 'hourly'), key).toHaveLength(0);
    }

    // Run now on Scheduled backups takes every site whose schedule is not off, whatever its
    // schedule, and the panel; on Sites' own backup schedules, the sites with one.
    await sched.runNow('backups', 'full');
    expect(scheduledFor(w, 'nightly')).toHaveLength(1);
    expect(scheduledFor(w, 'hourly')).toHaveLength(1);
    expect(scheduledFor(w, 'never')).toHaveLength(0);
    expect(panelSnapshots()).toHaveLength(1);
    w.db.delete(jobs).run();
    await sched.runNow('site-backups', 'full');
    expect(scheduledFor(w, 'hourly')).toHaveLength(1);
    expect(scheduledFor(w, 'nightly')).toHaveLength(0);
    // Its runs are its own on the Schedules page: the run in Settings keeps what it reported.
    expect(sched.get('site-backups').lastResult).toMatchObject({ jobs: 1 });
  });

  it('takes the sites on Run now while Scheduled backups is paused, and records a run that queued nothing as skipped', async () => {
    const w = await makeWorld();
    const sched = w.deps.schedulers;
    // No site has a schedule of its own: Run now says so.
    await sched.runNow('site-backups', 'full');
    expect(sched.get('site-backups').lastResult).toMatchObject({ jobs: 0, message: 'No site has a backup schedule of its own.' });

    addRunningSite(w, 'hourly');
    w.deps.sites.setBackupSettings('hourly', { schedule: '0 * * * *' });
    // The pause holds the timer, not Run now: as on any paused task.
    sched.update('backups', { enabled: false });
    await sched.runNow('site-backups', 'full');
    expect(scheduledFor(w, 'hourly')).toHaveLength(1);
    expect(sched.get('site-backups').lastOutcome).toBe('ok');
    // Again, while that backup still waits: nothing queued, and the run says it was skipped.
    await sched.runNow('site-backups', 'full');
    expect(scheduledFor(w, 'hourly')).toHaveLength(1);
    expect(sched.get('site-backups')).toMatchObject({ lastOutcome: 'skipped', lastResult: { jobs: 0, skipped: [{ siteSlug: 'hourly' }] } });
    // Scheduled backups too, once its sites and the panel's snapshot were all skipped.
    sched.update('backups', { enabled: true });
    w.deps.sites.setBackupSettings('hourly', { schedule: null });
    const enqueue = w.worker.enqueue.bind(w.worker);
    const busy = vi.spyOn(w.worker, 'enqueue').mockImplementation((type, ...rest) => {
      if (type === 'panel.snapshot') throw new Error('server 1 is busy');
      return enqueue(type, ...rest);
    });
    try {
      await sched.runNow('backups', 'full');
    } finally {
      busy.mockRestore();
    }
    expect(sched.get('backups')).toMatchObject({ lastOutcome: 'skipped', lastResult: { jobs: 0 } });
  });

  it("says on the Schedules page how many sites have their own schedule, and when the soonest runs", async () => {
    const w = await makeWorld();
    addRunningSite(w, 'nightly');
    addRunningSite(w, 'hourly');
    w.deps.settings.set('backupCron', '0 3 * * *');
    w.deps.sites.setBackupSettings('hourly', { schedule: '0 * * * *' });
    const schedulers = new Schedulers(w.core, w.worker);
    // Armed, as a next run is only given then, with nothing run meanwhile.
    vi.spyOn(schedulers, 'run').mockResolvedValue(null);
    vi.spyOn(schedulers, 'runDueCustom').mockResolvedValue();
    try {
      schedulers.scheduleBackups('0 3 * * *');
      schedulers.start();
      expect(schedulers.get('backups').cadence.text).toBe('At 03:00, every day.');
      const own = schedulers.get('site-backups');
      expect(own.cadence.text).toBe('1 site, each on its own schedule');
      expect(own.nextRunAt).toBe(new Cron('0 * * * *', { paused: true }).nextRun()!.getTime());
    } finally {
      schedulers.stop();
      vi.restoreAllMocks();
    }
  });
});
