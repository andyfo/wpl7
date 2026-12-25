/**
 * What the Marketing module leaves behind, and what it does not: switched off in the middle of its
 * work, its data deleted, a site stopped while it is set up, a proof removed.
 */
import { Readable } from 'node:stream';
import { like } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { alertStates, jobs, sites } from '../../src/db/schema.js';
import { ModuleOffError } from '../../src/lib/errors.js';
import { alertKey } from '../../src/modules/marketing/alerts.js';
import { BING_API } from '../../src/modules/marketing/bing/client.js';
import { runChecks } from '../../src/modules/marketing/checks.js';
import { CRUX } from '../../src/modules/marketing/google/crux.js';
import { addDays, pacificDay } from '../../src/modules/marketing/google/searchConsole.js';
import { INDEXNOW_ENDPOINT } from '../../src/modules/marketing/indexnow.js';
import { readSitePages } from '../../src/modules/marketing/pages.js';
import { mktBacklinks, mktIndexDaily, mktPages, mktQueue, mktSends, mktSites, mktWatch } from '../../src/modules/marketing/schema.js';
import { watchSite } from '../../src/modules/marketing/watch.js';
import { GOOGLE_HUB } from '../../src/modules/marketing/websub.js';
import { FAKE_BING_KEY } from '../bingFake.js';
import { FakeDnsProvider } from '../helpers.js';
import { addSite, finished, GOOGLE_KEY, KEY, marketingPanel, standing } from '../marketingWorld.js';

const HOME = '<html><head><title>Acme</title></head><body>Hello</body></html>';

