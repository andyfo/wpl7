import type { CoreServices, JobContext } from '../api.js';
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

/**
 * Before a job writes something, in a site or in DNS, and first where it catches errors: ends it once
 * it was canceled or Marketing was switched off (jobs/registry.ts says so). What it has done stays.
 */
export function checkpoint(ctx: JobContext<unknown>, m: Pick<MarketingService, 'assertOn'>): void {
  ctx.checkCanceled();
  m.assertOn();
}

export const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
