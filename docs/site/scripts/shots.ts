/**
 * Every screenshot the docs and the marketing site use: the one list of what exists.
 *
 * `name` is a stable identifier: <Screenshot name="…"> and the marketing site's URLs
 * (/docs/screens/<name>-light.png) depend on it. `path` is a panel URL in the demo world
 * (panel/scripts/demo/), `prepare` opens dialogs, picks tabs or fills forms before the capture,
 * and `theme: 'both'` also takes a dark twin. Phone shots are 390×844, the rest 1440×900, all at
 * 2×. `hero` marks the marketing set (shoot.ts --marketing takes it in every accent). shoot.ts
 * reads this file; README.md says how to run it.
 */
import type { Page } from '@playwright/test';

export interface Shot {
  name: string;
  /** What the shot shows, for reviewers and for alt text. */
  what: string;
  path: string;
  theme: 'light' | 'both';
  phone?: boolean;
  hero?: boolean;
  /** Taken signed out (the sign-in page). */
  signedOut?: boolean;
  /** Runs before the page loads: to change what the demo world answers, for this shot alone. */
  before?: (page: Page) => Promise<void>;
  prepare?: (page: Page) => Promise<void>;
}

/** Click the tab whose visible name is exactly `name`. */
const tab = (name: string) => async (page: Page) => {
  await page.getByRole('tab', { name, exact: true }).or(page.getByRole('button', { name, exact: true })).first().click();
};

/** Click the button whose visible name is exactly `name`. */
const button = (name: string) => async (page: Page) => {
  await page.getByRole('button', { name, exact: true }).first().click();
};

/**
 * Open the settings sheet from a tab's summary: the Settings button in the card that says `text`.
 * Not the last "Settings" button on the page: until the summary has loaded, that is the site's
 * Settings tab.
 */
const settingsSheet = (text: string) => async (page: Page) => {
  await page.locator('.panel-card').filter({ hasText: text }).getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('dialog').waitFor();
};

/** Scroll the page so the card with this title is near the top. */
const scrollTo = (title: string) => async (page: Page) => {
  await page.getByText(title, { exact: true }).first().evaluate((el) => {
    window.scrollTo({ top: el.getBoundingClientRect().top + window.scrollY - 96, behavior: 'instant' });
  });
};

/** What New site reads of a Duplicator package, for the site-new-package shot. */
const demoPackage = (uploadId: string) => ({
  uploadId,
  format: 'zip',
  bytes: 1_288_490_189,
  duplicator: '5.2.0',
  created: '2026-11-20 10:15:00',
  report: {
    home: 'https://harborflorist.example',
    siteurl: 'https://harborflorist.example',
    title: 'Harbor Florist',
    wpVersion: '7.1.5',
    phpVersion: '8.2.29',
    tablePrefix: 'hf_',
    https: true,
    abspath: '/home/harbor/public_html',
    files: { count: 18342, bytes: 1_610_612_736, partial: false },
    db: { server: '10.11.9-MariaDB', bytes: 100_663_296, tables: 48 },
    plugins: Array.from({ length: 23 }, (_, i) => ({ slug: `plugin-${i}`, name: `Plugin ${i}`, version: '1.0', active: i < 17 })),
    theme: { slug: 'harbor', name: 'Harbor', version: '2.3' },
    dropins: [],
    muPlugins: [],
  },
  dumpFiles: 49,
  warnings: [{ code: 'htaccess-custom', blocking: false, message: '.htaccess has rules of its own. Check them once the site is up (Files tab).' }],
  blockedReason: null,
  suggestions: { title: 'Harbor Florist', slug: 'harborflorist', phpVersion: '8.2', deactivatePlugins: [], removeDropins: [], removeMuPlugins: [] },
  constants: [],
});

/** Answer `GET <api>` with the demo world's own answer, as `edit` changes it. */
const answer = (api: string, edit: (body: Record<string, unknown>) => unknown) => async (page: Page) => {
  await page.route(`**${api}`, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: edit((await response.json()) as Record<string, unknown>) });
  });
};

const steps =
  (...fns: ((page: Page) => Promise<void>)[]) =>
  async (page: Page) => {
    for (const fn of fns) {
      await fn(page);
      await page.waitForLoadState('networkidle');
    }
  };

