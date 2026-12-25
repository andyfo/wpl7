import { afterEach, describe, expect, it, vi } from 'vitest';
import { CloudflareDnsClient, DnsService } from '../../src/services/dns.js';
import { FakeDnsProvider } from '../helpers.js';

const noLog = { info: () => undefined, warn: () => undefined, error: () => undefined };

/** Holds a provider's zone lookups - each answered as of when it was asked - until let go. */
function holdLookups(provider: FakeDnsProvider): () => void {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const findZone = provider.findZone.bind(provider);
  provider.findZone = async (fqdn) => {
    const answer = await findZone(fqdn);
    await held;
    return answer;
  };
  return release;
}

describe('DnsService', () => {
  it('is disabled without a provider - every call is a safe no-op', async () => {
    const dns = new DnsService(null, noLog);
    expect(dns.enabled).toBe(false);
    expect(await dns.upsertA('a.dev.example.com', '1.2.3.4')).toBe('unmanaged');
    expect(await dns.deleteA('a.dev.example.com')).toBe('unmanaged');
    expect(await dns.canManage('a.dev.example.com')).toBe(false);
  });

  it('upserts and deletes records for managed zones', async () => {
    const provider = new FakeDnsProvider();
    provider.zones = ['example.com'];
    const dns = new DnsService(provider, noLog);
    expect(await dns.upsertA('site.dev.example.com', '203.0.113.9')).toBe('updated');
    expect(provider.records.get('site.dev.example.com')).toBe('203.0.113.9');
    expect(await dns.deleteA('site.dev.example.com')).toBe('deleted');
    expect(provider.records.has('site.dev.example.com')).toBe(false);
  });

  it('reports unmanaged zones instead of failing', async () => {
    const provider = new FakeDnsProvider();
    provider.zones = ['example.com'];
    const dns = new DnsService(provider, noLog);
    expect(await dns.upsertA('customer.other.net', '203.0.113.9')).toBe('unmanaged');
    expect(provider.records.size).toBe(0);
  });

  it('memoizes zone lookups within a zone', async () => {
    const provider = new FakeDnsProvider();
    provider.zones = ['example.com'];
    const dns = new DnsService(provider, noLog);
    await dns.upsertA('a.dev.example.com', '1.1.1.1');
    await dns.upsertA('b.dev.example.com', '2.2.2.2');
    await dns.upsertA('example.com', '3.3.3.3'); // the apex is in the same zone
    const lookups = provider.calls.filter((c) => c.method === 'findZone');
    expect(lookups).toHaveLength(1);
  });

  it('never serves one apex domain’s zone to another (cache key is the zone, not the TLD)', async () => {
    const provider = new FakeDnsProvider();
    provider.zones = ['example.com', 'another.com'];
    const dns = new DnsService(provider, noLog);
    await dns.upsertA('example.com', '1.1.1.1');
    await dns.upsertA('another.com', '2.2.2.2');
    // Both looked up for real, and each record landed in its own zone.
    expect(provider.calls.filter((c) => c.method === 'findZone')).toHaveLength(2);
    expect(provider.calls.filter((c) => c.method === 'upsertA').map((c) => c.zone)).toEqual([
      'example.com',
      'another.com',
    ]);
  });

  it('does not re-query a name already known to have no zone', async () => {
    const provider = new FakeDnsProvider();
    provider.zones = ['example.com'];
    const dns = new DnsService(provider, noLog);
    expect(await dns.canManage('customer.other.net')).toBe(false);
    expect(await dns.canManage('customer.other.net')).toBe(false);
    expect(provider.calls.filter((c) => c.method === 'findZone')).toHaveLength(1);
  });
});