describe('Marketing: the files it keeps in sites', () => {
  it('takes out the ones that are still its own, each on its own, and puts them back', async () => {
    const { world, m, call, turn, webRoots } = await marketingPanel();
    const roots = webRoots();
    const acme = addSite(world, 'acme', ['example.com']);
    const shop = addSite(world, 'shop', ['shop.example.com']);
    const shopKey = 'b'.repeat(32);
    m.update(acme.id, { setUpAt: 1, indexNowKey: KEY });
    m.update(shop.id, { setUpAt: 1, indexNowKey: shopKey });
    roots.of('acme').set(`${KEY}.txt`, Buffer.from(KEY));
    roots.of('shop').set(`${shopKey}.txt`, Buffer.from(shopKey));
    for (const name of ['gone.html', 'taken.html', 'stuck.html', 'last.html']) {
      expect((await call('POST', '/api/sites/acme/marketing/verifications', { method: 'file', name, value: `panel ${name}` })).statusCode).toBe(200);
    }
    // The site deleted one, put a page of its own (just as long) under another's name, and holds a third.
    roots.of('acme').delete('gone.html');
    roots.of('acme').set('taken.html', Buffer.from('sites taken.html'));
    roots.stuck.add('stuck.html');

    await turn(false);
    expect([...roots.of('acme').keys()].sort()).toEqual(['stuck.html', 'taken.html']);
    expect(roots.text('acme', 'taken.html')).toBe('sites taken.html');
    expect([...roots.of('shop').keys()]).toEqual([]);

    roots.stuck.clear();
    await turn(true);
    expect([...roots.of('acme').keys()].sort()).toEqual([`${KEY}.txt`, 'gone.html', 'last.html', 'stuck.html', 'taken.html'].sort());
    expect(roots.text('acme', 'taken.html')).toBe('sites taken.html');
    expect(roots.text('shop', `${shopKey}.txt`)).toBe(shopKey);

    // It is still not the panel's to delete the next time.
    await turn(false);
    expect([...roots.of('acme').keys()]).toEqual(['taken.html']);
  });

  it('puts the key files back while IndexNow is off too, so turned on later it finds them', async () => {
    const { world, m, call, turn, webRoots } = await marketingPanel();
    const roots = webRoots();
    const [acme, stopped] = [addSite(world, 'acme', ['example.com']), addSite(world, 'shop', ['shop.example.com'])];
    m.update(acme.id, { setUpAt: 1, indexNowKey: KEY });
    // Its set-up was stopped: the key stays known, the file is not needed.
    m.update(stopped.id, { indexNowKey: KEY });
    for (const slug of ['acme', 'shop']) roots.of(slug).set(`${KEY}.txt`, Buffer.from(KEY));
    await call('PUT', '/api/marketing/settings', { indexNow: false });
    await turn(false);
    expect([roots.of('acme').size, roots.of('shop').size]).toEqual([0, 0]);
    await turn(true);
    expect([roots.text('acme', `${KEY}.txt`), roots.of('shop').size]).toEqual([KEY, 0]);
  });

  it.each(['a proof', "a site's first key"])('takes out %s that was being written when it was switched off', async (what) => {
    const { world, m, call, webRoots, task } = await marketingPanel();
    const roots = webRoots();
    const site = addSite(world, 'acme', ['example.com']);
    m.update(site.id, { setUpAt: 1 });
    m.queue(site, ['https://example.com/a/'], 'changed');
    const { reached, release } = roots.holdWrite();
    const writing = what === 'a proof' ? call('POST', '/api/sites/acme/marketing/verifications', { method: 'file', name: 'yandex.html', value: 'proof' }) : task('marketing-notify');
    await reached;
    expect((await call('PUT', '/api/modules/marketing', { enabled: false })).statusCode).toBe(200);
    release();
    await writing;
    // Nothing is left of it that no record says how to remove.
    expect((await call('DELETE', '/api/modules/marketing/data')).statusCode).toBe(204);
    expect([...roots.of('acme').keys()]).toEqual([]);
  });

  it('writes none that waited for another one, and puts none back that is removed meanwhile', async () => {
    const { world, m, call, turn, webRoots } = await marketingPanel();
    const roots = webRoots();
    const site = addSite(world, 'acme', ['example.com']);
    const add = (name: string) => call('POST', '/api/sites/acme/marketing/verifications', { method: 'file', name, value: `panel ${name}` });
    const off = roots.holdWrite();
    const first = add('first.html');
    await off.reached;
    const second = add('second.html');
    await new Promise((resolve) => setTimeout(resolve, 20));
    await call('PUT', '/api/modules/marketing', { enabled: false });
    off.release();
    expect((await first).statusCode).toBe(200);
    expect([(await second).statusCode, (await second).json().error?.message]).toEqual([409, 'Marketing is off.']);
    await world.core.modules.settled('marketing', 5000);
    expect([...roots.of('acme').keys()]).toEqual([]);

    // On again, the key goes in first. The proof is taken off the list before its turn comes.
    m.update(site.id, { setUpAt: 1, indexNowKey: KEY });
    const back = roots.holdWrite();
    await call('PUT', '/api/modules/marketing', { enabled: true });
    await back.reached;
    const { list } = (await call('GET', '/api/sites/acme/marketing/verifications')).json();
    expect(list.map((v: { name: string }) => v.name)).toEqual(['first.html']);
    const removed = call('DELETE', `/api/sites/acme/marketing/verifications/${list[0].id}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    back.release();
    expect((await removed).statusCode).toBe(204);
    await world.core.modules.settled('marketing', 5000);
    expect([...roots.of('acme').keys()]).toEqual([`${KEY}.txt`]);
    await turn(false);
    expect([...roots.of('acme').keys()]).toEqual([]);
  });

  it('removes a proof without a file the site put in its place, and says that it stays', async () => {
    const { world, call, webRoots } = await marketingPanel();
    const roots = webRoots();
    addSite(world, 'acme', ['example.com']);
    const add = async (name: string) =>
      (await call('POST', '/api/sites/acme/marketing/verifications', { method: 'file', name, value: `panel ${name}` })).json().list.find((v: { name: string }) => v.name === name).id as number;
    const [taken, gone, own] = [await add('taken.html'), await add('gone.html'), await add('own.html')];
    roots.of('acme').set('taken.html', Buffer.from('sites taken.html'));
    roots.of('acme').delete('gone.html');

    const kept = await call('DELETE', `/api/sites/acme/marketing/verifications/${taken}`);
    expect([kept.statusCode, kept.json().error.message]).toEqual([409, 'Removed from the list. The file stays: taken.html is not the one the panel wrote any more.']);
    expect((await call('DELETE', `/api/sites/acme/marketing/verifications/${gone}`)).statusCode).toBe(204);
    expect((await call('DELETE', `/api/sites/acme/marketing/verifications/${own}`)).statusCode).toBe(204);
    expect((await call('GET', '/api/sites/acme/marketing/verifications')).json().list).toEqual([]);
    expect([...roots.of('acme').keys()]).toEqual(['taken.html']);
  });
});

describe('Marketing: a TXT proof', () => {
  it('goes from the domain it was added at, also after the site moved, and one out of reach is named', async () => {
    const { world, dns, call } = await marketingPanel();
    addSite(world, 'acme', ['example.com']);
    dns.zones = ['example.com', 'example.org'];
    const value = 'pinterest-site-verification=abc';
    const add = async () => (await call('POST', '/api/sites/acme/marketing/verifications', { method: 'txt', name: '', value })).json().list.at(-1) as { id: number; fqdn: string };
    const at = (fqdn: string) => (dns.txt.get(fqdn) ?? []).map((r) => r.content);

    const first = await add();
    expect(first.fqdn).toBe('example.com');
    // The new domain has the same record, for something else.
    dns.seedTxt('example.org', value);
    world.db.update(sites).set({ domains: JSON.stringify(['example.org']) }).run();
    expect((await call('DELETE', `/api/sites/acme/marketing/verifications/${first.id}`)).statusCode).toBe(204);
    expect(at('example.com')).toEqual([]);
    expect(at('example.org')).toEqual([value]);

    // Cloudflare refuses, or the token saved since is another account's: off the list, and named.
    const second = await add();
    expect(second.fqdn).toBe('example.org');
    dns.deleteTxt = async () => {
      throw new Error('Cloudflare is down');
    };
    const refused = await call('DELETE', `/api/sites/acme/marketing/verifications/${second.id}`);
    expect([refused.statusCode, refused.json().error.message]).toEqual([409, 'Removed from the list. The TXT record at example.org could not be removed: Cloudflare is down']);
    const third = await add();
    world.core.dns.use(Object.assign(new FakeDnsProvider(), { zones: ['example.com'] }));
    const res = await call('DELETE', `/api/sites/acme/marketing/verifications/${third.id}`);
    expect([res.statusCode, res.json().error.message]).toEqual([
      409,
      'Removed from the list. The TXT record at example.org stays: the domain is not in the DNS account any more. Delete it where its DNS is managed.',
    ]);
    expect((await call('GET', '/api/sites/acme/marketing/verifications')).json().list).toEqual([]);
  });
});

describe('Marketing: switched off in the middle of its work', () => {
  it('sends nothing more, and what waits goes when it is on again', async () => {
    const { world, net, m, turn } = await marketingPanel();
    const [one, two] = [addSite(world, 'one', ['one.example.com']), addSite(world, 'two', ['two.example.com'])];
    for (const site of [one, two]) {
      m.update(site.id, { setUpAt: 1, indexNowKey: KEY });
      m.queue(site, [`https://${site.slug}.example.com/new/`], 'changed');
    }
    const { reached, release } = net.holdFirst(INDEXNOW_ENDPOINT);
    const run = m.sendQueued();
    await reached;
    await turn(false);
    release();
    await run;
    // The one that was out went. No feed ping after it, no second site, and neither noted as failed.
    expect(net.sent().map((s) => s.host)).toEqual(['one.example.com']);
    expect(net.to(GOOGLE_HUB)).toEqual([]);
    expect(world.db.select().from(mktSends).all()).toMatchObject([{ siteId: one.id, service: 'indexnow', ok: true }]);
    expect(world.db.select().from(mktQueue).all()).toMatchObject([{ siteId: two.id }]);

    await turn(true);
    expect(await m.sendQueued()).toMatchObject({ sites: 1, urls: 1, failed: 0 });
    expect(net.sent().map((s) => s.host)).toEqual(['one.example.com', 'two.example.com']);
    expect(world.db.select().from(mktQueue).all()).toEqual([]);
  });

  it('ends a set-up at its next step, and says so', async () => {
    const { world, net, m, call, webRoots } = await marketingPanel();
    const roots = webRoots();
    const site = addSite(world, 'acme', ['example.com']);
    net.sitemap('https://example.com/sitemap.xml', ['https://example.com/', 'https://example.com/a/'], { robots: true });
    const { reached, release } = net.holdFirst('https://example.com/robots.txt');
    const queued = await call('POST', '/api/sites/acme/marketing/setup');
    expect(queued.statusCode, queued.body).toBe(202);
    world.worker.start();
    await reached;
    expect([...roots.of('acme').keys()]).toHaveLength(1);
    expect((await call('PUT', '/api/modules/marketing', { enabled: false })).statusCode).toBe(200);
    release();
    const { job, log } = await finished(world, queued.json().job.id);
    await world.worker.stop();
    expect(job).toMatchObject({ status: 'canceled', error: null });
    expect(log).toContain('Marketing was switched off: the rest was not done.');
    expect(net.sent()).toEqual([]);
    expect(net.to('https://example.com/sitemap.xml')).toEqual([]);
    expect(m.row(site.id)).toMatchObject({ setUpAt: null, sitemapsReadAt: null, checks: null });
    // The key file it had written went with the switch.
    await world.core.modules.settled('marketing', 5000);
    expect([...roots.of('acme').keys()]).toEqual([]);
  });

  it('takes nothing for a failure of the site that a quick off and on again refused', async () => {
    const t = await marketingPanel();
    const { world, net, m, sc } = t;
    const site = addSite(world, 'acme', ['example.com']);
    m.update(site.id, { setUpAt: 1, indexNowKey: KEY });
    const B = 'https://example.com/';
    net.pages.set(B, { body: '<html><head><title>Acme</title><meta property="og:image" content="/share.png"></head></html>' });
    net.pages.set(`${B}share.png`, { body: 'png', contentType: 'image/png' });
    net.sitemap(`${B}wp-sitemap.xml`, [B]);
    await readSitePages(m, site, { send: 'none' });
    await watchSite(m, sc, site);
    const kept = () => [m.row(site.id), world.db.select().from(mktWatch).all(), world.db.select().from(mktPages).all()];
    const before = kept();
    // It is on again before the run is over: only the refusal itself says what happened.
    for (const [refused, run] of [
      [`${B}robots.txt`, () => readSitePages(m, site, { send: 'none' })],
      [`${B}wp-sitemap.xml`, () => readSitePages(m, site, { send: 'none' })],
      [B, () => watchSite(m, sc, site)],
      [`${B}share.png`, () => watchSite(m, sc, site)],
    ] as const) {
      net.hold = async (url) => {
        if (url === refused) throw new ModuleOffError('Marketing');
      };
      await expect(run(), refused).rejects.toThrow(ModuleOffError);
      expect(kept(), refused).toEqual(before);
    }
  });

  it('asks Google about no more pages', async () => {
    const { world, net, m, sc, call, connectGoogle, task } = await marketingPanel();
    const site = addSite(world, 'acme', ['example.com']);
    await connectGoogle();
    net.google.properties.set('sc-domain:example.com', { permission: 'siteOwner' });
    await sc.link(site, 'sc-domain:example.com', null);
    m.update(site.id, { setUpAt: 1 });
    world.db.insert(mktPages).values(['a', 'b', 'c'].map((p, i) => ({ siteId: site.id, url: `https://example.com/${p}/`, firstSeenAt: i }))).run();
    const { reached, release } = net.holdFirst('https://searchconsole.googleapis.com/');
    const run = task('marketing-inspect');
    await reached;
    await call('PUT', '/api/modules/marketing', { enabled: false });
    release();
    await run;
    expect(net.google.bodiesOf('urlInspection').map((b) => b.inspectionUrl)).toEqual(['https://example.com/a/']);
    expect(world.db.select().from(mktPages).all().filter((p) => p.inspectedAt !== null).map((p) => p.url)).toEqual(['https://example.com/a/']);
    // Neither a day's count nor an allowance used up from a run that was cut short.
    expect(world.db.select().from(mktIndexDaily).all()).toEqual([]);
    expect(m.inspectSpent.size).toBe(0);
  });
});