/**
 * Server `id` as a server that stopped answering, in this tab only: the server list says so, and
 * the Recover sites dialog's answer is made from the demo's own backups of the server's sites. The
 * real recovery endpoint is never called, because it checks the backups' files on disk and would
 * change what the other shots show.
 */
const unreachableServer = (id: number) => async (page: Page) => {
  await page.route(
    (url) => url.pathname === '/api/servers',
    async (route) => {
      const res = await route.fetch();
      const body = (await res.json()) as { items: { id: number; status: string; lastError: string | null }[] };
      for (const server of body.items) {
        if (server.id === id) Object.assign(server, { status: 'unreachable', lastError: 'connect ETIMEDOUT' });
      }
      await route.fulfill({ response: res, json: body });
    },
  );
  await page.route(
    (url) => url.pathname === `/api/servers/${id}/recovery`,
    async (route) => {
      const get = async <T,>(path: string): Promise<T> => (await (await page.request.get(path, { headers: { 'x-csrf': '1' } })).json()) as T;
      type Server = { id: number; name: string; status: string; publicIp: string };
      type Site = { slug: string; title: string; app: string; serverId: number; kind: string };
      type Backup = { id: number; siteSlug: string; type: string; status: string; createdAt: number; sizeBytes: number | null; phpVersion: string | null; note: string | null; serverId: number; filesPresent: boolean; copies: { destinationId: number; destinationName: string; status: string }[] };
      const servers = (await get<{ items: Server[] }>('/api/servers')).items;
      const sites = (await get<Site[] | { items: Site[] }>('/api/sites'));
      const siteList = Array.isArray(sites) ? sites : sites.items;
      const lost = servers.find((s) => s.id === id)!;
      const targets = servers.filter((s) => s.id !== id).map((s) => ({ id: s.id, name: s.name, publicIp: s.publicIp }));
      const backups = (await get<{ items: Backup[] }>(`/api/backups?serverId=${id}`)).items;
      await route.fulfill({
        json: {
          server: { id, name: lost.name, status: 'unreachable', answers: false },
          sites: siteList
            .filter((site) => site.serverId === id && site.kind !== 'external')
            .map((site) => ({
              slug: site.slug,
              title: site.title,
              app: site.app,
              serverId: id,
              serverName: lost.name,
              state: 'unreachable',
              refusal: null,
              backups: backups
                .filter((b) => b.siteSlug === site.slug && b.status === 'complete')
                .map((b) => ({
                  id: b.id,
                  createdAt: b.createdAt,
                  type: b.type,
                  sizeBytes: b.sizeBytes,
                  phpVersion: b.phpVersion,
                  note: b.note,
                  copies: b.copies.filter((c) => c.status === 'complete').map((c) => ({ destinationId: c.destinationId, name: c.destinationName })),
                  localServerId: b.filesPresent ? b.serverId : null,
                  formerSite: false,
                }))
                .slice(0, 5),
              targets,
              waiting: null,
            })),
          external: [],
          targets,
        },
      });
    },
  );
  await page.reload({ waitUntil: 'networkidle' });
};

