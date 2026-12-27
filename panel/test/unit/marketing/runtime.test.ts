import { describe, expect, it } from 'vitest';
import { JobContext } from '../../../src/jobs/context.js';
import { JobCanceledError, ModuleOffError } from '../../../src/lib/errors.js';
import { Turns } from '../../../src/lib/turns.js';
import { during, RunOverError, runIsOver, untilCanceled, whileItGoesOn } from '../../../src/modules/marketing/runtime.js';

/** What a run of requests is for, and how it ends once that is gone (src/modules/marketing/runtime.ts). */

/** An outside service that answers in its own time, and what it was asked. */
function service() {
  const asked: string[] = [];
  const request = whileItGoesOn(async (what: string) => {
    asked.push(what);
    await new Promise((r) => setTimeout(r, 1));
    return `${what} answered`;
  });
  return { asked, request };
}

describe('during', () => {
  it('makes requests while it goes on, and refuses the next one after', async () => {
    const { asked, request } = service();
    let on = true;
    const run = during(
      () => on,
      async () => {
        expect([await request('first'), runIsOver()]).toEqual(['first answered', false]);
        const second = request('second');
        on = false;
        // The one that is out gives its answer.
        expect([await second, runIsOver()]).toEqual(['second answered', true]);
        return request('third');
      },
    );
    const err: unknown = await run.catch((e: unknown) => e);
    // To the work it is what a switch-off is, in its own words.
    expect([err instanceof RunOverError, err instanceof ModuleOffError, (err as Error).message]).toEqual([true, true, 'Stopped meanwhile.']);
    expect(asked).toEqual(['first', 'second']);
    // Nothing of it stays: work outside a run is never over.
    expect([runIsOver(), await request('after')]).toEqual([false, 'after answered']);
  });

  it.each(['the outer', 'the inner'])('inside another run, ends with either: %s', async (which) => {
    const { asked, request } = service();
    const on = { outer: true, inner: true };
    const run = during(
      () => on.outer,
      () =>
        during(
          () => on.inner,
          async () => {
            await request('first');
            on[which === 'the outer' ? 'outer' : 'inner'] = false;
            await request('second');
          },
        ),
    );
    await expect(run).rejects.toThrow(RunOverError);
    expect(asked).toEqual(['first']);
  });

  it('ends no other work, also where that waits for its turn after it', async () => {
    const { asked, request } = service();
    const turns = new Turns<number>();
    let on = true;
    const look = (who: string) =>
      turns.take(1, async () => {
        await request(`${who} 1`);
        if (who === 'stopped') on = false;
        await request(`${who} 2`);
      });
    const stopped = during(() => on, () => look('stopped'));
    const byHand = look('by hand');
    const other = during(() => true, () => look('another run'));
    expect((await Promise.allSettled([stopped, byHand, other])).map((r) => r.status)).toEqual(['rejected', 'fulfilled', 'fulfilled']);
    expect(asked).toEqual(['stopped 1', 'by hand 1', 'by hand 2', 'another run 1', 'another run 2']);
  });
});

describe('untilCanceled', () => {
  const job = () => new JobContext<object>(1, {}, null as never);

  it('ends a canceled job at its next request, as canceled, whatever the refused one led to', async () => {
    const { asked, request } = service();
    const ctx = job();
    const handler = untilCanceled<object>(async () => {
      await request('first');
      ctx.askCancel();
      await request('second').catch(() => {
        throw new Error('The service could not be reached.');
      });
    });
    await expect(handler(ctx, null as never)).rejects.toThrow(JobCanceledError);
    expect(asked).toEqual(['first']);
  });

  it("leaves a job's own error as it is", async () => {
    const handler = untilCanceled<object>(async () => {
      throw new Error('No Google API key is set.');
    });
    await expect(handler(job(), null as never)).rejects.toThrow('No Google API key is set.');
  });

  it('is a run of its own: work that ended has no say in a job it started', async () => {
    const { asked, request } = service();
    const handler = untilCanceled<object>(async () => void (await request('the job')));
    await during(() => false, () => handler(job(), null as never));
    expect(asked).toEqual(['the job']);
  });
});
