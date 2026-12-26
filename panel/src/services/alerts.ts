// @docs panel/settings, plugins/updates, sites/external, sites/php-updates
import { and, eq, inArray } from 'drizzle-orm';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import { alertStates, moveCleanups, siteConnections, sites, vulnNotices, type AlertStateRow, type SiteConnectionRow, type SiteRow } from '../db/schema.js';
import { panelUrl } from '../lib/panelUrl.js';
import { formatBytes } from '../../shared/bytes.js';
import { shutOut } from '../../shared/servers.js';
import type { SettingsService } from './settings.js';
import type { Logger } from './index.js';
import type { VulnFinding, WpInventoryService } from './wpInventory.js';
import type { PhpAdvisory, PhpNotice } from './phpUpstream.js';
import { phpVersions, phpWhen, severityCounts } from '../../shared/php.js';
import type { Hooks } from '../modules/hooks.js';

/**
 * Emails about sites, to the alert address in Settings (MailService.notifyOperator): a site that
 * stopped answering and came back, a new vulnerability, a backup that failed, and for sites
 * hosted elsewhere a plugin that stopped answering and a certificate about to expire. Each kind
 * has a switch in Settings → Monitoring. A server running out of disk and PHP's security releases
 * have none: those are always sent. Without an address they are only logged.
 *
 * What was said is kept in the database (`alert_states`, `vuln_notices`), so a restart neither
 * repeats an alert nor misses a recovery. An alert the relay did not take is tried again, at most
 * every RETRY_MS, for as long as it is due; and one never delivered still gets its recovery email,
 * which says how long the trouble lasted.
 */

/** Failed probes in a row before a site counts as down: three minutes at the default interval. */
export const DOWN_AFTER = 3;
/** Hourly checks of WPL7 Connect that failed in a row before it counts as unreachable. */
export const CONNECTOR_AFTER = 3;
/** A certificate this close to expiring is worth an email; one renewed beyond RENEWED is fine again. */
const CERT_WARN_MS = 7 * 24 * 3600_000;
const CERT_RENEWED_MS = 14 * 24 * 3600_000;
/** At most one failed-backup email per site in this long. */
const BACKUP_QUIET_MS = 24 * 3600_000;
/** A server with less than this share of its disk free is running out of space... */
export const DISK_LOW = 0.1;
/** ...until it has this much free again, so a disk hovering at the line sends one email, not one a minute. */
export const DISK_OK = 0.15;
/** Readings in a row below DISK_LOW before it counts: one odd reading is not worth an email. */
export const DISK_LOW_AFTER = 2;
/** An added server that has not answered for this long is worth an email, and its answering again too. */
export const SERVER_DOWN_MS = 10 * 60_000;
/** Raw errors in an email are cut here. */
const MAX_ERROR = 500;
/** An alert the relay did not take is tried again this long after. */
export const RETRY_MS = 10 * 60_000;

export interface AlertDeps {
  db: Db;
  config: Config;
  settings: SettingsService;
  mail: { notifyOperator(subject: string, body: string): Promise<boolean> };
  wpInventory: Pick<WpInventoryService, 'findings'>;
  log: Logger;
  /** The modules hear when a site goes down and comes back (src/modules/hooks.ts). */
  hooks?: Pick<Hooks, 'emit'>;
}

/** What an alert state keeps besides its kind's own facts. */
interface Delivery {
  /** The alert was said: sent, logged for want of an address, or not to be sent (its switch is off). */
  raised?: boolean;
  /** When the relay last did not take it: tried again RETRY_MS later. */
  triedAt?: number;
}

interface DownDetail extends Delivery {
  fails: number;
  status?: number | null;
  error?: string | null;
}

interface ServerDownDetail extends Delivery {
  error?: string | null;
}

interface DiskDetail extends Delivery {
  /** Readings in a row below DISK_LOW. */
  lows: number;
}

/**
 * `sent`: the relay took it. `logged`: no alert address is set, so the log is where it went, and
 * there is nothing to try again. `failed`: the relay did not take it.
 */
type Outcome = 'sent' | 'logged' | 'failed';

const parse = <T extends object>(raw: string | null | undefined): Partial<T> => {
  if (!raw) return {};
  try {
    const value = JSON.parse(raw) as unknown;
    return value && typeof value === 'object' ? (value as Partial<T>) : {};
  } catch {
    return {};
  }
};

