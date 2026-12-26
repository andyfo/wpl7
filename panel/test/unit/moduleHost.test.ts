import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { ModuleOffError, notFound } from '../../src/lib/errors.js';
import { ModuleHost, type ModuleContext, type ModuleRuntime, type PanelModule } from '../../src/modules/host.js';

/** The switch of a module, and what it does to work that is under way (modules/host.ts). */

const answer = { status: 200, headers: {}, body: Buffer.alloc(0), truncated: false };

function hostWith(runtime: (ctx: ModuleContext) => ModuleRuntime = () => ({})) {
  const kept = new Map<string, unknown>();
  const warned: string[] = [];
  const sent: string[] = [];
  let ctx!: ModuleContext;
  const module: PanelModule = {
    id: 'extra',
    name: 'Extra',
    defaultOn: true,
    setup: (c) => {
      ctx = c;
      return runtime(c);
    },
  };
  const host = new ModuleHost(
    [module],
    { getRaw: (key: string) => kept.get(key), setRaw: (key: string, value: unknown) => void kept.set(key, value) } as never,
    { info: () => undefined, warn: (m: string) => void warned.push(m), error: () => undefined } as never,
  );
  host.load({
    core: {},
    hooks: {},
    log: {},
    fetch: async (url: string) => (sent.push(url), new Response('ok')),
    pageFetch: async (url: string) => (sent.push(url), answer),
  } as never);
  return { host, ctx, warned, sent };
}

/** A promise and its end. */
function open() {
  let end = () => undefined as void;
  const work = new Promise<void>((resolve) => (end = resolve));
  return { work, end };
}

describe('a module that is switched off', () => {
  it('sends no request, of either kind, until it is on again', async () => {
    const { host, ctx, sent } = hostWith();
    await ctx.fetch('https://api.example.com/1');
    host.setEnabled('extra', false);
    await expect(ctx.fetch('https://api.example.com/2')).rejects.toThrow(ModuleOffError);
    await expect(ctx.pageFetch('https://example.com/')).rejects.toThrow('Extra is off.');
    host.setEnabled('extra', true);
    await ctx.pageFetch('https://example.com/');
    expect(sent).toEqual(['https://api.example.com/1', 'https://example.com/']);
  });

  it('says since when it is on, as it heard nothing of what happened before', () => {
    const { host } = hostWith();
    const switched = (on: boolean, at: number) => {
      vi.setSystemTime(at);
      host.setEnabled('extra', on);
      return host.onSince('extra');
    };
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // On from the start: 0, also when it is switched to what it is.
      expect([host.onSince('extra'), switched(true, 1000), switched(false, 2000)]).toEqual([0, 0, 0]);
      expect([switched(true, 3000), switched(true, 4000), switched(false, 5000), switched(true, 6000)]).toEqual([3000, 3000, 3000, 6000]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is waited for: its ticks, its requests, and what it does about the switch', async () => {
    const tick = open();
    const arrived = open();
    const request = open();
    const files = open();
    const { host } = hostWith(() => ({
      tasks: [{ key: 'extra.tick', everyMs: 1000, tick: () => tick.work }] as never,
      routes: (app) =>
        void app.get('/api/extra', () => {
          arrived.end();
          return request.work.then(() => ({ ok: true }));
        }),
      switched: () => files.work,
    }));
    const app = Fastify();
    await host.registerRoutes(app, () => notFound('Extra is off.'));
    const ticked = host.tasks()[0]!.tick('timer');
    const asked = app.inject({ url: '/api/extra' }).then((res) => res);
    await arrived.work;
    host.setEnabled('extra', false);
    expect((await app.inject({ url: '/api/extra' })).statusCode).toBe(404);

    expect(await host.settled('extra', 20)).toBe(false);
    tick.end();
    await ticked;
    expect(await host.settled('extra', 20)).toBe(false);
    request.end();
    expect((await asked).json()).toEqual({ ok: true });
    expect(await host.settled('extra', 20)).toBe(false);
    files.end();
    expect(await host.settled('extra', 1000)).toBe(true);
    await app.close();
  });

  it('puts its files right one switch after another, and goes on after one that failed', async () => {
    const first = open();
    const done: string[] = [];
    const { host, warned } = hostWith(() => ({
      switched: async (on) => {
        if (done.length === 0) {
          done.push('begun');
          await first.work;
          throw new Error('The server does not answer.');
        }
        done.push(on ? 'on' : 'off');
      },
    }));
    host.setEnabled('extra', false);
    host.setEnabled('extra', true);
    // Nothing to do: it is on.
    host.setEnabled('extra', true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(done).toEqual(['begun']);
    first.end();
    expect(await host.settled('extra', 1000)).toBe(true);
    expect(done).toEqual(['begun', 'on']);
    expect(warned).toEqual(['extra: switching off left something undone: The server does not answer.']);
  });
});