describe('DnsService, account changes', () => {
  it('works in another account once told to, and forgets the zones it knew', async () => {
    const first = new FakeDnsProvider();
    first.zones = ['example.com'];
    const dns = new DnsService(first, noLog);
    expect(await dns.canManage('a.example.com')).toBe(true);

    const second = new FakeDnsProvider();
    second.zones = ['other.net'];
    dns.use(second);
    expect(dns.enabled).toBe(true);
    // The first account's zone id means nothing in the second: asked again, not served from cache.
    expect(await dns.canManage('a.example.com')).toBe(false);
    expect(await dns.upsertA('x.other.net', '203.0.113.9')).toBe('updated');
    expect(first.records.size).toBe(0);
    expect(second.records.get('x.other.net')).toBe('203.0.113.9');

    dns.use(null);
    expect(dns.enabled).toBe(false);
    expect(await dns.upsertA('x.other.net', '203.0.113.9')).toBe('unmanaged');
  });

  it('finds a zone added to the account once asked to look again', async () => {
    const provider = new FakeDnsProvider();
    const dns = new DnsService(provider, noLog);
    expect(await dns.canManage('shop.new.example')).toBe(false);
    provider.zones = ['new.example'];
    expect(await dns.canManage('shop.new.example')).toBe(false);
    dns.forgetZones();
    expect(await dns.canManage('shop.new.example')).toBe(true);
  });

  it('asks the new token when the old one is replaced under a lookup, not trusting the old one’s answer', async () => {
    const before = new FakeDnsProvider();
    const after = new FakeDnsProvider();
    after.zones = ['example.com'];
    const dns = new DnsService(before, noLog);
    const release = holdLookups(before);
    // The old token reaches no zone; the new one, saved while Cloudflare was being asked, does.
    const writing = dns.upsertA('go.example.com', '203.0.113.9');
    const asking = dns.canManage('mail.example.com');
    dns.use(after);
    release();
    expect(await writing).toBe('updated');
    expect(await asking).toBe(true);
    expect(after.records.get('go.example.com')).toBe('203.0.113.9');
    expect(before.records.size).toBe(0);
  });

  it('writes nothing once the token is removed under a lookup', async () => {
    const provider = new FakeDnsProvider();
    provider.zones = ['example.com'];
    const dns = new DnsService(provider, noLog);
    const release = holdLookups(provider);
    const writing = dns.upsertA('go.example.com', '203.0.113.9');
    dns.use(null);
    release();
    expect(await writing).toBe('unmanaged');
    expect(provider.records.size).toBe(0);
  });

  it('keeps nothing a lookup still out learnt once told to look again', async () => {
    const provider = new FakeDnsProvider();
    const dns = new DnsService(provider, noLog);
    const release = holdLookups(provider);
    // Asked before the zone was added to the account, answered after Check looked again.
    const asking = dns.canManage('shop.new.example');
    provider.zones = ['new.example'];
    dns.forgetZones();
    release();
    expect(await asking).toBe(false);
    expect(await dns.canManage('shop.new.example')).toBe(true);
  });

  it('gives a server the wildcard certificate only from a provider with credentials behind it', () => {
    const without = new DnsService(null, noLog);
    // Cloudflare's token is the panel's: none, and a site labelled for the wildcard gets no certificate.
    expect(without.wildcardProvider('cloudflare')).toBe('');
    // Another provider's credentials are in that server's .env, which the panel cannot see.
    expect(without.wildcardProvider('hetzner')).toBe('hetzner');
    expect(without.wildcardProvider('')).toBe('');
    const withToken = new DnsService(new FakeDnsProvider(), noLog);
    expect(withToken.wildcardProvider('cloudflare')).toBe('cloudflare');
    expect(withToken.wildcardProvider('')).toBe('');
  });
});