const clip = (text: string) => (text.length > MAX_ERROR ? `${text.slice(0, MAX_ERROR)}…` : text);

const utc = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

/** "12 min", "3 h 5 min", "2 days" */
export function duration(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return min % 60 ? `${h} h ${min % 60} min` : `${h} h`;
  return `${Math.round(h / 24)} days`;
}

export class AlertService {
  constructor(private readonly s: AlertDeps) {}

  private enabled(key: 'alertsSiteDown' | 'alertsVulnerabilities' | 'alertsBackups' | 'alertsConnector' | 'alertsDeployFailed'): boolean {
    return this.s.settings.get(key) !== false;
  }

  private state(key: string): AlertStateRow | undefined {
    return this.s.db.select().from(alertStates).where(eq(alertStates.key, key)).get();
  }

  private put(row: typeof alertStates.$inferInsert): void {
    this.s.db.insert(alertStates).values(row).onConflictDoUpdate({ target: alertStates.key, set: row }).run();
  }

  private drop(key: string): void {
    this.s.db.delete(alertStates).where(eq(alertStates.key, key)).run();
  }

  /** Where a site's page is, for the last line of an email. */
  private pageOf(site: SiteRow): string {
    const base = panelUrl(this.s.config);
    return base ? `${base}/sites/${site.slug}` : `Sites → ${site.slug}`;
  }

  /** The address a person knows the site by. */
  private addressOf(site: SiteRow): string {
    if (site.kind === 'external') {
      const home = this.s.db.select({ home: siteConnections.homeUrl }).from(siteConnections).where(eq(siteConnections.siteId, site.id)).get()?.home;
      if (home) return home;
    }
    return (JSON.parse(site.domains) as string[])[0] ?? site.slug;
  }

  private async send(subject: string, lines: string[]): Promise<Outcome> {
    if (!(this.s.settings.get('alertEmail') ?? '').trim()) {
      this.s.log.warn(`Alert not emailed (no alert address configured in Settings): ${subject}`);
      return 'logged';
    }
    try {
      return (await this.s.mail.notifyOperator(subject, lines.join('\n'))) ? 'sent' : 'failed';
    } catch (err) {
      this.s.log.warn(`Alert not sent (${subject}): ${err instanceof Error ? err.message : String(err)}`);
      return 'failed';
    }
  }

  /**
   * An alert that is due and not said yet, said now if its switch is on and the last try is
   * RETRY_MS old: `next` and the `notifiedAt` to keep come back changed to match.
   */
  private async deliver<D extends Delivery>(
    next: D,
    notifiedAt: number | null,
    on: boolean,
    message: () => [string, string[]],
  ): Promise<{ next: D; notifiedAt: number | null }> {
    if (next.raised) return { next, notifiedAt };
    const now = Date.now();
    if (!on) return { next: { ...next, raised: true, triedAt: undefined }, notifiedAt };
    if (next.triedAt !== undefined && now - next.triedAt < RETRY_MS) return { next, notifiedAt };
    const [subject, lines] = message();
    const outcome = await this.send(subject, lines);
    if (outcome === 'failed') return { next: { ...next, triedAt: now }, notifiedAt };
    return { next: { ...next, raised: true, triedAt: undefined }, notifiedAt: outcome === 'sent' ? now : notifiedAt };
  }

  /** Whether trouble that is over gets its recovery email: it was emailed, or it was due and never got through. */
  private recoveryDue(row: AlertStateRow, detail: Delivery): boolean {
    return row.notifiedAt !== null || !detail.raised;
  }

  /**
   * An alert of a module's own (src/modules), under a key it chose (`<module>:<what>:<site id>`):
   * emailed once while it stands, tried again like the core's when the relay did not take it.
   * `on`: the module's own switch for this kind; off still marks it said, so turning the switch
   * on later does not send an old one.
   */
  async raise(key: string, siteId: number | null, on: boolean, message: () => [string, string[]]): Promise<void> {
    const row = this.state(key);
    const detail = parse<Delivery>(row?.detail);
    const since = row?.since ?? Date.now();
    // It stands before its email goes, so one that is ended while that is on its way does not come back.
    if (!row) this.put({ key, siteId, since, notifiedAt: null, detail: JSON.stringify(detail) });
    const { next, notifiedAt } = await this.deliver(detail, row?.notifiedAt ?? null, on, message);
    if (this.state(key)?.since !== since) return;
    this.put({ key, siteId, since, notifiedAt, detail: JSON.stringify(next) });
  }