describe('Marketing: a job that waits or runs when it is switched off', () => {
  const setUp = async () => {
    const t = await marketingPanel();
    const roots = t.webRoots();
    const site = addSite(t.world, 'acme', ['example.com']);
    t.net.sitemap('https://example.com/sitemap.xml', ['https://example.com/'], { robots: true });
    const enable = async (enabled: boolean) => expect((await t.call('PUT', '/api/modules/marketing', { enabled })).statusCode).toBe(200);
    /** The queue's turn: whatever waits in it would run. */
    const work = async () => {
      t.world.worker.start();
      await new Promise((resolve) => setTimeout(resolve, 100));
      await t.world.worker.stop();
    };
    const jobOf = (id: number) => t.world.db.select().from(jobs).all().find((j) => j.id === id)!;
    const logOf = async (id: number) => (await finished(t.world, id)).log;
    return { ...t, roots, site, enable, work, jobOf, logOf };
  };

  it('is canceled, and does nothing once it is on again, its data deleted in between', async () => {
    const { net, m, call, roots, site, enable, work, jobOf, logOf } = await setUp();
    const queued = await call('POST', '/api/sites/acme/marketing/setup');
    expect(queued.statusCode).toBe(202);
    const { id } = queued.json().job;
    await enable(false);
    expect(jobOf(id)).toMatchObject({ status: 'canceled', error: null });
    expect(await logOf(id)).toEqual(['Marketing was switched off, so this was not run.']);
    expect((await call('DELETE', '/api/modules/marketing/data')).statusCode).toBe(204);
    await enable(true);
    await work();
    expect([m.row(site.id), net.sent(), [...roots.of('acme').keys()]]).toEqual([undefined, [], []]);
    // The site is free for the next one at once.
    expect((await call('POST', '/api/sites/acme/marketing/setup')).statusCode).toBe(202);
  });

  it('ends at its next step also when it is on again by then', async () => {
    const { world, net, m, call, site, enable, logOf, jobOf } = await setUp();
    const { reached, release } = net.holdFirst('https://example.com/robots.txt');
    const { id } = (await call('POST', '/api/sites/acme/marketing/setup')).json().job;
    world.worker.start();
    await reached;
    await enable(false);
    await enable(true);
    release();
    expect(await logOf(id)).toContain('Marketing was switched off: the rest was not done.');
    await world.worker.stop();
    expect(jobOf(id)).toMatchObject({ status: 'canceled', error: null });
    expect([m.row(site.id)!.setUpAt, net.sent()]).toEqual([null, []]);
  });

  it.each(['run while it is off', 'left for when it is on again, its data deleted'])('comes to nothing too when a request queued it just after: %s', async (how) => {
    const { world, net, dns, call, connectGoogle, enable, work, jobOf, logOf } = await setUp();
    await connectGoogle();
    dns.zones = ['example.com'];
    // The request asks whether the domain is in the DNS account first.
    const { canManage } = world.core.dns;
    let release = () => undefined as void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const asked = new Promise<void>((resolve) => {
      world.core.dns.canManage = async (domain) => {
        resolve();
        await held;
        return canManage.call(world.core.dns, domain);
      };
    });
    const adding = call('POST', '/api/sites/acme/search-console/add', { method: 'dns' });
    await asked;
    await enable(false);
    release();
    const { id } = (await adding).json().job;
    expect(jobOf(id).status).toBe('queued');
    const before = net.google.calls.length;
    if (how.startsWith('left')) {
      expect((await call('DELETE', '/api/modules/marketing/data')).statusCode).toBe(204);
      expect(jobOf(id).status).toBe('canceled');
      await enable(true);
    }
    await work();
    expect(jobOf(id)).toMatchObject({ status: 'canceled', error: null });
    expect((await logOf(id))[0]).toBe('Marketing was switched off, so this was not run.');
    expect(net.google.calls).toHaveLength(before);
  });
});

