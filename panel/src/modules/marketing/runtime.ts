import { AsyncLocalStorage } from 'node:async_hooks';
import { ModuleOffError, type CoreServices, type JobContext } from '../api.js';
import type { MarketingRuntime } from './index.js';
import type { MarketingService } from './service.js';

export const MODULE_ID = 'marketing';

/**
 * This panel's Marketing module, from the services a job handler or a test is handed. Handlers are
 * the same for every panel the process runs, so they find their panel's module here rather than in
 * a closure.
 */
export function marketingOf(s: Pick<CoreServices, 'modules'>): MarketingRuntime {
  return s.modules.runtime<MarketingRuntime>(MODULE_ID);
}

// ------------------------------------------------------------ what a run of requests is for

/** Whether what the work under way is for still stands. Carried along with the work, not passed: whatever helper or client makes its next request, that one is refused. */
const run = new AsyncLocalStorage<() => boolean>();

/**
 * What a run was for has ended: its site was stopped, its job canceled, its property unlinked. A
 * ModuleOffError, as it means the same to the run: the request was not made, so it says nothing of the
 * site or the service.
 */
export class RunOverError extends ModuleOffError {
  constructor() {
    super('Marketing');
    this.name = 'RunOverError';
    this.message = 'Stopped meanwhile.';
  }
}

/**
 * Do `work` for as long as `goesOn` holds. Once it does not, the next request `work` makes is refused
 * (`whileItGoesOn`) and MarketingService.isOn is false in it, so it ends there and keeps nothing. Inside
 * another run, both have to hold.
 */
export function during<T>(goesOn: () => boolean, work: () => Promise<T>): Promise<T> {
  const outer = run.getStore();
  return run.run(outer ? () => outer() && goesOn() : goesOn, work);
}

/** Whether the work that asks is in a run that has ended. */
export const runIsOver = (): boolean => run.getStore()?.() === false;

/** `request`, refused in a run that has ended. */
export function whileItGoesOn<A extends unknown[], T>(request: (...args: A) => Promise<T>): (...args: A) => Promise<T> {
  return async (...args) => {
    if (runIsOver()) throw new RunOverError();
    return request(...args);
  };
}

/**
 * A job's handler, which makes no further request once the job is canceled, as Stop does with a site's
 * set-up, and ends canceled then, whatever came of the request that was out or the one refused.
 */
export function untilCanceled<T>(handler: (ctx: JobContext<T>, s: CoreServices) => Promise<void>): (ctx: JobContext<T>, s: CoreServices) => Promise<void> {
  return async (ctx, s) => {
    try {
      // A run of its own, whatever woke the worker.
      await run.run(() => !ctx.cancelRequested, () => handler(ctx, s));
    } finally {
      ctx.checkCanceled();
    }
  };
}

/**
 * Before a job writes something, in a site or in DNS, and first where it catches errors: ends it once
 * it was canceled or Marketing was switched off (jobs/registry.ts says so). What it has done stays.
 */
export function checkpoint(ctx: JobContext<unknown>, m: Pick<MarketingService, 'assertOn'>): void {
  ctx.checkCanceled();
  m.assertOn();
}

/**
 * `check` as a client asks it that tries again for minutes, such as WPL7 Connect's (filesOf): whether to stop. Its
 * requests are the core's, which nothing refuses once a run has ended or Marketing is off.
 */
export function refusedBy(check: () => void): () => boolean {
  return () => {
    try {
      check();
      return false;
    } catch {
      return true;
    }
  };
}

export const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