  /** The alert under `key` is over: its recovery email goes when the alert itself was said. Returns whether one stood. */
  async clear(key: string, on: boolean, message?: (since: number) => [string, string[]]): Promise<boolean> {
    const row = this.state(key);
    if (!row) return false;
    this.drop(key);
    const detail = parse<Delivery>(row.detail);
    if (message && on && detail.raised && row.notifiedAt !== null) {
      const [subject, lines] = message(row.since);
      await this.send(subject, lines);
    }
    return true;
  }

  /** Whether an alert stands under `key`, and since when. */
  standing(key: string): { since: number; notifiedAt: number | null } | null {
    const row = this.state(key);
    return row ? { since: row.since, notifiedAt: row.notifiedAt } : null;
  }

  /**
   * One uptime probe of a site, hosted or not, that actually ran. Down after DOWN_AFTER failures
   * in a row; back up at the first good answer once that was due.
   */
  async probed(site: SiteRow, reading: { ok: boolean; status: number | null; error?: string | null }): Promise<void> {
    const key = `down:${site.id}`;
    const row = this.state(key);
    const detail = { fails: 0, ...parse<DownDetail>(row?.detail) } as DownDetail;
    if (reading.ok) {
      if (!row) return;
      this.drop(key);
      if (detail.fails >= DOWN_AFTER) this.s.hooks?.emit('site.up', { siteId: site.id, slug: site.slug, downSince: row.since });
      if (detail.fails >= DOWN_AFTER && this.recoveryDue(row, detail) && this.enabled('alertsSiteDown')) {
        await this.send(`${site.title} is back up`, [
          `${this.addressOf(site)} answers again. It was down for ${duration(Date.now() - row.since)}, from ${utc(row.since)}.`,
          '',
          this.pageOf(site),
        ]);
      }
      return;
    }
    const now = Date.now();
    let next: DownDetail = { ...detail, fails: detail.fails + 1, status: reading.status, error: reading.error ?? null };
    let notifiedAt = row?.notifiedAt ?? null;
    if (next.fails === DOWN_AFTER) this.s.hooks?.emit('site.down', { siteId: site.id, slug: site.slug, since: row?.since ?? now });
    if (next.fails >= DOWN_AFTER) {
      ({ next, notifiedAt } = await this.deliver(next, notifiedAt, this.enabled('alertsSiteDown'), () => {
        // The probe's own reason when it has one: "No answer within 15 s", a refused connection.
        const what = reading.status !== null ? `HTTP ${reading.status}` : reading.error ? clip(reading.error) : 'no answer';
        return [
          `${site.title} is down`,
          [
            `${this.addressOf(site)} did not answer the panel's last ${next.fails} checks (${what}).`,
            `The first failed check was at ${utc(row?.since ?? now)}.`,
            '',
            this.pageOf(site),
          ],
        ];
      }));
    }
    this.put({ key, siteId: site.id, since: row?.since ?? now, notifiedAt, detail: JSON.stringify(next) });
  }