export const SHOTS: Shot[] = [
  { name: 'reminders', what: 'Reminders: a checklist with due and upcoming work', path: '/reminders', theme: 'both' },
  { name: 'reminders-new', what: 'A reminder with a repeat interval and an email recipient', path: '/reminders', theme: 'light', prepare: button('New reminder') },
  {
    name: 'reminders-eol', what: 'Adding a server OS end-of-life reminder', path: '/reminders', theme: 'light',
    prepare: async (page) => {
      await page.getByRole('button', { name: 'New reminder', exact: true }).click();
      await page.getByLabel('Kind').selectOption('os');
      await page.getByLabel('Server operating system').selectOption({ index: 1 });
    },
  },
  { name: 'reminders-domains', what: 'Domains and their registry dates', path: '/reminders?tab=domains', theme: 'light' },
  {
    name: 'overview',
    what: 'The Dashboard: the fleet at a glance',
    path: '/',
    theme: 'both',
    hero: true,
    // Without the PHP card, which overview-php shows: it would push the server charts off the page.
    before: answer('/api/php', (php) => ({ ...php, branches: [] })),
  },
  {
    name: 'overview-php',
    what: "The Overview's PHP card: the PHP release each version's sites run, and a site still on an older PHP than a security release",
    path: '/',
    theme: 'light',
    prepare: scrollTo('PHP'),
  },
  {
    name: 'php-details',
    what: "The details of a PHP version: each server's image, a site whose move failed, and what the release fixed",
    path: '/?php=8.4',
    theme: 'light',
  },
  { name: 'sites-list', what: 'Sites → All sites: All websites, with thirteen sites on three servers and two hosted elsewhere', path: '/sites', theme: 'both', hero: true },
  { name: 'sites-groups', what: 'Sites → All sites: a group in an order of its own, and one sorted A–Z', path: '/sites', theme: 'light', prepare: scrollTo('Retail') },
  {
    name: 'sites-group-edit',
    what: 'The Edit group dialog: the group’s name and its sites ticked',
    path: '/sites',
    theme: 'light',
    prepare: async (page) => {
      await page.getByRole('button', { name: 'Edit', exact: true }).first().click();
    },
  },
  {
    name: 'site-new',
    what: 'The New site wizard, its first step filled in',
    path: '/sites/new',
    theme: 'light',
    prepare: async (page) => {
      await page.getByLabel('Site title').fill('Willow Pediatrics');
    },
  },
  {
    name: 'site-new-php',
    what: 'The New site wizard for a PHP site, on its PHP step: a database and a web root',
    path: '/sites/new',
    theme: 'light',
    prepare: steps(
      async (page) => page.getByRole('group', { name: 'Type', exact: true }).getByRole('button', { name: 'PHP', exact: true }).click(),
      async (page) => page.getByLabel('Site title').fill('Lantern Ticketing'),
      async (page) => page.getByRole('button', { name: 'Continue', exact: true }).click(),
      async (page) => page.getByRole('switch', { name: 'Database' }).click(),
      async (page) => page.getByLabel('Web root').fill('public'),
    ),
  },
  {
    name: 'site-new-package',
    what: 'The New site wizard starting from a Duplicator package: what the package holds, and a warning',
    path: '/sites/new',
    theme: 'light',
    // The upload and what the panel reads of it, answered here: the demo world has no package to read.
    before: async (page) => {
      await page.route('**/api/package-uploads/**', async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (req.method() === 'PUT') return route.fulfill({ json: { received: Number(url.searchParams.get('size')), complete: true } });
        if (req.method() !== 'GET') return route.fulfill({ status: 204, body: '' });
        return route.fulfill({ json: demoPackage(url.pathname.split('/').pop()!) });
      });
    },
    prepare: steps(
      async (page) => page.getByLabel('Site title').fill('Harbor Florist'),
      async (page) => page.getByRole('button', { name: 'Continue', exact: true }).click(),
      async (page) => page.getByRole('group', { name: 'Start from', exact: true }).getByRole('button', { name: 'Duplicator package', exact: true }).click(),
      async (page) =>
        page.locator('input[type=file]').setInputFiles({ name: '20261120_harborflorist_8c1d2e3f_20261120101500_archive.zip', mimeType: 'application/zip', buffer: Buffer.alloc(2048) }),
      async (page) => page.getByText('Made by', { exact: true }).waitFor(),
    ),
  },
  { name: 'site-overview', what: 'A live site’s Overview tab', path: '/sites/northwind-bakery', theme: 'both', hero: true },
  {
    name: 'site-go-live',
    what: 'The Go live dialog with a domain entered',
    path: '/sites/summit-coffee',
    theme: 'light',
    prepare: async (page) => {
      await page.getByRole('button', { name: /^Go live/ }).first().click();
      await page.getByRole('dialog').getByRole('textbox').first().fill('summitcoffee.example www.summitcoffee.example');
    },
  },
  { name: 'site-import', what: 'Importing a site: what the old site reported, on the Confirm step', path: '/sites/import?id=1', theme: 'light' },
  { name: 'site-connect', what: 'Connecting a site hosted elsewhere: what its plugin reported, on the Confirm step', path: '/sites/connect?id=3', theme: 'light' },
  { name: 'site-external', what: 'A site hosted elsewhere: its Overview tab', path: '/sites/meadow-vet', theme: 'light' },
  { name: 'site-php', what: 'A PHP site’s Overview tab: its web root and database among the facts', path: '/sites/bayside-bikes', theme: 'light' },
  {
    name: 'site-php-settings',
    what: 'A PHP site’s Settings tab: PHP version, web root and its cron lines',
    path: '/sites/bayside-bikes',
    theme: 'light',
    // The cron lines arrive after the tab's own data: wait for the demo's first one.
    prepare: steps(tab('Settings'), (page) => page.getByText('php artisan schedule:run').first().waitFor()),
  },
  {
    name: 'site-new-container',
    what: 'The New site wizard for a container app, on its Image step',
    path: '/sites/new',
    theme: 'light',
    prepare: steps(
      async (page) => page.getByRole('group', { name: 'Type', exact: true }).getByRole('button', { name: 'Container', exact: true }).click(),
      async (page) => page.getByLabel('Site title').fill('Lantern Bookings'),
      async (page) => page.getByRole('button', { name: 'Continue', exact: true }).click(),
      async (page) => page.getByLabel('Image reference').fill('ghcr.io/lantern-example/bookings:stable'),
    ),
  },
  { name: 'site-app', what: 'A container app’s Overview tab: the image it runs, how it is updated, and its routes', path: '/sites/orders-api', theme: 'light' },
  {
    name: 'site-app-routes',
    what: 'A container app’s routes on its Settings tab: a host of its own, and three paths of a WordPress site’s domain',
    path: '/sites/orders-api?tab=settings',
    theme: 'light',
    prepare: scrollTo('Routes'),
  },
  {
    name: 'site-app-deploys',
    what: 'A container app’s Deploys tab: five deploys, the failed one opened on its last log lines',
    path: '/sites/orders-api?tab=deploys',
    theme: 'light',
    prepare: button('Failed'),
  },
  { name: 'sites-external', what: 'Sites → All sites: a group of the sites hosted elsewhere, one whose plugin does not answer', path: '/sites', theme: 'light', prepare: scrollTo('External') },
  { name: 'site-wordpress', what: 'A site’s WordPress tab: updates and plugins', path: '/sites/northwind-bakery', theme: 'both', prepare: tab('WordPress') },
  { name: 'site-updates', what: 'A site’s WordPress tab: an update waiting and a known vulnerability', path: '/sites/blue-fern', theme: 'light', prepare: tab('WordPress') },
  {
    name: 'site-files',
    what: 'A site’s Files tab with a theme file open in the editor',
    path: '/sites/northwind-bakery',
    theme: 'both',
    prepare: steps(
      tab('Files'),
      async (page) => page.getByText('wp-content', { exact: true }).click(),
      async (page) => page.getByText('themes', { exact: true }).click(),
      async (page) => page.getByText('northwind', { exact: true }).click(),
      async (page) => page.getByText('functions.php', { exact: true }).click(),
    ),
  },
  { name: 'site-ftp', what: 'A site’s FTP tab: one login and how to connect', path: '/sites/harbor-yoga', theme: 'light', prepare: tab('FTP') },
  {
    name: 'site-database',
    what: 'A site’s Database tab: how to connect, its two databases, and wp_options open in the browser',
    path: '/sites/northwind-bakery?tab=database&table=wp_options',
    theme: 'both',
  },
  {
    name: 'site-database-structure',
    what: 'The Structure view of wp_options: its columns, its primary key, and the buttons that change them',
    path: '/sites/northwind-bakery?tab=database&table=wp_options',
    theme: 'light',
    // Scrolling before the view has loaded stops short, as far as the page is tall by then.
    prepare: steps(button('Structure'), (page) => page.getByText(/foreign keys/i).waitFor(), scrollTo('Browse wp_northwind_bakery')),
  },
  {
    name: 'site-database-row',
    what: 'One row of wp_options open, its serialized plugin list edited as PHP data',
    path: '/sites/northwind-bakery?tab=database&table=wp_options',
    theme: 'light',
    prepare: steps(
      async (page) => {
        await page.getByRole('cell', { name: 'active_plugins', exact: true }).click();
      },
      button('Edit as PHP data'),
    ),
  },
  {
    name: 'site-database-sql',
    what: 'The SQL view with a query and its result',
    path: '/sites/northwind-bakery?tab=database&view=sql',
    theme: 'light',
    prepare: button('Run'),
  },
  { name: 'databases', what: 'Databases: every server’s databases, and one no site uses', path: '/databases', theme: 'light' },
  {
    name: 'site-visitors',
    what: 'A site’s Visitors tab over seven days',
    path: '/sites/pixel-press',
    theme: 'both',
    prepare: steps(tab('Visitors'), button('7 days')),
  },
  {
    name: 'site-visitors-not-counted',
    what: 'A site’s Visitors tab: Busiest addresses with Don’t count, and the addresses not counted',
    path: '/sites/pixel-press',
    theme: 'light',
    prepare: steps(tab('Visitors'), button('7 days'), scrollTo('Busiest addresses')),
  },
  {
    name: 'site-marketing',
    what: 'A site’s Marketing tab: search engines told, the checks, top pages and the proofs for other services',
    path: '/sites/northwind-bakery?tab=marketing',
    theme: 'both',
  },
  {
    name: 'site-search-console',
    what: 'A site’s Marketing → Google view: clicks, impressions, the top searches and pages',
    path: '/sites/northwind-bakery?tab=marketing&view=google',
    theme: 'light',
  },
  {
    name: 'site-search-console-link',
    what: 'A site not linked to Search Console yet: the properties that cover it, and Add',
    path: '/sites/alpine-dental?tab=marketing&view=google',
    theme: 'light',
  },
  {
    name: 'site-marketing-google-pages',
    what: 'A site’s Marketing → Google view: searches close to page one, and its pages in Google',
    path: '/sites/northwind-bakery?tab=marketing&view=google',
    theme: 'light',
    prepare: scrollTo('Close to page one'),
  },
  {
    name: 'site-marketing-bing',
    what: 'A site’s Marketing → Bing view: clicks, top searches, links and crawl issues',
    path: '/sites/northwind-bakery?tab=marketing&view=bing',
    theme: 'light',
  },
  {
    name: 'site-marketing-ai',
    what: 'A site’s Marketing → AI view: the questions asked and which answers cited the site',
    path: '/sites/northwind-bakery?tab=marketing&view=ai',
    theme: 'light',
  },
  {
    name: 'site-marketing-speed',
    what: 'A site’s Marketing → Speed view: real visitors’ speed and Google’s test',
    path: '/sites/northwind-bakery?tab=marketing&view=speed',
    theme: 'light',
  },
  { name: 'marketing-sites', what: 'Sites → Marketing: every site’s search numbers and problems', path: '/marketing', theme: 'light' },
  { name: 'site-backups', what: 'A site’s Backups tab', path: '/sites/northwind-bakery', theme: 'light', prepare: tab('Backups') },
  {
    name: 'site-backup-settings',
    what: 'A site’s backup settings, some of them its own',
    path: '/sites/lumen-law',
    theme: 'light',
    prepare: steps(tab('Backups'), settingsSheet('Scheduled backups')),
  },
  {
    name: 'site-security',
    what: 'A site’s Security tab with its own settings open',
    path: '/sites/alpine-dental',
    theme: 'light',
    prepare: steps(tab('Security'), settingsSheet('Malware scans')),
  },
  { name: 'site-settings', what: 'A site’s Settings tab: PHP version, domains, delete', path: '/sites/northwind-bakery', theme: 'light', prepare: tab('Settings') },
  {
    name: 'site-caching',
    what: 'A site’s Caching card: the page cache, how long pages stay, the object cache and Check a URL',
    path: '/sites/northwind-bakery',
    theme: 'light',
    prepare: steps(tab('Settings'), scrollTo('Caching')),
  },
  {
    name: 'site-caching-rules',
    what: 'A site’s Caching card with its rules open: the built-in groups and the form for a rule of its own',
    path: '/sites/northwind-bakery',
    theme: 'light',
    prepare: steps(tab('Settings'), scrollTo('Caching'), async (page) => {
      await page.locator('summary', { hasText: /^Rules$/ }).click();
    }),
  },
  {
    name: 'site-limits',
    what: 'A site’s limits: memory and max upload size of its own, CPU and processes on the defaults',
    path: '/sites/northwind-bakery',
    theme: 'light',
    prepare: steps(tab('Settings'), scrollTo('Limits')),
  },
  {
    name: 'sites-bulk',
    what: 'Sites → Bulk management: plugins with updates, two selected',
    path: '/sites/bulk',
    theme: 'light',
    prepare: async (page) => {
      const rows = page.locator('tbody input[type="checkbox"]');
      await rows.nth(0).check();
      await rows.nth(1).check();
    },
  },
  { name: 'sites-security', what: 'Sites → Security → Findings', path: '/sites/security', theme: 'both', hero: true },
  { name: 'sites-security-settings', what: 'Sites → Security → Settings: the default protection', path: '/sites/security', theme: 'light', prepare: tab('Settings') },
  { name: 'servers-list', what: 'Servers → All servers', path: '/servers', theme: 'both' },
  { name: 'server-detail', what: 'A server’s page', path: '/servers/1', theme: 'light' },
  { name: 'server-add', what: 'The Add server dialog', path: '/servers', theme: 'light', prepare: button('Add server') },
  {
    name: 'server-recover',
    what: 'Recover sites on a server that does not answer: the target server, and the backup each site comes back from',
    path: '/servers/3',
    theme: 'light',
    prepare: steps(unreachableServer(3), button('Recover sites'), async (page) => {
      await page.getByRole('dialog').getByText('From', { exact: true }).waitFor();
    }),
  },
  {
    name: 'terminal',
    what: 'Servers → Terminal with a shell session',
    path: '/servers/1/terminal',
    theme: 'both',
    prepare: async (page) => {
      await page.getByText('load average').first().waitFor();
    },
  },
  { name: 'servers-security', what: 'Servers → Security: the block list', path: '/servers/security', theme: 'light' },
  { name: 'plugins', what: 'Plugins → All plugins: the catalog', path: '/plugins', theme: 'both' },
  {
    name: 'plugins-catalog',
    what: 'Plugins → All plugins: adding a plugin from wordpress.org',
    path: '/plugins',
    theme: 'light',
    prepare: async (page) => {
      await page.getByPlaceholder(/Search wordpress\.org/).first().fill('seo');
      await page.waitForTimeout(600);
    },
  },
  { name: 'recipes', what: 'Plugins → Recipes: ACF PRO and Breakdance', path: '/plugins/recipes', theme: 'light' },
  { name: 'backups-all', what: 'Backups → All backups, a deleted site’s included', path: '/backups', theme: 'both', hero: true },
  { name: 'backups-storage', what: 'Backups → Storage: where backups are kept, and an offsite destination', path: '/backups/storage', theme: 'light' },
  {
    name: 'backups-delete-old',
    what: 'Backups → All backups: Delete old backups, with what it comes to',
    path: '/backups',
    theme: 'light',
    prepare: steps(
      button('Delete old backups'),
      async (page) => page.getByRole('dialog').getByRole('spinbutton', { name: 'Days' }).fill('7'),
      async (page) => page.getByRole('dialog').getByText(/^\d+ backups? of /).waitFor(),
    ),
  },
  { name: 'mail-overview', what: 'Mail: the relay of each server', path: '/mail', theme: 'both' },
  { name: 'mail-setup', what: 'Mail → Setup guide', path: '/mail', theme: 'light', prepare: tab('Setup guide') },
  { name: 'mail-traffic', what: 'Mail → Traffic', path: '/mail', theme: 'light', prepare: tab('Traffic') },
  { name: 'jobs', what: 'Automations → All jobs: running, queued, failed and done', path: '/jobs', theme: 'both' },
  {
    name: 'job-detail',
    what: 'A job’s page with its log',
    path: '/jobs',
    theme: 'light',
    // The site created ten minutes ago: its id depends on how many jobs the demo seeds before it.
    prepare: async (page) => {
      const id = await page.evaluate(async () => {
        const res = await fetch('/api/jobs?limit=100', { headers: { 'x-csrf': '1' } });
        const body = (await res.json()) as { items: { id: number; type: string }[] };
        return body.items.find((j) => j.type === 'site.create')?.id;
      });
      if (!id) throw new Error('The demo has no site.create job');
      await page.goto(`/jobs/${id}`, { waitUntil: 'networkidle' });
    },
  },
  {
    name: 'job-console',
    what: 'The job console over a site’s page, following a running backup with its log open',
    path: '/sites/ridge-outfitters',
    theme: 'light',
    // The backup the demo has running on this site, shown as a job started in this tab. The tab's
    // own storage: nothing carries over to the other shots, which open pages of their own.
    prepare: async (page) => {
      const id = await page.evaluate(async () => {
        const res = await fetch('/api/jobs?limit=100&status=running', { headers: { 'x-csrf': '1' } });
        const body = (await res.json()) as { items: { id: number; type: string; siteSlug: string | null }[] };
        return body.items.find((j) => j.type === 'backup.create' && j.siteSlug === 'ridge-outfitters')?.id;
      });
      if (!id) throw new Error('The demo has no running backup.create job on ridge-outfitters');
      await page.evaluate(
        (job) => sessionStorage.setItem('wpl7-job-console-jobs', JSON.stringify({ jobs: [job], selected: job, view: 'log' })),
        id,
      );
      await page.reload({ waitUntil: 'networkidle' });
      await page.getByRole('region', { name: 'Job console' }).locator('[data-seq]').first().waitFor();
    },
  },
  { name: 'schedules', what: 'Automations → Schedules', path: '/jobs/schedules', theme: 'light' },
  {
    name: 'schedule-new',
    what: 'The dialog for a scheduled job of your own: a WP-CLI command',
    path: '/jobs/schedules',
    theme: 'light',
    prepare: steps(button('New schedule'), async (page) => {
      await page.getByLabel('What it does').selectOption({ label: 'WP-CLI command' });
      await page.getByLabel('Site', { exact: true }).selectOption('pixel-press');
      await page.getByLabel('WP-CLI arguments').fill('cache flush');
    }),
  },
  { name: 'api-keys', what: 'Integrations → API keys', path: '/api-keys', theme: 'light' },
  { name: 'api-docs', what: 'Integrations → API keys → Docs', path: '/api-keys', theme: 'both', prepare: tab('Docs') },
  { name: 'api-activity', what: 'Integrations → API keys → Activity', path: '/api-keys', theme: 'light', prepare: tab('Activity') },
  { name: 'mcp', what: 'Integrations → MCP: two connected apps and their recent calls', path: '/integrations/mcp', theme: 'both', hero: true, prepare: scrollTo('Connected apps') },
  { name: 'users', what: 'Users: the owner and two admins', path: '/users', theme: 'light' },
  { name: 'user-detail', what: 'An admin’s page, two-factor authentication on', path: '/users/2', theme: 'light' },
  { name: 'settings-sites', what: 'Settings → Sites', path: '/settings', theme: 'light' },
  { name: 'settings-backups', what: 'Settings → Backups', path: '/settings?tab=backups', theme: 'light' },
  { name: 'settings-security', what: 'Settings → Security', path: '/settings?tab=security', theme: 'light' },
  { name: 'settings-mail', what: 'Settings → Mail', path: '/settings?tab=mail', theme: 'light' },
  { name: 'settings-dns', what: 'Settings → DNS', path: '/settings?tab=dns', theme: 'light' },
  { name: 'settings-marketing', what: 'Settings → Marketing', path: '/settings?tab=marketing', theme: 'light' },
  {
    name: 'settings-search-console',
    what: 'Settings → Marketing → Google Search Console',
    path: '/settings?tab=marketing',
    theme: 'light',
    prepare: scrollTo('Google Search Console'),
  },
  { name: 'settings-monitoring', what: 'Settings → Monitoring', path: '/settings?tab=monitoring', theme: 'light' },
  { name: 'settings-updates', what: 'Settings → Updates', path: '/settings?tab=updates', theme: 'light' },
  { name: 'login', what: 'The sign-in page', path: '/login', theme: 'both', signedOut: true },
  { name: 'about', what: 'The About page', path: '/about', theme: 'light' },
  { name: 'support', what: 'The Support page', path: '/support', theme: 'light' },
  { name: 'phone-sites', what: 'All sites on a phone', path: '/sites', theme: 'light', phone: true },
  { name: 'phone-site', what: 'A site on a phone', path: '/sites/northwind-bakery', theme: 'light', phone: true },
  { name: 'phone-jobs', what: 'All jobs on a phone', path: '/jobs', theme: 'light', phone: true },
];

/** The panel's accents (panel/web/src/styles.css). Blue is every shot's; the rest are marketing's. */
export const ACCENTS = ['blue', 'violet', 'rose', 'amber', 'graphite', 'yellow', 'green'] as const;
