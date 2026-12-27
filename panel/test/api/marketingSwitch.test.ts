/**
 * What the Marketing module leaves behind, and what it does not: switched off in the middle of its
 * work, its data deleted, a site stopped while it is set up, a proof removed.
 */
import { Readable } from 'node:stream';
import { like } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { alertStates, jobs, sites } from '../../src/db/schema.js';
import { ModuleOffError } from '../../src/lib/errors.js';
import { ANTHROPIC_URL } from '../../src/modules/marketing/ai/anthropic.js';
import { OPENAI_URL } from '../../src/modules/marketing/ai/openai.js';
import { alertKey } from '../../src/modules/marketing/alerts.js';
import { BING_API } from '../../src/modules/marketing/bing/client.js';
import { readBacklinks } from '../../src/modules/marketing/bing/view.js';
import { runChecks } from '../../src/modules/marketing/checks.js';
import { CRUX } from '../../src/modules/marketing/google/crux.js';
import { PAGESPEED_URL } from '../../src/modules/marketing/google/pagespeed.js';
import { addDays, pacificDay } from '../../src/modules/marketing/google/searchConsole.js';
import { INDEXNOW_ENDPOINT } from '../../src/modules/marketing/indexnow.js';
import { readSitePages } from '../../src/modules/marketing/pages.js';
import { mktAiRuns, mktBacklinks, mktBingDaily, mktIndexDaily, mktPages, mktQueue, mktSends, mktSites, mktSpeed, mktWatch } from '../../src/modules/marketing/schema.js';
import { watchSite } from '../../src/modules/marketing/watch.js';
import { GOOGLE_HUB } from '../../src/modules/marketing/websub.js';
import { FAKE_BING_KEY, type FakeBingSite } from '../bingFake.js';
import { FakeDnsProvider, waitFor } from '../helpers.js';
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
    const indexNowOff = async () => expect((await t.call('PUT', '/api/marketing/settings', { indexNow: false })).statusCode).toBe(200);
    /** An API key saved in Settings, or removed. */
    const key = async (name: string, value: string | null) => expect((await t.call('PUT', `/api/marketing/keys/${name}`, { key: value })).statusCode).toBe(200);
    /** Do something, such as Stop, while the first request to `at` is out, or the first `n` side by side. */
    const during = async <T>(at: string | RegExp, run: () => Promise<T>, change: () => Promise<unknown>, n = 1): Promise<T> => {
      const { reached, release } = t.net.holdFirst(at, n);
      const running = run();
      await reached;
      await change();
      release();
      return running;
    };
    /** The same, and the requests made once `change` had answered. */
    const after = async <T>(at: string | RegExp, run: () => Promise<T>, change: () => Promise<unknown>): Promise<{ result: T; asked: string[] }> => {
      let before = 0;
      const result = await during(at, run, async () => {
        await change();
        before = t.net.calls.length;
      });
      return { result, asked: t.net.calls.slice(before).map((c) => c.url) };
    };
    let jobId = 0;
    /** A job of the site's a person asks for, and runs: how it ended, and its log. */
    const runJob = async (path: string, body?: object) => {
      jobId = (await t.call('POST', `/api/sites/acme/${path}`, body)).json().job.id;
      t.world.worker.start();
      const done = await finished(t.world, jobId);
      await t.world.worker.stop();
      return done;
    };
    /** Canceled as any job is: the site stays set up. */
    const cancelJob = async () => expect((await t.call('POST', `/api/jobs/${jobId}/cancel`)).json().error.details).toEqual({ cancelRequested: true });
    const setUpAgain = () => runJob('marketing/setup');
    /** With all there is to ask about it: its sitemap and pages, Search Console, Bing, and the Google API key. */
    const inUse = async () => {
      t.webRoots();
      t.net.pages.set(B, { body: HOME.replace('</head>', '<meta property="og:image" content="/share.png"></head>') });
      t.net.sitemap(`${B}sitemap.xml`, [B, `${B}a/`], { robots: true });
      await key('google', GOOGLE_KEY);
      await key('bing', FAKE_BING_KEY);
      t.net.bing.addSite(B);
      t.net.bing.traffic.set('https://example.com', [{ day: pacificDay(Date.now()), clicks: 3, impressions: 30 }]);
      t.net.bing.linkCounts.set('https://example.com', [{ url: B, count: 2 }]);
      t.m.update(site.id, { bingSite: B, bingVerified: true });
      await t.connectGoogle();
      t.net.google.properties.set('sc-domain:example.com', { permission: 'siteOwner' });
      await t.sc.link(site, 'sc-domain:example.com', null);
    };
    return { ...t, site, stop, sendOff, indexNowOff, key, during, after, runJob, cancelJob, setUpAgain, inUse };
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

  it.each(['stop', 'sendOff', 'indexNowOff'] as const)('writes no key file a site has none of yet: %s', async (how) => {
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
    const { net, call, webRoots, stop, sendOff, during, setUpAgain, cancelJob } = await setUp();
    webRoots();
    net.sitemap(`${B}sitemap.xml`, [B, `${B}a/`], { robots: true });
    const again = async () => (await setUpAgain()).job.status;
    expect(await during(INDEXNOW_ENDPOINT, again, sendOff)).toBe('succeeded');
    await call('PUT', '/api/sites/acme/marketing', { notify: true });
    expect(await during(INDEXNOW_ENDPOINT, again, cancelJob)).toBe('canceled');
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

    it('asks nothing once the access is renewed, when Settings allows none a day by then', async () => {
      const { sc, call, during, task, asked } = await linked();
      Object.assign(sc, { access: null });
      const none = () => call('PUT', '/api/marketing/settings', { inspectPerDay: 0 });
      expect(await during('https://oauth2.googleapis.com/token', () => task('marketing-inspect'), none)).toEqual({ idle: true });
      expect(asked()).toEqual([]);
    });
  });

  it.each([25, 5])('asks Bing no more about who links to it, and keeps nothing of what it had read: %i links, 10 at a time', async (count) => {
    const { world, net, m, call, site, stop, during, task } = await setUp();
    await call('PUT', '/api/marketing/keys/bing', { key: FAKE_BING_KEY });
    net.bing.addSite(B);
    m.update(site.id, { bingSite: B, bingVerified: true });
    const links = Array.from({ length: count }, (_, i) => ({ url: `https://blog${i}.example.net/`, anchorText: 'Post' }));
    net.bing.linkCounts.set('https://example.com', [{ url: B, count: links.length }]);
    net.bing.urlLinks.set('https://example.com', links);
    expect(await during(`${BING_API}/GetUrlLinks`, () => task('marketing-bing'), stop)).toEqual({ idle: true });
    expect(net.to(`${BING_API}/GetUrlLinks`)).toHaveLength(1);
    expect([world.db.select().from(mktBacklinks).all(), m.row(site.id)!.linksReadAt]).toEqual([[], null]);
    // By hand it is read on, set up or not.
    expect((await call('POST', '/api/sites/acme/marketing/bing/sync')).statusCode).toBe(200);
    expect(world.db.select().from(mktBacklinks).all()).toHaveLength(count);
  });

  const HOME_PAGE = /^https:\/\/example\.com\/$/;
  /** Claude's answer when it pauses its turn: the panel sends it back to go on. */
  const PAUSED = { model: 'claude', stop_reason: 'pause_turn', content: [] };

  it.each<[string, string | RegExp]>([
    ['marketing-sitemaps', `${B}robots.txt`],
    ['marketing-checks', `${B}robots.txt`],
    ['marketing-checks', HOME_PAGE],
    ['marketing-checks', `${B}${KEY}.txt`],
    ['marketing-watch', 'https://www.googleapis.com/webmasters/'],
    ['marketing-watch', HOME_PAGE],
    ['marketing-speed', CRUX.record],
    ['marketing-speed', CRUX.history],
    ['marketing-bing', `${BING_API}/GetRankAndTrafficStats`],
  ])('ends its scheduled work on Stop at the next request, and keeps nothing of it: %s, at %s', async (key, at) => {
    const { world, m, mail, site, stop, after, inUse, task } = await setUp();
    await inUse();
    expect(await after(at, () => task(key), stop)).toEqual({ result: { idle: true }, asked: [] });
    expect(m.row(site.id)).toMatchObject({ sitemapsReadAt: null, checks: null, checkedAt: null, watchedAt: null, linksReadAt: null });
    for (const table of [mktPages, mktQueue, mktSends, mktWatch, mktSpeed, mktBingDaily, mktBacklinks, alertStates]) expect(world.db.select().from(table).all()).toEqual([]);
    expect(mail).toEqual([]);
  });

  it('does not ask a robots.txt that did not answer again once it is stopped', async () => {
    const { net, m, site, stop, after, task } = await setUp();
    net.failing.set(`${B}robots.txt`, 1);
    expect(await after(`${B}robots.txt`, () => task('marketing-checks'), stop)).toEqual({ result: { idle: true }, asked: [] });
    expect(m.row(site.id)!.checks).toBeNull();
  });

  it.each<string | RegExp>([`${B}robots.txt`, HOME_PAGE, `${B}${KEY}.txt`])('ends a set-up on Stop at its next request, within a step too: at %s', async (at) => {
    const { m, site, stop, after, setUpAgain, inUse } = await setUp();
    await inUse();
    const { result, asked } = await after(at, setUpAgain, stop);
    expect([result.job.status, result.job.error, asked]).toEqual(['canceled', null, []]);
    expect(m.row(site.id)).toMatchObject({ setUpAt: null, checks: null });
  });

  it.each<[string, string | RegExp, string[]]>([
    ['it was verified, and is not put in the account any more', 'https://www.googleapis.com/siteVerification/v1/webResource', []],
    ['it was linked, and its numbers are not fetched', /\/searchAnalytics/, [B]],
  ])('ends an add to Search Console at its next request once its job is canceled: %s', async (_, at, added) => {
    const { net, after, runJob, cancelJob, connectGoogle, webRoots } = await setUp();
    webRoots();
    await connectGoogle();
    net.google.verifiable.add(B);
    const { result, asked } = await after(at, () => runJob('search-console/add', { method: 'file' }), cancelJob);
    expect([result.job.status, asked, [...net.google.properties.keys()]]).toEqual(['canceled', [], added]);
  });

  it('takes nothing for an answer of a robots.txt it did not ask any more', async () => {
    const { net, call, during, setUpAgain, cancelJob, inUse } = await setUp();
    await inUse();
    net.sitemap(`${B}sitemap_index.xml`, [B], { robots: true });
    // Google has the sitemap, and says which ones it has.
    expect((await during(/\/sitemaps$/, setUpAgain, cancelJob)).job.status).toBe('canceled');
    expect((await call('GET', '/api/sites/acme/search-console/sitemaps')).json().suggested).toBe(`${B}sitemap_index.xml`);
  });

  it.each([
    ['an AI service is not asked to go on with its answer', ANTHROPIC_URL, 'marketing/ai/ask'],
    ['a speed test has not failed', PAGESPEED_URL, 'marketing/speed/test'],
  ])('ends any other job there too, and keeps nothing of it: %s', async (_, at, path) => {
    const { world, net, call, key, after, runJob, cancelJob } = await setUp();
    await key('google', GOOGLE_KEY);
    await key('anthropic', 'sk-ant-test-only-key');
    net.ai.set(new URL(ANTHROPIC_URL).origin, () => Response.json(PAUSED));
    await call('POST', '/api/sites/acme/marketing/ai/prompts', { prompt: 'a question' });
    const { result, asked } = await after(at, () => runJob(path), cancelJob);
    expect([result.job.status, result.job.error, asked]).toEqual(['canceled', null, []]);
    for (const table of [mktAiRuns, mktSpeed]) expect(world.db.select().from(table).all()).toEqual([]);
  });

  it('does not ask an AI service to go on with its answer to a question that was removed, and asks the next one', async () => {
    const { world, net, call, key, after, runJob } = await setUp();
    await key('anthropic', 'sk-ant-test-only-key');
    net.ai.set(new URL(ANTHROPIC_URL).origin, () => Response.json(PAUSED));
    const add = async (prompt: string) => (await call('POST', '/api/sites/acme/marketing/ai/prompts', { prompt })).json().answers.prompts.at(-1).id as number;
    const [first] = [await add('the first question'), await add('the second question')];
    const { result, asked } = await after(ANTHROPIC_URL, () => runJob('marketing/ai/ask'), () => call('DELETE', `/api/sites/acme/marketing/ai/prompts/${first}`));
    expect(result.job.status).toBe('succeeded');
    // The second is paused as often as the panel takes: the first has no request after its removal.
    const about = (question: string) => net.calls.filter((c) => c.url === ANTHROPIC_URL && String(c.init?.body).includes(question)).length;
    expect([about('the first question'), about('the second question') > 1, asked.length]).toEqual([1, true, about('the second question')]);
    expect(world.db.select().from(mktAiRuns).all().every((r) => r.promptId !== first)).toBe(true);
  });

  it.each([1, 2])('keeps the results from before when a speed test is canceled while Google sends its own: %i of the two on their way', async (n) => {
    const { net, call, key, during, runJob, cancelJob } = await setUp();
    await key('google', GOOGLE_KEY);
    let score = 0.9;
    net.ai.set(new URL(PAGESPEED_URL).origin, () => Response.json({ lighthouseResult: { categories: { performance: { score } } } }));
    const test = async () => (await runJob('marketing/speed/test')).job;
    const view = async () => (await call('GET', '/api/sites/acme/marketing/speed')).json();
    expect((await test()).status).toBe('succeeded');
    const before = await view();
    expect([before.lab.mobile.performance, before.lab.desktop.performance]).toEqual([90, 90]);
    score = 0.2;
    const { status, error } = await during(PAGESPEED_URL, test, cancelJob, n);
    expect([status, error]).toEqual(['canceled', null]);
    expect(await view()).toEqual(before);
  });

  it('ends a job as canceled also when nothing was left to ask', async () => {
    const { world, net, during, inUse, setUpAgain, cancelJob } = await setUp();
    await inUse();
    net.pages.set(`${B}robots.txt`, { body: 'User-agent: *\nDisallow: /\n', contentType: 'text/plain' });
    // The last thing a set-up does is to email what its checks found.
    world.core.mail.notifyOperator = async () => {
      await net.fetch('https://mail.example.net/');
      return true;
    };
    expect((await during('https://mail.example.net/', setUpAgain, cancelJob)).job.status).toBe('canceled');
  });

  it('goes on with what a person asked for: Check now, on a site stopped meanwhile', async () => {
    const { m, call, site, stop, after, inUse } = await setUp();
    await inUse();
    const { result, asked } = await after(HOME_PAGE, () => call('POST', '/api/sites/acme/marketing/check'), stop);
    expect(result.statusCode).toBe(200);
    expect(asked).toContain(`${B}${KEY}.txt`);
    expect(m.checksOf(site).map((c) => c.id)).toContain('safe-browsing');
  });

  describe('or a set-up, which sends all of the pages itself', () => {
    /** A PHP site whose pages go to Bing, which takes four more today. One of the three in its sitemap changed since that was read. */
    const changed = async () => {
      const t = await setUp();
      t.world.db.update(sites).set({ app: 'php' }).run();
      t.webRoots();
      await t.indexNowOff();
      await t.key('bing', FAKE_BING_KEY);
      t.net.bing.addSite(B);
      t.net.bing.quota.set('https://example.com', { daily: 4, monthly: 100 });
      t.m.update(t.site.id, { bingSite: B, bingVerified: true });
      const list = (day: string) => t.net.sitemap(`${B}sitemap.xml`, [B, { loc: `${B}a/`, lastmod: day }, `${B}b/`], { robots: true });
      list('2026-12-01');
      await readSitePages(t.m, t.site, { send: 'none' });
      list('2026-12-02');
      const taken = () => t.net.bing.submitted.get('https://example.com') ?? [];
      const left = () => t.net.bing.quota.get('https://example.com')!.daily;
      return { ...t, taken, left };
    };
    const none = { sites: 0, urls: 0, failed: 0 };

    it.each(['Bing', 'IndexNow'])('sends each page once: those that wait go with the set-up, to %s', async (where) => {
      const { net, m, call, site, during, setUpAgain, taken, left } = await changed();
      if (where === 'IndexNow') await call('PUT', '/api/marketing/settings', { indexNow: true });
      const { job } = await during(`${BING_API}/GetUserSites`, setUpAgain, async () => {
        expect(m.queued(site.id)).toBe(1);
        expect(await m.sendQueued()).toEqual(none);
      });
      const went = where === 'Bing' ? [taken()] : net.sent().map((body) => body.urlList);
      expect([job.status, went.map((urls) => [...urls].sort()), m.queued(site.id)]).toEqual(['succeeded', [[B, `${B}a/`, `${B}b/`]], 0]);
      expect(left()).toBe(where === 'Bing' ? 1 : 4);
    });

    it('has what changed go right after the home page, as Bing may take no more before the last one', async () => {
      const { net, m, site, setUpAgain, taken } = await changed();
      // One that no sitemap lists yet waits longest.
      m.queue(site, [`${B}z/`], 'changed');
      net.bing.quota.set('https://example.com', { daily: 3, monthly: 100 });
      const { log } = await setUpAgain();
      expect([taken(), m.queued(site.id)]).toEqual([[B, `${B}z/`, `${B}a/`], 0]);
      expect(log).toContain("Bing took 3 of 4 pages: the site's quota for today is used up. It finds the others in the sitemap.");
    });

    it('neither sends nor counts a page of the address the site moved from, which the next tick drops', async () => {
      const { world, m, site, setUpAgain, taken } = await changed();
      world.db.insert(mktQueue).values({ siteId: site.id, url: 'https://old.example.com/a/', kind: 'changed', queuedAt: 1 }).run();
      const { log } = await setUpAgain();
      expect(taken()).toEqual([B, `${B}a/`, `${B}b/`]);
      expect(log).toContain('Told the search engines about 3 pages.');
      expect([await m.sendQueued(), m.queued(site.id)]).toEqual([none, 0]);
    });

    it('sends as many as go at once, and the others wait', async () => {
      const { net, m, call, site, setUpAgain } = await changed();
      await call('PUT', '/api/marketing/settings', { indexNow: true });
      m.queue(site, Array.from({ length: 10_000 }, (_, i) => `${B}p${i}/`), 'changed');
      await setUpAgain();
      expect([net.sent().map((body) => body.urlList.length), m.queued(site.id)]).toEqual([[10_000], 1]);
    });

    it('leaves what changes once it has picked its pages for the next tick', async () => {
      const { m, site, during, setUpAgain, taken } = await changed();
      await during(`${BING_API}/SubmitUrlBatch`, setUpAgain, async () => {
        m.queue(site, [`${B}new/`], 'changed');
        expect(await m.sendQueued()).toEqual(none);
      });
      expect([taken().length, m.queued(site.id)]).toEqual([3, 1]);
      expect(await m.sendQueued()).toEqual({ sites: 1, urls: 1, failed: 0 });
      expect(taken().at(-1)).toBe(`${B}new/`);
    });

    it('ends a send that is under way when it is asked for, which is no failure, and what waits goes on its own once it is canceled', async () => {
      const { m, site, call, during, taken } = await toBing();
      let jobId = 0;
      const ask = async () => {
        jobId = (await call('POST', '/api/sites/acme/marketing/setup')).json().job.id;
      };
      expect(await during(`${BING_API}/SubmitUrlBatch`, () => m.sendQueued(), ask)).toEqual({ sites: 1, urls: 500, failed: 0 });
      expect([taken(), m.queued(site.id)]).toEqual([500, 700]);
      expect(m.sends(site.id).map((s) => [s.ok, s.message])).toEqual([[true, 'Bing took 500 of 1200: the setup sends the others.']]);
      expect(await m.sendQueued()).toEqual(none);
      await call('POST', `/api/jobs/${jobId}/cancel`);
      expect(await m.sendQueued()).toEqual({ sites: 1, urls: 700, failed: 0 });
    });

    it('has pages wait for one that is about to start too, as after a move', async () => {
      const { world, m, site, task, taken } = await changed();
      m.queue(site, [`${B}a/`], 'changed');
      m.setupDue.add(site.id);
      expect(await task('marketing-notify')).toEqual({ idle: true });
      const [job] = world.db.select().from(jobs).all();
      world.worker.start();
      await finished(world, job!.id);
      await world.worker.stop();
      expect([taken().sort(), m.queued(site.id)]).toEqual([[B, `${B}a/`, `${B}b/`], 0]);
    });
  });

  /** 1,200 pages waiting to go to Bing, which takes 500 at a time. */
  const toBing = async () => {
    const t = await setUp();
    await t.indexNowOff();
    await t.key('bing', FAKE_BING_KEY);
    t.net.bing.addSite(B);
    t.net.bing.quota.set('https://example.com', { daily: 5000, monthly: 5000 });
    t.m.update(t.site.id, { bingSite: B, bingVerified: true });
    t.m.queue(t.site, PAGES, 'changed');
    const taken = () => t.net.bing.submitted.get('https://example.com')?.length ?? 0;
    return { ...t, taken };
  };

  describe('or a service turned off in Settings', () => {
    const NEW_KEY = 'F'.repeat(32);
    /** Where Google says what proves to it that a site is the account's. */
    const TOKEN = 'https://www.googleapis.com/siteVerification/v1/token';
    it('sends Bing no more pages once its key is removed: they wait, and go with the next key', async () => {
      const { m, site, key, during, taken } = await toBing();
      const remove = () => key('bing', null);
      expect(await during(`${BING_API}/GetUrlSubmissionQuota`, () => m.sendQueued(), remove)).toEqual({ sites: 0, urls: 0, failed: 0 });
      expect([taken(), m.queued(site.id), m.sends(site.id)]).toEqual([0, 1200, []]);
      // The site did not fail, so it has nothing to wait out.
      await key('bing', FAKE_BING_KEY);
      expect(await during(`${BING_API}/SubmitUrlBatch`, () => m.sendQueued(), remove)).toEqual({ sites: 1, urls: 500, failed: 0 });
      expect([taken(), m.queued(site.id)]).toEqual([500, 700]);
      expect(m.sends(site.id).map((s) => [s.ok, s.urls, s.message])).toEqual([[true, 500, 'Bing took 500 of 1200: the Bing key was changed or removed.']]);
      await key('bing', FAKE_BING_KEY);
      expect(await m.sendQueued()).toEqual({ sites: 1, urls: 700, failed: 0 });
      expect([taken(), m.queued(site.id)]).toEqual([1200, 0]);
    });

    it.each(['refused', 'used up for today'])('goes on with the key that took its place, and holds nothing Bing said of the old one against the site: %s', async (said) => {
      const { net, m, site, key, during } = await toBing();
      if (said === 'refused') net.bing.apiKey = NEW_KEY;
      else net.bing.quota.set('https://example.com', { daily: 0, monthly: 0 });
      const replace = async () => {
        await key('bing', NEW_KEY);
        net.bing.apiKey = NEW_KEY;
        net.bing.quota.set('https://example.com', { daily: 5000, monthly: 5000 });
      };
      expect(await during(`${BING_API}/GetUrlSubmissionQuota`, () => m.sendQueued(), replace)).toEqual({ sites: 1, urls: 1200, failed: 0 });
      expect(net.to(`${BING_API}/SubmitUrlBatch`).map((url) => new URL(url).searchParams.get('apikey'))).toEqual([NEW_KEY, NEW_KEY, NEW_KEY]);
      expect(m.sends(site.id).map((s) => [s.ok, s.urls])).toEqual([[true, 1200]]);
    });

    it('holds what Bing said of the old key against neither the new one nor the site', async () => {
      const { net, m, call, site, key, during, inUse } = await setUp();
      await inUse();
      // Bing refuses the old one.
      net.bing.apiKey = NEW_KEY;
      const sync = () => call('POST', '/api/sites/acme/marketing/bing/sync');
      const view = () => call('GET', '/api/sites/acme/marketing/bing');
      const problems = async () => [(await call('GET', '/api/marketing/settings')).json().keys.bing.problem, m.row(site.id)!.bingSyncError];
      for (const ask of [sync, view]) {
        await key('bing', FAKE_BING_KEY);
        await during(`${BING_API}/`, ask, () => key('bing', NEW_KEY), ask === sync ? 2 : 4);
        expect(await problems()).toEqual([null, null]);
      }
      // Nor is that view kept: the next one asks with the new key.
      expect(m.bingLive.size).toBe(0);
      // Said of the one Settings has, it shows.
      await key('bing', FAKE_BING_KEY);
      await sync();
      const refused = expect.stringContaining('Bing refused the API key');
      expect(await problems()).toEqual([refused, refused]);
      // Nor does it stay with the site once another is saved.
      await key('bing', NEW_KEY);
      expect(await problems()).toEqual([null, null]);
    });

    describe('a Bing key of another account', () => {
      const NOT_ITS = "Bing does not let this API key use the site: it is not among the key's verified sites.";
      /** Pages wait for Bing, and the site's account there has it verified. `use`: Bing has this key, its account these sites, and Settings gets it. */
      const accounts = async () => {
        const t = await toBing();
        const own = new Map(t.net.bing.sites);
        const at = (apiKey: string, has = new Map<string, FakeBingSite>()) => Object.assign(t.net.bing, { apiKey, sites: has });
        const use = async (apiKey: string, has?: Map<string, FakeBingSite>) => {
          at(apiKey, has);
          await t.key('bing', apiKey);
        };
        const view = async () => (await t.call('GET', '/api/sites/acme/marketing/bing')).json();
        const verified = async () => [t.m.row(t.site.id)!.bingVerified, (await view()).verified];
        return { ...t, own, at, use, view, verified };
      };

      it('has the site as not verified from the start when its account has not, sends nothing to it, and is back with its own key', async () => {
        const { net, m, site, use, verified, own } = await accounts();
        await use(NEW_KEY);
        expect(await verified()).toEqual([false, false]);
        const asked = net.bing.calls.length;
        expect(await m.sendQueued()).toEqual({ sites: 0, urls: 0, failed: 0 });
        expect([net.bing.calls.length - asked, m.queued(site.id), m.sends(site.id)]).toEqual([0, 1200, []]);
        await use(FAKE_BING_KEY, own);
        expect(await verified()).toEqual([true, true]);
        expect(await m.sendQueued()).toEqual({ sites: 1, urls: 1200, failed: 0 });
      });

      it('needs no set-up when its account has the site too, however it is written there', async () => {
        const { m, site, use, verified, own } = await accounts();
        await use(NEW_KEY, new Map([...own].map(([k, s]) => [k, { ...s, url: 'https://Example.com' }])));
        expect([await verified(), m.row(site.id)!.bingSite]).toEqual([[true, true], 'https://Example.com']);
        expect(await m.sendQueued()).toEqual({ sites: 1, urls: 1200, failed: 0 });
      });

      it('is told of it by a refused read of who links to the site too', async () => {
        const { m, site, at, verified } = await accounts();
        at(FAKE_BING_KEY);
        await expect(readBacklinks(m, site)).rejects.toThrow(NOT_ITS);
        expect(await verified()).toEqual([false, false]);
      });

      it.each(['a send', 'the view', 'Fetch now'])('is told of the site when Bing refuses it, whatever asks first, and no more after that: %s', async (what) => {
        const { net, m, site, call, at, view, verified, setUpAgain, webRoots } = await accounts();
        webRoots();
        // Taken out of the account at Bing: the panel hears of it only by asking.
        at(FAKE_BING_KEY);
        if (what === 'a send') {
          expect(await m.sendQueued()).toEqual({ sites: 0, urls: 0, failed: 1 });
          expect(m.sends(site.id).map((s) => [s.ok, s.urls, s.message])).toEqual([[false, 1200, NOT_ITS]]);
        } else {
          const answer = what === 'the view' ? await view() : (await call('POST', '/api/sites/acme/marketing/bing/sync')).json();
          expect(answer).toMatchObject({ verified: false, syncError: null });
        }
        expect(await verified()).toEqual([false, false]);
        const asked = net.bing.calls.length;
        expect(await m.sendQueued(Date.now() + 3 * 3600_000)).toEqual({ sites: 0, urls: 0, failed: 0 });
        await view();
        expect(net.bing.calls).toHaveLength(asked);
        // Set up again it is verified, and the view asks anew: nothing of the refusal is kept.
        net.bing.verifiable.add('https://example.com');
        net.bing.queries.set('https://example.com', [{ key: 'acme', day: '2026-12-01', clicks: 1, impressions: 9 }]);
        await setUpAgain();
        expect(await view()).toMatchObject({ verified: true, liveError: null, queries: [{ key: 'acme' }] });
      });

      it.each(['a send', 'the view'])('shows as refused in Settings once Bing takes the key no more, which it did when it was saved: %s', async (what) => {
        const { m, call, at, view, verified } = await accounts();
        const problem = async () => (await call('GET', '/api/marketing/settings')).json().keys.bing.problem;
        expect(await problem()).toBeNull();
        at(NEW_KEY);
        await (what === 'a send' ? m.sendQueued() : view());
        expect(await problem()).toContain('Bing refused the API key');
        // That says nothing of the site.
        expect(await verified()).toEqual([true, true]);
      });

      it.each(['has it verified all the same', 'does not say'])('leaves the site as it was when Bing refuses it something, and %s', async (says) => {
        const { net, m, site, call, verified } = await accounts();
        const { fetch } = net.bing;
        // As to a user of the account who may not do everything.
        net.bing.fetch = async (url, init) => {
          if (/\/(GetUrlSubmissionQuota|GetCrawlStats)/.test(url)) return Response.json({ ErrorCode: 14, Message: 'ERROR!!! NotAuthorized' }, { status: 400 });
          return says === 'does not say' && url.includes('/GetUserSites') ? new Response('', { status: 503 }) : fetch(url, init);
        };
        expect(await m.sendQueued()).toEqual({ sites: 0, urls: 0, failed: 1 });
        expect([net.to(`${BING_API}/GetUserSites`).length > 0, await verified(), m.queued(site.id)]).toEqual([true, [true, true], 1200]);
        expect((await call('POST', '/api/sites/acme/marketing/bing/sync')).json()).toMatchObject({ verified: true, syncError: NOT_ITS });
      });

      it.each(['replaced by one Bing does not answer', 'of a site that is deleted'])('keeps nothing that Bing said by then: the key is %s', async (what) => {
        const { world, net, m, site, key, during, at } = await accounts();
        const { fetch } = net.bing;
        at(NEW_KEY);
        const meanwhile = async () => {
          if (what === 'of a site that is deleted') return void world.db.delete(sites).run();
          net.bing.fetch = async () => new Response('', { status: 503 });
          await key('bing', FAKE_BING_KEY);
          net.bing.fetch = fetch;
        };
        await during(`${BING_API}/GetUserSites`, () => key('bing', NEW_KEY), meanwhile);
        expect(m.row(site.id)?.bingVerified).toBe(what === 'of a site that is deleted' ? undefined : true);
      });

      it('is not taken to have verified a site that a set-up had the account before verify, when the key came in between', async () => {
        const { net, m, site, during, setUpAgain, webRoots, use, own } = await accounts();
        webRoots();
        net.bing.verifiable.add('https://example.com');
        await use(FAKE_BING_KEY, new Map([...own].map(([k, s]) => [k, { ...s, verified: false }])));
        const { log } = await during(`${BING_API}/VerifySite`, setUpAgain, () => use(NEW_KEY));
        expect(log).toContain('The Bing key was changed or removed, so the rest of Bing was left out.');
        expect(m.row(site.id)!.bingVerified).toBe(false);
      });

      it('has the site verified once it is set up there, also when Bing was asked before that what the account has, and answers after', async () => {
        const { net, m, site, during, setUpAgain, webRoots, key, at } = await accounts();
        webRoots();
        net.bing.verifiable.add('https://example.com');
        at(NEW_KEY);
        const setUp = async () => expect((await setUpAgain()).log).toContain('Bing verified the site.');
        await during(`${BING_API}/GetUserSites`, () => key('bing', NEW_KEY), setUp);
        expect(m.row(site.id)!.bingVerified).toBe(true);
      });

      it('says at once when Bing does not take the key, and asks nothing while no site is in Bing', async () => {
        const { net, m, site, call, verified } = await accounts();
        const saved = await call('PUT', '/api/marketing/keys/bing', { key: NEW_KEY });
        expect(saved.json().keys.bing).toEqual({ set: true, problem: expect.stringContaining('Bing refused the API key') });
        expect(await verified()).toEqual([true, true]);
        m.update(site.id, { bingSite: null, bingVerified: false });
        net.bing.calls = [];
        await call('PUT', '/api/marketing/keys/bing', { key: FAKE_BING_KEY });
        expect(net.bing.calls).toEqual([]);
      });
    });

    it.each(['nowhere else', 'to Bing'])('sends IndexNow nothing when it is turned off while the key file is written: the pages go %s', async (where) => {
      const { net, m, indexNowOff, site, key, webRoots } = await setUp();
      const roots = webRoots();
      if (where === 'to Bing') {
        await key('bing', FAKE_BING_KEY);
        net.bing.addSite(B);
        m.update(site.id, { bingSite: B, bingVerified: true });
      }
      m.update(site.id, { indexNowKey: null });
      m.queue(site, [`${B}a/`], 'changed');
      const { reached, release } = roots.holdWrite();
      const sending = m.sendQueued();
      await reached;
      await indexNowOff();
      release();
      const sent = where === 'to Bing' ? 1 : 0;
      expect(await sending).toEqual({ sites: sent, urls: sent, failed: 0 });
      expect([net.sent(), net.bing.submitted.get('https://example.com')?.length ?? 0, m.queued(site.id)]).toEqual([[], sent, 1 - sent]);
      expect(m.sends(site.id).map((s) => [s.service, s.ok])).toEqual(sent ? [['bing', true]] : []);
    });

    it('writes no key file in a set-up that waited for its turn at the files until then, and does the rest', async () => {
      const { net, m, indexNowOff, site, setUpAgain, webRoots } = await setUp();
      const roots = webRoots();
      m.update(site.id, { indexNowKey: null });
      let release = () => undefined as void;
      const busy = m.fileTurns.take(site.id, () => new Promise<void>((resolve) => (release = resolve)));
      const turns = vi.spyOn(m.fileTurns, 'take');
      const running = setUpAgain();
      await waitFor(() => turns.mock.calls.length > 0);
      await indexNowOff();
      release();
      await busy;
      const { job, log } = await running;
      expect([job.status, log.filter((l) => l.includes('key file'))]).toEqual([
        'succeeded',
        ['Could not write the IndexNow key file: Send changed pages to IndexNow was turned off in Settings.'],
      ]);
      expect([[...roots.of('acme').keys()], m.row(site.id)!.indexNowKey, net.sent()]).toEqual([[], null, []]);
    });

    it.each(['while it is asked', 'once it said so'])('has pages wait for IndexNow, which asked for that, only while they go there: turned off %s', async (when) => {
      const { net, m, call, site, indexNowOff, key, during } = await setUp();
      await key('bing', FAKE_BING_KEY);
      net.bing.addSite(B);
      m.update(site.id, { bingSite: B, bingVerified: true });
      net.indexNow = { status: 429, headers: { 'retry-after': '7200' } };
      m.queue(site, [`${B}a/`], 'changed');
      if (when === 'while it is asked') {
        expect(await during(INDEXNOW_ENDPOINT, () => m.sendQueued(), indexNowOff)).toEqual({ sites: 0, urls: 0, failed: 0 });
      } else {
        expect(await m.sendQueued()).toEqual({ sites: 0, urls: 0, failed: 1 });
        await indexNowOff();
      }
      expect(await m.sendQueued()).toEqual({ sites: 1, urls: 1, failed: 0 });
      expect(net.bing.submitted.get('https://example.com')).toEqual([`${B}a/`]);

      // On again, IndexNow is given the time it asked for.
      const on = async () => expect((await call('PUT', '/api/marketing/settings', { indexNow: true })).statusCode).toBe(200);
      await on();
      m.queue(site, [`${B}b/`], 'changed');
      expect(await m.sendQueued()).toEqual({ sites: 0, urls: 0, failed: 0 });
      expect([net.sent().length, m.queued(site.id)]).toEqual([1, 1]);
      // Nor does Bing, slowing down, hold up what goes to IndexNow.
      await indexNowOff();
      net.bing.refusal = { code: 4 };
      expect(await m.sendQueued()).toEqual({ sites: 0, urls: 0, failed: 1 });
      await on();
      net.indexNow = { status: 200 };
      expect(await m.sendQueued(Date.now() + 7_300_000)).toEqual({ sites: 1, urls: 1, failed: 0 });
    });

    it("writes no file for Bing once its key is gone, so the next account's is written later", async () => {
      const { net, key, during, setUpAgain, webRoots } = await setUp();
      const roots = webRoots();
      const file = () => roots.text('acme', 'BingSiteAuth.xml');
      await key('bing', FAKE_BING_KEY);
      net.bing.addSite(B, false);
      const { job, log } = await during(`${BING_API}/GetUserSites`, setUpAgain, () => key('bing', null));
      expect([job.status, file()]).toEqual(['succeeded', undefined]);
      expect(log).toContain('The Bing key was changed or removed, so the rest of Bing was left out.');
      net.bing.apiKey = NEW_KEY;
      net.bing.addSite(B, false).authenticationCode = 'NEXTACCOUNT';
      await key('bing', NEW_KEY);
      await setUpAgain();
      expect(file()).toContain('<user>NEXTACCOUNT</user>');
    });

    it.each(['file', 'dns'])('proves nothing to Google any more once its account is disconnected, and says why the add ended: by %s', async (method) => {
      const { net, dns, call, during, runJob, connectGoogle, webRoots } = await setUp();
      const roots = webRoots();
      await connectGoogle();
      dns.zones = ['example.com'];
      const { job } = await during(TOKEN, () => runJob('search-console/add', { method }), () => call('DELETE', '/api/search-console/connection'));
      expect([job.status, job.error]).toEqual(['failed', 'The Google account was changed or disconnected meanwhile.']);
      expect([roots.of('acme').size, dns.txt.size, net.google.verifyAttempts.size]).toEqual([0, 0, 0]);
    });

    it.each<[string, string | RegExp, number]>([
      ['its proof', TOKEN, 0],
      ['whether it finds that, which it does not yet', 'https://www.googleapis.com/siteVerification/v1/webResource', 1],
      ['whether it finds that, which it does', 'https://www.googleapis.com/siteVerification/v1/webResource', 1],
      ['to put it in the account', /\/webmasters\/v3\/sites\/[^/]+$/, 1],
    ])('asks another account that signs in nothing about a site the one before was adding: Google was asked %s', async (what, at, files) => {
      const { net, sc, site, after, runJob, connectGoogle, webRoots } = await setUp();
      const roots = webRoots();
      await connectGoogle();
      if (!what.endsWith('yet')) net.google.verifiable.add(B);
      const { result, asked } = await after(at, () => runJob('search-console/add', { method: 'file' }), () => connectGoogle(undefined, 'other@example.com'));
      expect([result.job.status, result.job.error, asked]).toEqual(['failed', 'The Google account was changed or disconnected meanwhile.', []]);
      expect([roots.of('acme').size, sc.linkRow(site.id)]).toEqual([files, null]);
    });

    it('goes on with an add to Search Console when the same account signs in again', async () => {
      const { net, during, runJob, connectGoogle, webRoots } = await setUp();
      webRoots();
      await connectGoogle();
      net.google.verifiable.add(B);
      const { job } = await during(TOKEN, () => runJob('search-console/add', { method: 'file' }), () => connectGoogle());
      expect([job.status, job.error]).toEqual(['succeeded', null]);
    });

    describe('or an account that signs in while the access of the one before is renewed', () => {
      const CHANGED = 'The Google account was changed or disconnected meanwhile.';
      const VERIFY = 'https://www.googleapis.com/siteVerification/v1/webResource';
      const other = 'other@example.com';
      /**
       * Google ends the access before `run` asks anything, or once it answers `from`. `email` signs in while the
       * next request waits for new access. `asked`: what was asked of Google after that.
       */
      const whileRenewed = async <T>(t: Awaited<ReturnType<typeof setUp>>, from: string | null, run: () => Promise<T>, email?: string): Promise<{ result: T; asked: string[] }> => {
        const end = () => {
          t.net.google.accessTokens.clear();
          return t.net.holdFirst('https://oauth2.googleapis.com/token');
        };
        let renewal: ReturnType<typeof end> | null = from ? null : end();
        const running = from ? t.during(from, run, async () => (renewal = end())) : run();
        await waitFor(() => renewal !== null, 10_000);
        await renewal!.reached;
        await t.connectGoogle(undefined, email);
        const before = t.net.calls.length;
        renewal!.release();
        const result = await running;
        return { result, asked: t.net.calls.slice(before).map((c) => c.url) };
      };

      it.each<[string, string | null]>([
        ['for its proof', null],
        ['whether it finds that', TOKEN],
        ['to put it in the account', VERIFY],
      ])('asks it nothing of a site that is being added: Google was to be asked %s', async (_, from) => {
        const t = await setUp();
        t.webRoots();
        await t.connectGoogle();
        t.net.google.verifiable.add(B);
        const { result, asked } = await whileRenewed(t, from, () => t.runJob('search-console/add', { method: 'file' }), other);
        expect([result.job.status, result.job.error, asked]).toEqual(['failed', CHANGED, []]);
        expect([[...t.net.google.properties.keys()], t.sc.linkRow(t.site.id)]).toEqual([[], null]);
      });

      it('sends it no sitemap of a site that is set up again, and does the rest', async () => {
        const t = await setUp();
        await t.inUse();
        const { result } = await whileRenewed(t, null, t.setUpAgain, other);
        expect([result.job.status, result.log.filter((l) => l.startsWith('Google'))]).toEqual(['succeeded', [`Google: ${CHANGED} The rest of Google was left out.`]]);
        expect([t.net.google.sitemaps.size, t.m.sends(t.site.id).map((s) => s.service).filter((s) => s.startsWith('google'))]).toEqual([0, []]);
      });

      it('gets nothing of a set-up that was to add the site, also when it signs in before Google is asked anything', async () => {
        const t = await setUp();
        t.webRoots();
        await t.connectGoogle();
        t.net.google.verifiable.add(B);
        const { addOptions } = t.sc;
        t.sc.addOptions = async (site) => {
          const options = await addOptions.call(t.sc, site);
          t.sc.addOptions = addOptions;
          await t.connectGoogle(undefined, other);
          return options;
        };
        const { log } = await t.setUpAgain();
        expect(log).toContain(`Google: ${CHANGED} The rest of Google was left out.`);
        expect([t.net.google.properties.size, t.net.google.verifyAttempts.size]).toEqual([0, 0]);
      });

      it.each<[string, string | undefined, number]>([
        ['none from another', other, 409],
        ['the one from the same account, signed in again', undefined, 200],
      ])('takes a sitemap a person submits for the account it was meant for: %s', async (_, email, status) => {
        const t = await setUp();
        await t.inUse();
        const { result } = await whileRenewed(t, null, () => t.call('POST', '/api/sites/acme/search-console/sitemaps', { url: `${B}sitemap.xml` }), email);
        expect([result.statusCode, t.net.google.sitemaps.size]).toEqual([status, status === 200 ? 1 : 0]);
      });
    });

    it.each<[string, string, string | RegExp, string]>([
      ['is disconnected', 'the site is added', TOKEN, 'The Google account was changed or disconnected meanwhile.'],
      ['is disconnected', 'its sitemaps are submitted', /\/sitemaps\/[^/]+$/, 'No Google account is connected. Connect one in Settings → Marketing.'],
      ['ends the access', 'its sitemaps are submitted', /\/sitemaps\/[^/]+$/, "Google no longer accepts the panel's access. Connect again in Settings → Marketing."],
      ['is another one', 'its sitemaps are submitted', /\/sitemaps\/[^/]+$/, 'The Google account was changed or disconnected meanwhile.'],
    ])('ends the Google part of a set-up when its account %s while %s, says why once, and does the rest', async (how, step, at, why) => {
      const { net, sc, m, site, call, during, setUpAgain, inUse, connectGoogle } = await setUp();
      await inUse();
      net.pages.set(`${B}robots.txt`, { body: `User-agent: *\nAllow: /\nSitemap: ${B}sitemap.xml\nSitemap: ${B}news.xml\n`, contentType: 'text/plain' });
      net.sitemap(`${B}news.xml`, [`${B}news/`]);
      if (step === 'the site is added') sc.unlink(site.id);
      const gone = async () => {
        if (how === 'is disconnected') return call('DELETE', '/api/search-console/connection');
        if (how === 'is another one') return connectGoogle(undefined, 'other@example.com');
        for (const tokens of [net.google.refreshTokens, net.google.accessTokens]) tokens.clear();
      };
      const { job, log } = await during(at, setUpAgain, gone);
      expect([job.status, job.error]).toEqual(['succeeded', null]);
      expect(log.filter((l) => /Google( did not|: )/.test(l)).slice(step === 'the site is added' ? 1 : 0)).toEqual([`Google: ${why} The rest of Google was left out.`]);
      expect(m.sends(site.id).filter((s) => s.service === 'google-sitemap' && !s.ok)).toEqual([]);
      expect(net.sent()).toHaveLength(1);
    });

    it.each([`${BING_API}/GetUserSites`, `${BING_API}/SubmitFeed`])('ends the Bing part of a set-up when its key is removed, and does the rest: at %s', async (at) => {
      const { net, m, site, key, during, setUpAgain, inUse } = await setUp();
      await inUse();
      net.pages.set(`${B}robots.txt`, { body: `User-agent: *\nAllow: /\nSitemap: ${B}sitemap.xml\nSitemap: ${B}news.xml\n`, contentType: 'text/plain' });
      net.sitemap(`${B}news.xml`, [`${B}news/`]);
      const { job, log } = await during(at, setUpAgain, () => key('bing', null));
      expect([job.status, job.error]).toEqual(['succeeded', null]);
      expect(log).toContain('The Bing key was changed or removed, so the rest of Bing was left out.');
      expect(net.to(`${BING_API}/`).at(-1)).toContain(at);
      expect(m.sends(site.id).filter((s) => s.service.startsWith('bing') && !s.ok)).toEqual([]);
      expect(net.sent()).toHaveLength(1);
    });

    it.each([
      ['marketing-speed', 'google', CRUX.record],
      ['marketing-bing', 'bing', `${BING_API}/GetLinkCounts`],
    ])('ends the scheduled work with its key, and takes it for no failure: %s', async (task, name, at) => {
      const t = await setUp();
      await t.inUse();
      const remove = () => t.key(name, null);
      expect(await t.after(at, () => t.task(task), remove)).toEqual({ result: { idle: true }, asked: [] });
      expect(t.m.row(t.site.id)).toMatchObject({ bingSyncError: null, linksReadAt: null });
      expect(t.world.db.select().from(mktSpeed).all()).toEqual([]);
      // By hand it ends with it as well.
      await t.key(name, name === 'bing' ? FAKE_BING_KEY : GOOGLE_KEY);
      const byHand = `/api/sites/acme/marketing/${name === 'bing' ? 'bing/sync' : 'speed/fetch'}`;
      expect((await t.after(at, () => t.call('POST', byHand), remove)).asked).toEqual([]);
      expect((await t.call('GET', '/api/marketing/settings')).json().keys[name]).toEqual({ set: false, problem: null });
    });

    it('asks Bing about a site at the next tick when its key was replaced during the last one', async () => {
      const { net, m, site, key, during, task, inUse } = await setUp();
      await inUse();
      const replace = async () => {
        await key('bing', NEW_KEY);
        net.bing.apiKey = NEW_KEY;
      };
      expect(await during(`${BING_API}/GetLinkCounts`, () => task('marketing-bing'), replace)).toEqual({ idle: true });
      expect(m.row(site.id)!.linksReadAt).toBeNull();
      expect(await task('marketing-bing')).toEqual({ message: '1 site fetched' });
      expect(m.row(site.id)!.linksReadAt).not.toBeNull();
    });

    it('asks an AI service no more questions once its key is removed; the others go on', async () => {
      const { world, net, call, key, during, runJob } = await setUp();
      const say = (body: unknown) => () => Response.json(body);
      const cited = [{ type: 'url_citation', start_index: 0, end_index: 4, url: B, title: 'Acme' }];
      net.ai.set(new URL(OPENAI_URL).origin, say({ status: 'completed', model: 'gpt-6-luna', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Acme.', annotations: cited }] }] }));
      net.ai.set(new URL(ANTHROPIC_URL).origin, say(PAUSED));
      await key('openai', 'sk-test-only-key');
      await key('anthropic', 'sk-ant-test-only-key');
      for (const n of [1, 2, 3]) await call('POST', '/api/sites/acme/marketing/ai/prompts', { prompt: `question number ${n}` });
      const { job, log } = await during(ANTHROPIC_URL, () => runJob('marketing/ai/ask'), () => key('anthropic', null));
      expect(job.status).toBe('succeeded');
      expect([net.to(ANTHROPIC_URL).length, net.to(OPENAI_URL).length]).toEqual([1, 3]);
      expect(world.db.select().from(mktAiRuns).all().map((r) => [r.provider, r.cited, r.error])).toEqual([1, 2, 3].map(() => ['openai', true, null]));
      expect(log.filter((l) => l.includes('Anthropic'))).toEqual(['  Anthropic: its key was changed or removed, so it was not asked.']);
    });

    it('asks Google nothing with an account that is disconnected while its access is renewed', async () => {
      const { sc, call, after, inUse, task } = await setUp();
      await inUse();
      Object.assign(sc, { access: null });
      const { asked } = await after('https://oauth2.googleapis.com/token', () => task('search-console', 'manual'), () => call('DELETE', '/api/search-console/connection'));
      expect(asked).toEqual([]);
    });

    it('asks Google for no more numbers of a site once it is unlinked, and goes on with the next', async () => {
      const { world, net, sc, call, during, inUse, task } = await setUp();
      await inUse();
      const shop = addSite(world, 'shop', ['shop.example.org']);
      net.google.properties.set('sc-domain:example.org', { permission: 'siteOwner' });
      await sc.link(shop, 'sc-domain:example.org', null);
      const queries = (domain: string) => net.to(`https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(`sc-domain:${domain}`)}/searchAnalytics`).length;
      const [acme, other] = [queries('example.com'), queries('example.org')];
      const unlink = async () => expect((await call('DELETE', '/api/sites/acme/search-console')).statusCode).toBe(204);
      expect(await during(/sc-domain%3Aexample\.com\/searchAnalytics/, () => task('search-console', 'manual'), unlink)).toEqual({ message: '1 site fetched' });
      expect([queries('example.com') - acme, queries('example.org') > other + 1]).toEqual([1, true]);
    });
  });

  describe('or Unlink, which is the last word on Google', () => {
    const NEW = 'https://example.org/';
    const TOKEN = 'https://www.googleapis.com/siteVerification/v1/token';
    const VERIFY = 'https://www.googleapis.com/siteVerification/v1/webResource';
    const LEFT_OUT = 'The site was unlinked from Google Search Console meanwhile, so the rest of Google was left out.';
    const linkable = async () => {
      const t = await setUp();
      const unlink = async () => expect((await t.call('DELETE', '/api/sites/acme/search-console')).statusCode).toBe(204);
      /** Those the account is asked: not Safe Browsing, which goes with the Google API key. */
      const toGoogle = (urls: string[]) => urls.filter((url) => /\/\/(www|searchconsole|oauth2)\.googleapis\.com\//.test(url));
      const accounts = async () => (await t.call('GET', '/api/sites/acme/marketing')).json().accounts;
      return { ...t, unlink, toGoogle, accounts };
    };
    /** Set up and linked, it has moved to example.org since: `follows` is the set-up the panel starts there on its own. */
    const moved = async () => {
      const t = await linkable();
      await t.inUse();
      const roots = t.webRoots();
      t.world.db.update(sites).set({ domains: JSON.stringify(['example.org']) }).run();
      t.net.pages.set(NEW, { body: HOME });
      t.net.sitemap(`${NEW}sitemap.xml`, [NEW, `${NEW}a/`]);
      t.net.sitemap(`${NEW}news.xml`, [`${NEW}news/`]);
      t.net.pages.set(`${NEW}robots.txt`, { body: `User-agent: *\nAllow: /\nSitemap: ${NEW}sitemap.xml\nSitemap: ${NEW}news.xml\n`, contentType: 'text/plain' });
      t.net.google.verifiable.add(NEW);
      const follows = async () => {
        await t.world.core.hooks.emitAndWait('site.domainsChanged', { siteId: t.site.id, slug: 'acme', before: ['example.com'], after: ['example.org'] });
        await t.m.startSetups();
        const { id } = t.world.db.select().from(jobs).all().at(-1)!;
        t.world.worker.start();
        const done = await finished(t.world, id);
        await t.world.worker.stop();
        return done;
      };
      return { ...t, roots, follows };
    };

    it.each<[string, string | RegExp, { proof: number; added: boolean; sitemaps: number }]>([
      ['is asked for the proof', TOKEN, { proof: 0, added: false, sitemaps: 0 }],
      ['is asked whether it finds that', VERIFY, { proof: 1, added: false, sitemaps: 0 }],
      ['adds the site', /\/webmasters\/v3\/sites\/[^/]+$/, { proof: 1, added: true, sitemaps: 0 }],
      ['sends its first numbers', /example\.org%2F\/searchAnalytics/, { proof: 1, added: true, sitemaps: 0 }],
      ['takes the first of its sitemaps', /\/sitemaps\/[^/]+$/, { proof: 1, added: true, sitemaps: 1 }],
    ])('ends the Google part of a set-up that follows a move, and the rest goes on: while Google %s', async (_, at, { proof, added, sitemaps }) => {
      const { net, sc, m, site, roots, after, unlink, toGoogle, accounts, follows } = await moved();
      const { result, asked } = await after(at, follows, unlink);
      expect([result.job.status, result.job.error, result.log.filter((l) => l === LEFT_OUT)]).toEqual(['succeeded', null, [LEFT_OUT]]);
      expect([toGoogle(asked), sc.linkRow(site.id), m.row(site.id)!.googleUnlinked, (await accounts()).google]).toEqual([[], null, true, false]);
      expect([...roots.of('acme').keys()].filter((name) => name.startsWith('google'))).toHaveLength(proof);
      expect([net.google.properties.has(NEW), net.google.sitemaps.get(NEW)?.length ?? 0]).toEqual([added, sitemaps]);
      // None of it is taken for trouble at Google, and the pages go to the others.
      expect(result.log.filter((l) => /^Google( did not|: (?!adding))/.test(l))).toEqual([]);
      expect([net.sent().map((s) => s.host), m.sends(site.id).filter((s) => s.service.startsWith('google') && !s.ok)]).toEqual([['example.org'], []]);
    });

    it('leaves Google out of the next one, and a person who ticks it again gets it back', async () => {
      const { net, sc, site, unlink, toGoogle, runJob, follows } = await moved();
      await unlink();
      const before = net.calls.length;
      expect((await follows()).log).toContain('Google Search Console is off for this site.');
      expect(toGoogle(net.calls.slice(before).map((c) => c.url))).toEqual([]);
      expect((await runJob('marketing/setup', { google: true })).job.status).toBe('succeeded');
      expect(sc.linkRow(site.id)?.property).toBe(NEW);
    });

    it.each<[string, string | RegExp, { method: 'file' | 'dns' }]>([
      ['its proof', TOKEN, { method: 'file' }],
      ['its proof in DNS', TOKEN, { method: 'dns' }],
      ['whether it finds that', VERIFY, { method: 'file' }],
      ['for its first numbers', /\/searchAnalytics/, { method: 'file' }],
    ])('cancels an Add that runs: Google is asked %s', async (_, at, body) => {
      const { net, dns, sc, site, after, unlink, toGoogle, accounts, runJob, connectGoogle, webRoots } = await linkable();
      webRoots();
      await connectGoogle();
      dns.zones = ['example.com'];
      net.google.verifiable.add(B);
      let dnsBefore = 0;
      const { result, asked } = await after(at, () => runJob('search-console/add', body), async () => {
        await unlink();
        dnsBefore = dns.calls.length;
      });
      expect([result.job.status, result.job.error, toGoogle(asked), dns.calls.slice(dnsBefore)]).toEqual(['canceled', null, [], []]);
      expect([sc.linkRow(site.id), dns.txt.size, (await accounts()).google]).toEqual([null, 0, false]);
    });

    it('cancels an Add that only waits, and the next one says yes from the moment it is asked for', async () => {
      const { world, net, m, sc, site, call, unlink, accounts, connectGoogle, webRoots } = await linkable();
      webRoots();
      await connectGoogle();
      net.google.verifiable.add(B);
      const add = async () => (await call('POST', '/api/sites/acme/search-console/add', { method: 'file' })).json().job.id as number;
      const status = (id: number) => world.db.select().from(jobs).all().find((j) => j.id === id)!.status;
      await unlink();
      expect((await accounts()).google).toBe(false);
      const first = await add();
      expect([status(first), (await accounts()).google]).toEqual(['queued', true]);
      const asked = net.google.calls.length;
      await unlink();
      expect([status(first), (await accounts()).google]).toEqual(['canceled', false]);
      const second = await add();
      world.worker.start();
      expect((await finished(world, second)).job.status).toBe('succeeded');
      await world.worker.stop();
      expect([net.google.calls.length > asked, sc.linkRow(site.id)?.property, m.row(site.id)!.googleUnlinked]).toEqual([true, B, false]);
    });

    it.each<[string, () => ReturnType<typeof linkable>, string]>([
      ['to its new address', moved, NEW],
      ['which is its first', async () => {
        const t = await linkable();
        await t.connectGoogle();
        return t;
      }, B],
    ])('is not undone by a link that was still on its way, %s', async (_, linkIn, property) => {
      const { net, sc, m, site, call, during, unlink } = await linkIn();
      net.google.properties.set(property, { permission: 'siteOwner' });
      const link = () => call('PUT', '/api/sites/acme/search-console', { property });
      const res = await during(/\/webmasters\/v3\/sites$/, link, unlink);
      expect([res.statusCode, res.json().error?.message]).toEqual([409, '"acme" was unlinked meanwhile.']);
      expect([sc.linkRow(site.id), m.row(site.id)!.googleUnlinked]).toEqual([null, true]);
      // Linked by hand after it, it is.
      expect((await link()).statusCode).toBe(200);
      expect([sc.linkRow(site.id)?.property, m.row(site.id)!.googleUnlinked]).toEqual([property, false]);
    });

    it('has a set-up not ask Cloudflare again either, which did not answer', async () => {
      const { net, dns, unlink, toGoogle, follows } = await moved();
      let asked = 0;
      dns.findZone = async () => {
        if (++asked === 1) await unlink();
        throw new Error('timed out');
      };
      const before = net.calls.length;
      expect((await follows()).log).toContain(LEFT_OUT);
      expect([asked, toGoogle(net.calls.slice(before).map((c) => c.url))]).toEqual([1, []]);
    });
  });

  describe('or Bing, which Set up again leaves out', () => {
    /** Set up again with Bing unticked, to its end: the site stays set up, and what asks Bing is still out. */
    const untickIn = (t: Awaited<ReturnType<typeof setUp>>) => async () => {
      const { job, log } = await t.runJob('marketing/setup', { bing: false });
      expect([job.status, log.includes('Bing Webmaster Tools is off for this site.')]).toEqual(['succeeded', true]);
    };
    /** Linked from more pages than Bing lists at a time. */
    const inBing = async () => {
      const t = await setUp();
      await t.inUse();
      t.net.bing.linkCounts.set('https://example.com', Array.from({ length: 25 }, (_, i) => ({ url: `${B}p${i}/`, count: 25 - i })));
      t.net.bing.urlLinks.set('https://example.com/p0', Array.from({ length: 25 }, (_, i) => ({ url: `https://blog${i}.example.net/`, anchorText: 'Post' })));
      const toBing = (urls: string[]) => urls.filter((url) => url.startsWith(BING_API));
      const kept = () => [mktBingDaily, mktBacklinks].map((table) => t.world.db.select().from(table).all().length);
      return { ...t, untick: untickIn(t), toBing, kept };
    };

    it.each([
      ['GetRankAndTrafficStats', 0],
      ['GetLinkCounts', 1],
      ['GetUrlLinks', 1],
    ])('ends what the scheduled work asks Bing at its next request, and keeps none of it: at %s', async (method, days) => {
      const { m, site, after, task, untick, toBing, kept } = await inBing();
      const { result, asked } = await after(`${BING_API}/${method}`, () => task('marketing-bing'), untick);
      // The numbers of its days were there before it was asked who links to the site.
      expect([result, toBing(asked), kept()]).toEqual([{ idle: true }, [], [days, 0]]);
      expect(m.row(site.id)).toMatchObject({ setUpAt: expect.any(Number), useBing: false, linksReadAt: null, bingSyncError: null });
    });

    it('ends Fetch now there too, and shows none of it', async () => {
      const { call, after, untick, toBing, kept } = await inBing();
      const { result, asked } = await after(`${BING_API}/GetLinkCounts`, () => call('POST', '/api/sites/acme/marketing/bing/sync'), untick);
      expect([result.statusCode, toBing(asked), kept()]).toEqual([200, [], [1, 0]]);
      expect(result.json()).toMatchObject({ used: false, site: null, verified: false, queries: null, linkedPages: null, liveError: null, links: { readAt: null } });
    });

    it('leaves its view without what Bing was asked for it', async () => {
      const { net, m, site, call, after, untick, toBing } = await inBing();
      net.bing.queries.set('https://example.com', [{ key: 'acme', day: '2026-12-01', clicks: 1, impressions: 9 }]);
      const { result, asked } = await after(`${BING_API}/GetLinkCounts`, () => call('GET', '/api/sites/acme/marketing/bing'), untick);
      expect([toBing(asked), m.bingLive.has(site.id)]).toEqual([[], false]);
      expect(result.json()).toMatchObject({ used: false, queries: null, sitemaps: null, issues: null, linkedPages: null, liveError: null });
    });

    it('sends Bing no more pages: they wait, and go there once it is ticked again', async () => {
      const t = await toBing();
      const { net, m, site, during, runJob, webRoots, taken } = t;
      webRoots();
      expect(await during(`${BING_API}/SubmitUrlBatch`, () => m.sendQueued(), untickIn(t))).toEqual({ sites: 1, urls: 500, failed: 0 });
      expect([taken(), m.queued(site.id)]).toEqual([500, 700]);
      expect(m.sends(site.id).filter((s) => s.service === 'bing').map((s) => [s.ok, s.urls, s.message])).toEqual([
        [true, 500, 'Bing took 500 of 1200: the site is not to be in Bing any more.'],
      ]);
      const asked = net.bing.calls.length;
      expect(await m.sendQueued()).toEqual({ sites: 0, urls: 0, failed: 0 });
      expect(net.bing.calls).toHaveLength(asked);
      expect((await runJob('marketing/setup', { bing: true })).job.status).toBe('succeeded');
      // With the home page, which every set-up sends.
      expect([taken(), m.queued(site.id)]).toEqual([1201, 0]);
    });

    it('has Send home page now say that there is nowhere left to send it', async () => {
      const t = await toBing();
      t.webRoots();
      const res = await t.during(`${BING_API}/GetUrlSubmissionQuota`, () => t.call('POST', '/api/sites/acme/marketing/submit', {}), untickIn(t));
      expect([res.statusCode, res.json().error.message]).toEqual([409, 'Nowhere to send pages: IndexNow is off in Settings → Marketing, and the site is not in Bing.']);
      expect([t.taken(), t.m.sends(t.site.id).filter((s) => s.service !== 'websub')]).toEqual([0, []]);
    });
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

  it.each(['once more', 'for the first time'])('sends nothing when sending was turned off meanwhile, and is set up all the same: %s', async (how) => {
    const { net, m, call, site, during } = await setUp();
    if (how === 'for the first time') m.update(site.id, { setUpAt: null, setUpBy: null });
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