  /**
   * One reading of a server's disk. Low after DISK_LOW_AFTER readings in a row under DISK_LOW,
   * and fine again once DISK_OK of it is free. Sent whatever the switches say, like a suspended
   * mail account: a full disk stops every site on the server.
   */
  async diskChecked(server: { id: number; name: string }, disk: { diskTotal: number; diskUsed: number }): Promise<void> {
    if (disk.diskTotal <= 0) return;
    const key = `disk:${server.id}`;
    const row = this.state(key);
    const detail = { lows: 0, ...parse<DiskDetail>(row?.detail) } as DiskDetail;
    const free = Math.max(0, disk.diskTotal - disk.diskUsed);
    const share = free / disk.diskTotal;
    const counted = detail.lows >= DISK_LOW_AFTER;
    const percent = `${Math.floor(share * 100)}%`;
    const base = panelUrl(this.s.config);
    const page = base ? `${base}/servers/${server.id}` : `Servers → ${server.name}`;
    if (share >= (counted ? DISK_OK : DISK_LOW)) {
      if (!row) return;
      this.drop(key);
      if (counted && this.recoveryDue(row, detail)) {
        await this.send(`${server.name} has disk space again`, [
          `${server.name} has ${formatBytes(free)} free of ${formatBytes(disk.diskTotal)} (${percent}) again.`,
          `It was low on disk space for ${duration(Date.now() - row.since)}, from ${utc(row.since)}.`,
          '',
          page,
        ]);
      }
      return;
    }
    let next: DiskDetail = { ...detail, lows: share < DISK_LOW ? detail.lows + 1 : detail.lows };
    let notifiedAt = row?.notifiedAt ?? null;
    if (next.lows >= DISK_LOW_AFTER) {
      ({ next, notifiedAt } = await this.deliver(next, notifiedAt, true, () => [
        `${server.name} is running out of disk space`,
        [
          `${server.name} has ${formatBytes(free)} free of ${formatBytes(disk.diskTotal)} (${percent}).`,
          'A full disk stops its sites and their databases, and the panel too if it runs there.',
          'Backups usually take the most space: keep fewer of them, or move them offsite or to a disk of their own.',
          '',
          page,
        ],
      ]));
    }
    this.put({ key, siteId: null, since: row?.since ?? Date.now(), notifiedAt, detail: JSON.stringify(next) });
  }

  /**
   * One check of an added server. Not answering for SERVER_DOWN_MS is worth an email, always sent
   * like the disk one, saying where its sites can be recovered. Answering again gets one too,
   * naming the sites that left it meanwhile, whose old copies there the panel now stops
   * (jobs/handlers/recover.ts). Server 1 is the panel itself, and never asked.
   *
   * A server that refuses the panel's SSH key answers: the email says to add the key, and nothing
   * about recovering its sites, which most likely still run there (shared/servers.ts).
   */
  async serverChecked(server: { id: number; name: string }, answered: boolean, error: string | null): Promise<void> {
    const key = `server:${server.id}`;
    const row = this.state(key);
    const base = panelUrl(this.s.config);
    const page = base ? `${base}/servers/${server.id}` : `Servers → ${server.name}`;
    if (answered) {
      if (!row) return;
      this.drop(key);
      const detail = parse<ServerDownDetail>(row.detail);
      if (Date.now() - row.since < SERVER_DOWN_MS || !this.recoveryDue(row, detail)) return;
      const owed = this.s.db
        .select({ slug: moveCleanups.siteSlug, targetServerId: moveCleanups.targetServerId })
        .from(moveCleanups)
        .where(and(eq(moveCleanups.sourceServerId, server.id), eq(moveCleanups.status, 'pending'), eq(moveCleanups.handover, 'pending')))
        .all();
      const recovered = owed.filter((c) => c.targetServerId !== 0).map((c) => c.slug);
      const deleted = owed.filter((c) => c.targetServerId === 0).map((c) => c.slug);
      const out = shutOut(detail.error);
      const was = `for ${duration(Date.now() - row.since)}, from ${utc(row.since)}`;
      const subject =
        out === 'key' ? `${server.name} accepts the panel's SSH key again` : out === 'hostKey' ? `${server.name} lets the panel in again` : `${server.name} answers again`;
      await this.send(subject, [
        out === 'key'
          ? `${server.name} accepts the panel's SSH key again. It refused it ${was}.`
          : out === 'hostKey'
            ? `${server.name} lets the panel in again. Its SSH host key was another than the pinned one ${was}.`
            : `${server.name} answers again. It did not answer ${was}.`,
        ...(recovered.length > 0
          ? [
              '',
              `These sites were recovered on another server meanwhile: ${recovered.join(', ')}.`,
              'Their old copies there are stopped now, and removed in a day. Anything written there after their backups is in those copies until then.',
            ]
          : []),
        ...(deleted.length > 0 ? ['', `These sites were deleted meanwhile, and their copies there are removed now: ${deleted.join(', ')}.`] : []),
        '',
        page,
      ]);
      return;
    }
    const since = row?.since ?? Date.now();
    let next: ServerDownDetail = { ...parse<ServerDownDetail>(row?.detail), error };
    let notifiedAt = row?.notifiedAt ?? null;
    if (Date.now() - since >= SERVER_DOWN_MS) {
      ({ next, notifiedAt } = await this.deliver(next, notifiedAt, true, () =>
        shutOut(error) === 'hostKey'
          ? [
              `${server.name}'s SSH host key changed`,
              [
                `${server.name} answers with another SSH host key than the panel pinned, since ${utc(since)}: it was reinstalled, or another machine has its address. Its sites may still run there.`,
                "Check which. If it is the same machine, forget the pinned key under Edit settings on the server's page.",
                '',
                page,
              ],
            ]
          : shutOut(error) === 'key'
          ? [
              `${server.name} refuses the panel's SSH key`,
              [
                `${server.name} answers, but has refused the panel's SSH key since ${utc(since)}. Its sites most likely still run there, and the panel can't back them up or change them.`,
                "If the panel was installed again, it has a new SSH key: add it on the server, as the server's page shows.",
                '',
                page,
              ],
            ]
          : [
              `${server.name} does not answer`,
              [
                `${server.name} has not answered since ${utc(since)}.`,
                ...(error ? [`The last error: ${clip(error)}`] : []),
                'Its sites can come back from their backups on another server: Recover sites, on its page.',
                '',
                page,
              ],
            ],
      ));
    }
    this.put({ key, siteId: null, since, notifiedAt, detail: JSON.stringify(next) });
  }

