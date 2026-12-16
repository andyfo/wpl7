import type { Db } from '../db/index.js';
import { jobLogs } from '../db/schema.js';
import { JobCanceledError } from '../lib/errors.js';

export type Compensation = { name: string; fn: () => Promise<void> };

/** Per-job execution context: step logging, cancellation, and rollback bookkeeping. */
export class JobContext<TPayload = unknown> {
  private compensations: Compensation[] = [];
  private result: Record<string, unknown> | null = null;
  cancelRequested = false;
  /**
   * A cancel was asked for and taken (JobWorker.cancel), by a person or a client: never cleared. The
   * deadline sets `cancelRequested` too, but not this, so what reads it cannot take one for the other,
   * whichever came first.
   */
  cancelAsked = false;
  /** The worker's words for a job that ran out of time, once it has. `cancelRequested` is set then too. */
  timedOut: string | null = null;
  /**
   * What a cancel does now, where that is more than the job page says of every job: shown before one is
   * asked, and while the job stops (JobWorker.cancelInfo).
   */
  cancelNote: string | null = null;
  /** Why a cancel would stop nothing any more, once the job is past that point: one asked then is refused. */
  cancelClosed: string | null = null;

  constructor(
    readonly jobId: number,
    readonly payload: TPayload,
    private readonly db: Db,
  ) {}

  /**
   * `withoutOutput`: the line without what a command printed, for a caller who may not read that
   * (routes/jobs.ts) - given only where the line holds some.
   */
  log(level: 'info' | 'warn' | 'error', message: string, withoutOutput?: string): void {
    this.db.insert(jobLogs).values({ jobId: this.jobId, ts: Date.now(), level, message, withoutOutput }).run();
  }

  info = (message: string) => this.log('info', message);
  warn = (message: string, withoutOutput?: string) => this.log('warn', message, withoutOutput);
  error = (message: string) => this.log('error', message);

  /** Register an undo for a resource that was just created. Runs in reverse order on failure. */
  pushCompensation(name: string, fn: () => Promise<void>): void {
    this.compensations.push({ name, fn });
  }

  /** From here on a cancel would stop nothing: refused, and the job page says why (`why`). */
  closeCancel(why: string): void {
    this.cancelClosed = why;
    this.cancelNote = null;
  }

  /** A cancel asked for: the job stops at its next safe step, and `cancelAsked` says why it did. */
  askCancel(): void {
    this.cancelAsked = true;
    this.cancelRequested = true;
  }

  /** Handlers call this between steps; a pending cancellation aborts the job cleanly. */
  checkCanceled(): void {
    if (this.cancelRequested) throw new JobCanceledError();
  }

  setResult(result: Record<string, unknown>): void {
    this.result = result;
  }

  getResult(): Record<string, unknown> | null {
    return this.result;
  }

  /** Run compensations newest-first. Returns true when every one succeeded. */
  async runCompensations(): Promise<boolean> {
    return (await this.undo()).length === 0;
  }

  /** Run compensations newest-first: the steps that failed, each with why, so what is left can be named. */
  async undo(): Promise<{ name: string; error: string }[]> {
    const failed: { name: string; error: string }[] = [];
    for (const comp of [...this.compensations].reverse()) {
      try {
        this.info(`Rolling back: ${comp.name}`);
        await comp.fn();
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        failed.push({ name: comp.name, error });
        this.error(`Rollback step "${comp.name}" failed: ${error}`);
      }
    }
    return failed;
  }

  clearCompensations(): void {
    this.compensations = [];
  }
}