describe('Marketing: a request still on its way in when it is switched off', () => {
  it.each(['off', 'on again'])('changes nothing: Marketing is %s when the rest of it comes', async (then) => {
    const { app, call, keyOf } = await marketingPanel();
    const body = new Readable({ read: () => undefined });
    const saving = app.inject({ method: 'PUT', url: '/api/marketing/settings', headers: { ...keyOf('full'), 'content-type': 'application/json' }, payload: body });
    body.push('{"inspectPerDay":');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await call('PUT', '/api/modules/marketing', { enabled: false })).statusCode).toBe(200);
    expect((await call('DELETE', '/api/modules/marketing/data')).statusCode).toBe(204);
    if (then === 'on again') await call('PUT', '/api/modules/marketing', { enabled: true });
    body.push('50}');
    body.push(null);
    const res = await saving;
    expect([res.statusCode, res.json().error?.message]).toEqual(
      then === 'off' ? [404, 'Marketing is off. Turn it on in Settings → Marketing.'] : [409, 'Marketing was switched off meanwhile. Try again.'],
    );
    await call('PUT', '/api/modules/marketing', { enabled: true });
    expect((await call('GET', '/api/marketing/settings')).json().inspectPerDay).toBe(200);
  });
});

describe('Marketing: deleting its data', () => {
  it('waits for what had begun, so none of it comes back', async () => {
    for (const begin of ['task', 'request'] as const) {
      const { world, net, m, call, task } = await marketingPanel();
      const site = addSite(world, 'acme', ['example.com']);
      m.update(site.id, { setUpAt: 1, indexNowKey: KEY });
      net.sitemap('https://example.com/sitemap.xml', ['https://example.com/', 'https://example.com/a/'], { robots: true });
      const { reached, release } = net.holdFirst('https://example.com/sitemap.xml');
      const reading = begin === 'task' ? task('marketing-sitemaps') : call('POST', '/api/sites/acme/marketing/check');
      await reached;
      expect((await call('PUT', '/api/modules/marketing', { enabled: false })).statusCode).toBe(200);
      let answered = false;
      const deleting = call('DELETE', '/api/modules/marketing/data').finally(() => (answered = true));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(answered, begin).toBe(false);
      release();
      expect((await deleting).statusCode, begin).toBe(204);
      await reading;
      expect((await call('PUT', '/api/modules/marketing', { enabled: true })).statusCode).toBe(200);
      for (const table of [mktSites, mktPages, mktQueue, mktSends]) expect(world.db.select().from(table).all(), begin).toEqual([]);
    }
  });

  it('forgets the Google account, a sign-in on its way, and what it raised alerts about', async () => {
    const { world, app, net, m, call, turn, connectGoogle, mail } = await marketingPanel();
    const site = addSite(world, 'acme', ['example.com']);
    await connectGoogle();
    net.google.properties.set('sc-domain:example.com', { permission: 'siteOwner' });
    expect((await call('GET', '/api/search-console/properties')).json().items).toHaveLength(1);
    const state = new URL((await call('POST', '/api/search-console/connect')).json().url).searchParams.get('state')!;
    // Kept out of search results: an alert stands.
    m.update(site.id, { setUpAt: 1 });
    net.pages.set('https://example.com/', { body: HOME, headers: { 'x-robots-tag': 'noindex' } });
    await runChecks(m, site);
    expect(standing(world, alertKey('indexable', site.id))).toBeTruthy();
    expect(mail).toHaveLength(1);
    m.setupDue.add(site.id);
    m.sitemapsDue.set(site.id, { from: 0, until: Date.now() + 1000 });

    await turn(false);
    expect((await call('DELETE', '/api/modules/marketing/data')).statusCode).toBe(204);
    await turn(true);
    const asked = net.google.calls.length;
    const properties = await call('GET', '/api/search-console/properties');
    expect(properties.body).not.toContain('example.com');
    expect(net.google.calls).toHaveLength(asked);
    expect((await call('GET', '/api/search-console')).json()).toMatchObject({ clientId: '', secretSet: false, account: null });
    const back = await app.inject({ method: 'GET', url: `/api/search-console/callback?state=${state}&code=${net.google.issueCode([])}` });
    expect(back.headers.location).toBe('/settings?tab=marketing&google=expired');
    expect(world.db.select().from(alertStates).where(like(alertStates.key, 'marketing:%')).all()).toEqual([]);
    expect(mail).toHaveLength(1);
    expect([m.setupDue.size, m.sitemapsDue.size]).toEqual([0, 0]);
  });
});