  /** A backup job that failed: one email per site a day at most. */
  async backupFailed(site: SiteRow, error: string): Promise<void> {
    if (!this.enabled('alertsBackups')) return;
    const key = `backup:${site.id}`;
    const row = this.state(key);
    const now = Date.now();
    if (row?.notifiedAt && now - row.notifiedAt < BACKUP_QUIET_MS) return;
    const outcome = await this.send(`The backup of ${site.title} failed`, [
      `The backup of ${this.addressOf(site)} failed at ${utc(now)}:`,
      clip(error),
      '',
      'Another failure in the next 24 hours sends no email; the Backups tab shows every attempt.',
      '',
      this.pageOf(site),
    ]);
    // One the relay did not take is tried again at the next failure.
    this.put({ key, siteId: site.id, since: row?.since ?? now, notifiedAt: outcome === 'failed' ? (row?.notifiedAt ?? null) : now, detail: clip(error) });
  }

  /**
   * A container app's deploy that did not go through: once per image, so that a broken image under
   * its tag, tried again, sends no second email. Its old container is back, or the email says it
   * is not.
   */
  async deployFailed(site: SiteRow, deploy: { image: string; error: string; oldBack: boolean }): Promise<void> {
    if (!this.enabled('alertsDeployFailed')) return;
    const key = `deploy:${site.id}`;
    const row = this.state(key);
    if (row?.detail === deploy.image && row.notifiedAt !== null) return;
    const outcome = await this.send(`The deploy of ${site.title} failed`, [
      `A new image of ${this.addressOf(site)} did not go in at ${utc(Date.now())}:`,
      deploy.image,
      '',
      clip(deploy.error),
      '',
      deploy.oldBack
        ? 'The app goes on with the image it ran before. Its Deploys tab has the new container’s last log lines.'
        : 'There was no container before it, so the app has none now. Its Deploys tab has the new container’s last log lines.',
      '',
      this.pageOf(site),
    ]);
    this.put({ key, siteId: site.id, since: row?.since ?? Date.now(), notifiedAt: outcome === 'failed' ? null : Date.now(), detail: deploy.image });
  }

  /** Ask first: a new image under a container app's tag, waiting for its Update. Once per image. */
  async appUpdateWaiting(site: SiteRow, reference: string, digest: string): Promise<void> {
    const key = `appUpdate:${site.id}`;
    const row = this.state(key);
    if (row?.detail === digest && row.notifiedAt !== null) return;
    const outcome = await this.send(`A new image of ${site.title} is waiting`, [
      `${reference} names a new image, ${digest.slice(0, 19)}…, and ${this.addressOf(site)} deploys only when asked.`,
      '',
      'Update on its page deploys it.',
      '',
      this.pageOf(site),
    ]);
    this.put({ key, siteId: site.id, since: row?.since ?? Date.now(), notifiedAt: outcome === 'failed' ? null : Date.now(), detail: digest });
  }