describe('a TXT record at a name only a wildcard answers for', () => {
  function zone(setUp: (provider: FakeDnsProvider) => void = () => undefined) {
    const provider = new FakeDnsProvider();
    provider.zones = ['example.com'];
    setUp(provider);
    const asked = () => provider.calls.filter((c) => c.method === 'recordTypes').map((c) => c.fqdn);
    return { provider, dns: new DnsService(provider, noLog), asked };
  }
  const wildcardA = (provider: FakeDnsProvider) => void provider.records.set('*.example.com', '203.0.113.9');

  it('is refused, with what to add first: the site would be gone', async () => {
    const { provider, dns } = zone(wildcardA);
    await expect(dns.putTxt('shop.example.com', 'v=spf1 ~all')).rejects.toMatchObject({
      statusCode: 409,
      message:
        'Only the wildcard record *.example.com answers for shop.example.com. A TXT record there would end that, and the site would go offline. ' +
        "First add A records for shop.example.com and *.shop.example.com, with the wildcard's address.",
    });
    expect(provider.txt.size).toBe(0);
    expect(await dns.txtProblem('shop.example.com')).toMatch(/^Only the wildcard record/);
  });

  it.each(['AAAA', 'CNAME'])('is refused for a wildcard that is a %s record too', async (type) => {
    const { dns } = zone((p) => void p.others.set('*.example.com', ['TXT', type]));
    await expect(dns.putTxt('shop.example.com', 'proof')).rejects.toThrow('*.example.com');
  });

  it('is refused below the name as well: some nameservers count that as a record of its own', async () => {
    const { provider, dns } = zone(wildcardA);
    for (const name of ['_dmarc.shop.example.com', 'wpl7._domainkey.shop.example.com']) {
      await expect(dns.putTxt(name, 'v=x')).rejects.toThrow('answers for shop.example.com.');
    }
    expect(provider.txt.size).toBe(0);
  });

  it('is refused for a name two levels below the wildcard, which reaches it too', async () => {
    const { dns, asked } = zone(wildcardA);
    await expect(dns.putTxt('a.shop.example.com', 'proof')).rejects.toThrow('*.example.com answers for a.shop.example.com.');
    expect(asked()).toEqual(['a.shop.example.com', '*.shop.example.com', 'shop.example.com', '*.example.com']);
  });

  it('is written once the name has a record of its own, whatever its type', async () => {
    for (const own of ['A', 'AAAA', 'CNAME', 'MX', 'TXT']) {
      const { provider, dns } = zone((p) => {
        wildcardA(p);
        p.others.set('shop.example.com', [own]);
      });
      expect(await dns.putTxt('shop.example.com', 'proof')).toBe('written');
      expect(await dns.putTxt('_dmarc.shop.example.com', 'v=DMARC1; p=none')).toBe('written');
      expect([...provider.txt.keys()]).toEqual(['shop.example.com', '_dmarc.shop.example.com']);
    }
  });

  it('is written where no wildcard brings visitors', async () => {
    // One of mail or TXT records only.
    const other = zone((p) => void p.others.set('*.example.com', ['TXT', 'MX']));
    expect(await other.dns.putTxt('shop.example.com', 'proof')).toBe('written');
    // A record between them ends the wildcard above it for all names below.
    const between = zone((p) => {
      wildcardA(p);
      p.others.set('shop.example.com', ['A']);
    });
    expect(await between.dns.putTxt('a.shop.example.com', 'proof')).toBe('written');
    // The dev domain: its wildcard is below it, and stays.
    const dev = zone((p) => void p.records.set('*.dev.example.com', '203.0.113.9'));
    expect(await dev.dns.putTxt('dev.example.com', 'v=spf1 ~all')).toBe('written');
  });

  it("is written at the zone's own name without a look", async () => {
    const { dns, asked } = zone(wildcardA);
    expect(await dns.putTxt('example.com', 'v=spf1 ~all')).toBe('written');
    expect(await dns.putTxt('_dmarc.example.com', 'v=DMARC1; p=none')).toBe('written');
    expect(asked()).toEqual([]);
  });

  it('is changed in place without a look: the name has it already', async () => {
    const { provider, dns, asked } = zone(wildcardA);
    const id = provider.seedTxt('shop.example.com', 'v=spf1 -all');
    expect(await dns.putTxt('shop.example.com', 'v=spf1 ~all', id)).toBe('written');
    expect(provider.txt.get('shop.example.com')).toEqual([{ id, content: 'v=spf1 ~all' }]);
    expect(asked()).toEqual([]);
  });

  it('is not judged in a zone that is not ours', async () => {
    const { dns, asked } = zone();
    expect(await dns.txtProblem('shop.other.net')).toBeNull();
    expect(await dns.putTxt('shop.other.net', 'proof')).toBe('unmanaged');
    expect(asked()).toEqual([]);
  });

  describe('at Cloudflare', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it("asks for the name's records of every type, a wildcard's by its own name", async () => {
      const urls: string[] = [];
      vi.stubGlobal('fetch', async (url: string) => {
        urls.push(url);
        return Response.json({ success: true, errors: [], result: [{ id: '1', type: 'A', name: '*.example.com', content: '203.0.113.9' }] });
      });
      const client = new CloudflareDnsClient('token');
      expect(await client.recordTypes({ id: 'z1', name: 'example.com' }, '*.example.com')).toEqual(['A']);
      const url = new URL(urls[0]!);
      expect(url.pathname).toBe('/client/v4/zones/z1/dns_records');
      expect(Object.fromEntries(url.searchParams)).toEqual({ name: '*.example.com', per_page: '100' });
    });
  });
});