describe('Marketing: Stop, or sending turned off, in the middle of its work', () => {
  const B = 'https://example.com/';
  const PAGES = Array.from({ length: 1200 }, (_, i) => `${B}p${i}/`);

  const setUp = async () => {
    const t = await marketingPanel();
    const site = addSite(t.world, 'acme', ['example.com']);
    t.m.update(site.id, { setUpAt: 1, indexNowKey: KEY });
    const stop = async () => expect((await t.call('DELETE', '/api/sites/acme/marketing/setup')).statusCode).toBe(200);
    const sendOff = async () => expect((await t.call('PUT', '/api/sites/acme/marketing', { notify: false })).statusCode).toBe(200);
    /** Do something, such as Stop, while the first request to `at` is out. */
    const during = async <T>(at: string, run: () => Promise<T>, change: () => Promise<unknown>): Promise<T> => {
      const { reached, release } = t.net.holdFirst(at);
      const running = run();
      await reached;
      await change();
      release();
      return running;
    };
    return { ...t, site, stop, sendOff, during };
  };

  it.each(['stop', 'sendOff'] as const)('sends no more pages, and pings no feed hub: %s', async (how) => {
    const t = await setUp();
    const { net, m, call, site, during } = t;
    m.queue(site, [`${B}a/`], 'changed');
    expect(await during(INDEXNOW_ENDPOINT, () => m.sendQueued(), t[how])).toEqual({ sites: 1, urls: 1, failed: 0 });
    expect([net.sent().length, net.to(GOOGLE_HUB), m.sends(site.id).map((s) => s.service)]).toEqual([1, [], ['indexnow']]);

    // To Bing, 500 at a time: the ones that went say so, and the others are not kept for later.
    await call('PUT', '/api/marketing/settings', { indexNow: false });
    await call('PUT', '/api/marketing/keys/bing', { key: FAKE_BING_KEY });
    net.bing.addSite(B);
    net.bing.quota.set('https://example.com', { daily: 5000, monthly: 5000 });
    m.update(site.id, { setUpAt: 1, notify: true, bingSite: B, bingVerified: true });
    m.queue(site, PAGES, 'changed');
    expect(await during(`${BING_API}/SubmitUrlBatch`, () => m.sendQueued(), t[how])).toEqual({ sites: 1, urls: 500, failed: 0 });
    expect(net.bing.submitted.get('https://example.com')).toHaveLength(500);
    expect(m.sends(site.id)[0]).toMatchObject({ service: 'bing', ok: true, urls: 500, message: 'Bing took 500 of 1200: sending was turned off.' });
    expect(m.queued(site.id)).toBe(0);
  });

  it('ends Send home page now at its next request on Stop, and not when sending changes is turned off', async () => {
    const { net, m, call, site, stop, sendOff, during } = await setUp();
    const now = () => call('POST', '/api/sites/acme/marketing/submit', {});
    await during(INDEXNOW_ENDPOINT, now, sendOff);
    expect(net.to(GOOGLE_HUB)).toHaveLength(1);
    m.update(site.id, { notify: true });
    await during(INDEXNOW_ENDPOINT, now, stop);
    expect([net.sent().length, net.to(GOOGLE_HUB).length]).toEqual([2, 1]);
  });

  it.each(['stop', 'sendOff'] as const)('writes no key file a site has none of yet: %s', async (how) => {
    const t = await setUp();
    const { net, m, site, webRoots } = t;
    const roots = webRoots();
    m.update(site.id, { indexNowKey: null });
    m.queue(site, [`${B}a/`], 'changed');
    // Its turn at the site's files comes after another piece of work on them.
    let release = () => undefined as void;
    const busy = m.fileTurns.take(site.id, () => new Promise<void>((resolve) => (release = resolve)));
    const sending = m.sendQueued();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await t[how]();
    release();
    await busy;
    expect(await sending).toEqual({ sites: 0, urls: 0, failed: 0 });
    expect([[...roots.of('acme').keys()], net.sent(), m.sends(site.id)]).toEqual([[], [], []]);
  });

  it('ends a set-up too: the feed hub is not pinged once its pages are out, nor the site added to Bing', async () => {
    const { world, net, call, webRoots, stop, sendOff, during } = await setUp();
    webRoots();
    net.sitemap(`${B}sitemap.xml`, [B, `${B}a/`], { robots: true });
    const again = async () => {
      const { id } = (await call('POST', '/api/sites/acme/marketing/setup')).json().job;
      world.worker.start();
      const { job } = await finished(world, id);
      await world.worker.stop();
      return job.status;
    };
    expect(await during(INDEXNOW_ENDPOINT, again, sendOff)).toBe('succeeded');
    await call('PUT', '/api/sites/acme/marketing', { notify: true });
    // Canceled as any job is: the site stays set up.
    const cancel = async () => {
      const { setupJob } = (await call('GET', '/api/sites/acme/marketing')).json();
      expect((await call('POST', `/api/jobs/${setupJob}/cancel`)).json().error.details).toEqual({ cancelRequested: true });
    };
    expect(await during(INDEXNOW_ENDPOINT, again, cancel)).toBe('canceled');
    expect(await during(INDEXNOW_ENDPOINT, again, stop)).toBe('canceled');
    expect([net.sent().length, net.to(GOOGLE_HUB)]).toEqual([3, []]);
    await call('PUT', '/api/marketing/keys/bing', { key: FAKE_BING_KEY });
    expect(await during(BING_API, again, stop)).toBe('canceled');
    expect(net.bing.calls.map((c) => c.method)).toEqual(['GET']);
  });

  describe('asking Google about its pages', () => {
    /** Three pages to ask about, and an index that fell since the day before. */
    const linked = async () => {
      const t = await setUp();
      await t.connectGoogle();
      t.net.google.properties.set('sc-domain:example.com', { permission: 'siteOwner' });
      await t.sc.link(t.site, 'sc-domain:example.com', null);
      t.world.db.insert(mktPages).values(['a', 'b', 'c'].map((p, i) => ({ siteId: t.site.id, url: `${B}${p}/`, firstSeenAt: i }))).run();
      t.world.db.insert(mktIndexDaily).values({ siteId: t.site.id, day: addDays(pacificDay(Date.now()), -1), indexed: 100, notIndexed: 0, unchecked: 0 }).run();
      const inspect = (change: () => Promise<unknown>) => t.during('https://searchconsole.googleapis.com/', () => t.task('marketing-inspect'), change);
      const asked = () => t.net.google.bodiesOf('urlInspection').map((b) => b.inspectionUrl);
      const kept = () => t.world.db.select().from(mktPages).all().filter((p) => p.inspectedAt !== null).map((p) => p.url);
      return { ...t, inspect, asked, kept };
    };

    it.each(['answers', 'refuses'])('ends on Stop, and says nothing of it: Google %s the one that is out', async (how) => {
      const { world, net, m, mail, stop, inspect, asked, kept } = await linked();
      if (how === 'refuses') net.google.inspections.set(`${B}a/`, { error: 429, message: 'Quota exceeded' });
      expect(await inspect(stop)).toEqual({ idle: true });
      expect([asked(), kept()]).toEqual([[`${B}a/`], []]);
      expect(world.db.select().from(mktIndexDaily).all()).toHaveLength(1);
      expect([mail, m.inspectSpent.size]).toEqual([[], 0]);
    });

    it.each([0, 1])('asks about no more than Settings allows a day by then: %i', async (inspectPerDay) => {
      const { world, call, inspect, asked, kept } = await linked();
      await inspect(() => call('PUT', '/api/marketing/settings', { inspectPerDay }));
      expect([asked(), kept()]).toEqual([[`${B}a/`], [`${B}a/`]]);
      // The one that was asked about counts.
      expect(world.db.select().from(mktIndexDaily).all()).toHaveLength(2);
    });
  });

  it('asks Bing no more about who links to it, and keeps nothing of what it had read', async () => {
    const { world, net, m, call, site, stop, during, task } = await setUp();
    await call('PUT', '/api/marketing/keys/bing', { key: FAKE_BING_KEY });
    net.bing.addSite(B);
    m.update(site.id, { bingSite: B, bingVerified: true });
    const links = Array.from({ length: 25 }, (_, i) => ({ url: `https://blog${i}.example.net/`, anchorText: 'Post' }));
    net.bing.linkCounts.set('https://example.com', [{ url: B, count: links.length }]);
    net.bing.urlLinks.set('https://example.com', links);
    expect(await during(`${BING_API}/GetUrlLinks`, () => task('marketing-bing'), stop)).toEqual({ idle: true });
    expect(net.to(`${BING_API}/GetUrlLinks`)).toHaveLength(1);
    expect([world.db.select().from(mktBacklinks).all(), m.row(site.id)!.linksReadAt]).toEqual([[], null]);
    // By hand it is read on, set up or not.
    expect((await call('POST', '/api/sites/acme/marketing/bing/sync')).statusCode).toBe(200);
    expect(world.db.select().from(mktBacklinks).all()).toHaveLength(25);
  });

  it.each([
    ['marketing-sitemaps', 'https://one.example.com/'],
    ['marketing-checks', 'https://one.example.com/'],
    ['marketing-watch', 'https://one.example.com/'],
    ['marketing-bing', BING_API],
    ['marketing-speed', CRUX.record],
  ])('asks nothing about a site stopped while the one before it had its turn: %s', async (key, at) => {
    const t = await marketingPanel();
    await t.call('PUT', '/api/marketing/keys/bing', { key: FAKE_BING_KEY });
    await t.call('PUT', '/api/marketing/keys/google', { key: GOOGLE_KEY });
    for (const slug of ['one', 'two']) {
      const home = `https://${slug}.example.com/`;
      t.net.bing.addSite(home);
      t.m.update(addSite(t.world, slug, [`${slug}.example.com`]).id, { setUpAt: 1, indexNowKey: KEY, bingSite: home, bingVerified: true });
    }
    const about = (slug: string) => t.net.calls.filter((c) => `${decodeURIComponent(c.url)} ${String(c.init?.body)}`.includes(`${slug}.example.com`)).length;
    const { reached, release } = t.net.holdFirst(at);
    const running = t.task(key);
    await reached;
    await t.call('DELETE', '/api/sites/two/marketing/setup');
    release();
    await running;
    expect([about('one') > 0, about('two')]).toEqual([true, 0]);
  });
});