  /** The hourly check of WPL7 Connect on a site hosted elsewhere. */
  async connectorChecked(site: SiteRow, conn: SiteConnectionRow): Promise<void> {
    const key = `connector:${site.id}`;
    const row = this.state(key);
    const detail = parse<Delivery & { error: string | null }>(row?.detail);
    if (conn.failCount === 0) {
      if (!row) return;
      this.drop(key);
      if (this.recoveryDue(row, detail) && this.enabled('alertsConnector')) {
        await this.send(`WPL7 Connect on ${site.title} answers again`, [
          `The panel reaches ${this.addressOf(site)} again, after ${duration(Date.now() - row.since)}.`,
          '',
          this.pageOf(site),
        ]);
      }
      return;
    }
    if (conn.failCount < CONNECTOR_AFTER || detail.raised) return;
    const now = Date.now();
    const { next, notifiedAt } = await this.deliver(
      { ...detail, error: conn.lastError ? clip(conn.lastError) : null },
      row?.notifiedAt ?? null,
      this.enabled('alertsConnector'),
      () => [
        `WPL7 Connect on ${site.title} does not answer`,
        [
          `The panel could not reach WPL7 Connect on ${this.addressOf(site)} in its last ${conn.failCount} hourly checks.`,
          conn.lastError ? `The last answer: ${clip(conn.lastError)}` : '',
          '',
          "Until it answers, the site gets no backups and no updates. Check that the site is up and the plugin active; if the plugin was replaced, reconnect the site from its Settings tab.",
          '',
          this.pageOf(site),
        ].filter((line, i, all) => line !== '' || all[i - 1] !== ''),
      ],
    );
    this.put({ key, siteId: site.id, since: row?.since ?? conn.lastContactAt ?? now, notifiedAt, detail: JSON.stringify(next) });
  }

  /** The certificate the uptime probe saw on a site hosted elsewhere. */
  async certificate(site: SiteRow, expiresAt: number | null): Promise<void> {
    if (expiresAt === null) return;
    const key = `cert:${site.id}`;
    const row = this.state(key);
    const detail = parse<Delivery & { expiresAt: number }>(row?.detail);
    const now = Date.now();
    const left = expiresAt - now;
    if (row && left > CERT_RENEWED_MS) {
      this.drop(key);
      return;
    }
    if (left > CERT_WARN_MS || detail.raised) return;
    const { next, notifiedAt } = await this.deliver({ ...detail, expiresAt }, row?.notifiedAt ?? null, this.enabled('alertsConnector'), () => [
      `The certificate of ${site.title} expires ${left <= 0 ? 'now' : `in ${duration(left)}`}`,
      [
        `The TLS certificate of ${this.addressOf(site)} ${left <= 0 ? 'expired' : 'expires'} at ${utc(expiresAt)}. Visitors then see a warning instead of the site.`,
        'Renew it where the site is hosted.',
        '',
        this.pageOf(site),
      ],
    ]);
    this.put({ key, siteId: site.id, since: row?.since ?? now, notifiedAt, detail: JSON.stringify(next) });
  }

  /**
   * After a scan pass or a feed refresh: one email naming every vulnerability no email has named
   * yet, by site. The first pass names everything vulnerable at that moment. A finding that is
   * gone (updated, removed) is forgotten, so if it comes back it is new again.
   */
  async vulnerabilities(siteIds?: number[]): Promise<number> {
    const findings = this.s.wpInventory.findings(siteIds);
    const rows = this.s.db
      .select()
      .from(sites)
      .where(siteIds ? inArray(sites.id, siteIds) : undefined)
      .all()
      .filter((site) => site.status !== 'deleting' && site.status !== 'provisioning');
    const known = this.s.db
      .select()
      .from(vulnNotices)
      .where(siteIds ? inArray(vulnNotices.siteId, siteIds) : undefined)
      .all();
    const noticeKey = (siteId: number, f: { kind: string; slug: string; advisory: string }) => `${siteId}|${f.kind}|${f.slug}|${f.advisory}`;
    const said = new Set(known.map((n) => noticeKey(n.siteId, n)));
    const now = new Set<string>();
    const fresh: { site: SiteRow; findings: VulnFinding[] }[] = [];
    for (const site of rows) {
      const list = findings.get(site.id) ?? [];
      const newOnes = list.filter((f) => {
        const k = noticeKey(site.id, f);
        now.add(k);
        return !said.has(k);
      });
      if (newOnes.length > 0) fresh.push({ site, findings: newOnes });
    }
    // Gone now: forgotten, so a regression is news again.
    for (const n of known) {
      if (now.has(noticeKey(n.siteId, n))) continue;
      this.s.db
        .delete(vulnNotices)
        .where(and(eq(vulnNotices.siteId, n.siteId), eq(vulnNotices.kind, n.kind), eq(vulnNotices.slug, n.slug), eq(vulnNotices.advisory, n.advisory)))
        .run();
    }
    if (fresh.length === 0) return 0;
    const count = fresh.reduce((n, f) => n + f.findings.length, 0);
    let outcome: Outcome = 'sent';
    if (this.enabled('alertsVulnerabilities')) {
      const lines: string[] = [];
      for (const { site, findings: list } of fresh) {
        lines.push(`${site.title} (${this.addressOf(site)}):`);
        for (const f of list) {
          const what = f.kind === 'core' ? `WordPress ${f.version}` : `${f.title} ${f.version}`;
          const fix = f.advisory === 'closed' ? 'closed on wordpress.org, no fix will come' : f.fixedIn ? `fixed in ${f.fixedIn}` : 'no fix yet';
          lines.push(`  - ${what}: ${f.advisoryTitle}${f.severity ? ` (${f.severity})` : ''}; ${fix}`);
        }
        lines.push(`  ${this.pageOf(site)}`, '');
      }
      outcome = await this.send(count === 1 ? 'A new vulnerability on your sites' : `${count} new vulnerabilities on your sites`, lines);
    }
    // Recorded once it was said (or it would say it every pass), and when alerts are off: switching
    // them on later does not mail a backlog. One the relay did not take is tried at the next pass.
    if (outcome !== 'failed') {
      const at = Date.now();
      for (const { site, findings: list } of fresh) {
        for (const f of list) {
          this.s.db.insert(vulnNotices).values({ siteId: site.id, kind: f.kind, slug: f.slug, advisory: f.advisory, notifiedAt: at }).onConflictDoNothing().run();
        }
      }
    }
    return count;
  }

  // ------------------------------------------------------------------ PHP (services/phpUpdates.ts)

  /** Whether the email under `key` was said: sent, or logged for want of an address. */
  private said(key: string): boolean {
    const row = this.state(key);
    return !!row && (row.notifiedAt !== null || parse<Delivery>(row.detail).raised === true);
  }

  /**
   * Send an email under `key` once, as `deliver` says an alert: again only while the relay does
   * not take it, at most every RETRY_MS. True once it was said.
   */
  private async once(key: string, message: () => [string, string[]]): Promise<boolean> {
    if (this.said(key)) return true;
    const row = this.state(key);
    const { next, notifiedAt } = await this.deliver(parse<Delivery>(row?.detail), row?.notifiedAt ?? null, true, message);
    this.put({ key, siteId: null, since: row?.since ?? Date.now(), notifiedAt, detail: JSON.stringify(next) });
    return next.raised === true;
  }

  /** php.net's advance notice of a security release. */
  async phpNotice(notice: PhpNotice, updateNeeded: boolean): Promise<void> {
    await this.once(`php-notice:${notice.id}`, () => {
      const when = notice.scheduledAt !== null ? phpWhen(notice.scheduledAt, notice.scheduledTime) : null;
      return [
        when ? `PHP security release on ${when}` : 'A PHP security release is coming',
        [
          `php.net: ${notice.title}.`,
          when ? `It is scheduled for ${when}.` : 'The notice says when.',
          '',
          updateNeeded
            ? 'This install gets it with a WPL7 update: Settings → Updates.'
            : 'Sites move onto it by themselves once its image is out, usually a few hours after the release.',
          '',
          notice.url,
        ],
      ];
    });
  }