describe('Marketing: Stop while a site is set up again', () => {
  const setUp = async () => {
    const t = await marketingPanel();
    const roots = t.webRoots();
    const site = addSite(t.world, 'acme', ['example.com']);
    t.m.update(site.id, { setUpAt: 1, setUpBy: 'admin', indexNowKey: KEY });
    t.net.pages.set('https://example.com/', { body: HOME });
    t.net.sitemap('https://example.com/sitemap.xml', ['https://example.com/', 'https://example.com/a/'], { robots: true });
    /** Queue Set up again, and do something while it reads robots.txt. */
    const during = async (meanwhile: () => Promise<unknown>) => {
      const { reached, release } = t.net.holdFirst('https://example.com/robots.txt');
      const queued = await t.call('POST', '/api/sites/acme/marketing/setup');
      t.world.worker.start();
      await reached;
      await meanwhile();
      release();
      const done = await finished(t.world, queued.json().job.id);
      await t.world.worker.stop();
      return done;
    };
    return { ...t, roots, site, during };
  };

  it('stays stopped, and nothing is sent', async () => {
    const { world, net, m, call, site, during } = await setUp();
    const { job } = await during(async () => {
      const stopped = await call('DELETE', '/api/sites/acme/marketing/setup');
      expect(stopped.json()).toMatchObject({ setUpAt: null });
    });
    expect(job.status).toBe('canceled');
    expect(m.row(site.id)).toMatchObject({ setUpAt: null, setUpBy: null });
    expect(net.sent()).toEqual([]);

    // One that only waits, as after a domain change, does not start either.
    m.update(site.id, { setUpAt: 1 });
    await world.core.hooks.emitAndWait('site.domainsChanged', { siteId: site.id, slug: 'acme', before: ['example.com'], after: ['example.org'] });
    expect(m.setupDue.has(site.id)).toBe(true);
    await call('DELETE', '/api/sites/acme/marketing/setup');
    await m.startSetups();
    expect(world.db.select().from(jobs).all()).toHaveLength(1);
  });

  it('sends nothing when sending was turned off meanwhile, and stays set up', async () => {
    const { net, m, call, site, during } = await setUp();
    const { job, log } = await during(async () => {
      expect((await call('PUT', '/api/sites/acme/marketing', { notify: false })).statusCode).toBe(200);
    });
    expect([job.status, job.error]).toEqual(['succeeded', null]);
    expect(log).toContain('Send changed pages is off for this site, so no pages were sent.');
    expect(net.sent()).toEqual([]);
    expect(m.row(site.id)).toMatchObject({ notify: false, setUpBy: 'admin' });
    expect(m.row(site.id)!.setUpAt).toBeGreaterThan(1);
  });
});