  /** PHP security releases of branches sites run: one email for those out together. */
  async phpReleases(releases: { version: string; sites: number; advisories: PhpAdvisory[] }[], updateNeeded: boolean): Promise<void> {
    // Each release is told once, even when a later pass sees it with others.
    const fresh = releases.filter((r) => !this.said(`php-release:${r.version}`));
    if (fresh.length === 0) return;
    const key = `php-releases:${fresh.map((r) => r.version).sort().join(',')}`;
    const said = await this.once(key, () => {
      const names = fresh.map((r) => r.version);
      const lines: string[] = [];
      for (const r of fresh) {
        const counts = severityCounts(r.advisories);
        lines.push(
          `PHP ${r.version}: ${counts ? `fixes ${counts}` : 'its advisories are not published yet'}. ${r.sites} ${r.sites === 1 ? 'site runs' : 'sites run'} its branch.`,
        );
        for (const a of r.advisories) lines.push(`  - ${a.summary}${a.cve ? ` (${a.cve})` : ''}, ${a.severity}: ${a.url}`);
      }
      lines.push(
        '',
        updateNeeded
          ? 'This install gets it with the next WPL7 update: Settings → Updates.'
          : 'Sites move onto it by themselves once its image is out, usually a few hours after the release. The Overview shows how far it got.',
      );
      const base = panelUrl(this.s.config);
      if (base) lines.push('', base);
      return [`${phpVersions(names)} ${names.length === 1 ? 'is' : 'are'} out, with security fixes`, lines];
    });
    // Marked one by one, so a later pass that sees one of them with another stays quiet about it.
    if (said) {
      for (const r of fresh) this.put({ key: `php-release:${r.version}`, siteId: null, since: Date.now(), notifiedAt: null, detail: JSON.stringify({ raised: true }) });
    }
  }

  /** That every site on a security release's branch runs it, for a release told by `phpReleases`. Once. */
  async phpRolloutDone(version: string, total: number): Promise<void> {
    if (!this.said(`php-release:${version}`)) return;
    // Named by its branch: sites on another PHP version run another release.
    const branch = /^\d+\.\d+/.exec(version)?.[0] ?? version;
    await this.once(`php-rollout-done:${version}`, () => [
      `All PHP ${branch} sites run ${version}`,
      [`Every site on PHP ${branch} runs ${version} now: ${total} in all.`],
    ]);
  }

  /**
   * The sites still on an older release than a security release told by `phpReleases`, once they
   * had their chance. `stuck` are on a server whose image has it: their move did not happen, or did
   * not take. `waiting` are on servers that have no such image yet. Once.
   */
  async phpRolloutBehind(version: string, total: number, stuck: PhpSitesBehind, waiting: PhpSitesBehind & { servers: string[] }): Promise<void> {
    if (!this.said(`php-release:${version}`)) return;
    const count = stuck.count + waiting.count;
    if (count === 0) return;
    await this.once(`php-rollout-behind:${version}`, () => {
      const base = panelUrl(this.s.config);
      const branch = /^\d+\.\d+/.exec(version)?.[0] ?? version;
      const list = (group: PhpSitesBehind) => [
        ...group.sites.map((site) => `  - ${site.title}: PHP ${site.release ?? 'unknown'}${base ? `, ${base}/sites/${site.slug}` : ''}`),
        ...(group.count > group.sites.length ? [`  - and ${group.count - group.sites.length} more`] : []),
      ];
      const one = waiting.servers.length === 1;
      const groups: string[][] = [];
      if (stuck.count > 0) groups.push([...list(stuck), '', "A site's page says why it did not move, and offers to try again."]);
      if (waiting.count > 0) {
        const servers = waiting.servers.length > 0 ? `${andList(waiting.servers)} ${one ? 'has' : 'have'}` : 'Their servers have';
        groups.push([...list(waiting), '', `${servers} no image with PHP ${version} yet. ${one ? 'Its sites move once it has one' : 'Their sites move once they have one'}.`]);
      }
      return [
        `${count} ${count === 1 ? 'site still runs' : 'sites still run'} an older PHP than ${version}`,
        [
          `${count} of ${total} ${total === 1 ? 'site' : 'sites'} on PHP ${branch} still ${count === 1 ? 'runs' : 'run'} an older release:`,
          '',
          ...groups.flatMap((group, i) => (i > 0 ? ['', ...group] : group)),
        ],
      ];
    });
  }
}

/** Sites on an older PHP than a release, as an email lists them: the first few, and how many in all. */
export interface PhpSitesBehind {
  sites: { slug: string; title: string; release: string | null }[];
  count: number;
}

/** "web1", "web1 and web2", "web1, web2 and web3". */
function andList(names: string[]): string {
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : (names[0] ?? '');
}
