// @docs automations/jobs, backups/overview
import { useState } from 'react';
import { useMutation, useQueryClient, type QueryKey } from '@tanstack/react-query';
import { ApiError, api } from './client';

/** The 409 a running job answers a cancel with: taken, and applied at its next safe step. */
export const cancelWasRequested = (err: unknown): boolean =>
  err instanceof ApiError &&
  err.status === 409 &&
  typeof err.details === 'object' &&
  err.details !== null &&
  (err.details as { cancelRequested?: unknown }).cancelRequested === true;

/** The 409 a job that is over answers a cancel with (routes/jobs.ts): nothing is left to stop. */
const endedAlready = (err: unknown): boolean =>
  err instanceof ApiError && err.status === 409 && /^Job is (succeeded|failed|canceled) and cannot be canceled$/.test(err.message);

/**
 * Stop a job, as Cancel job does on its page: a queued one is canceled at once, a running one stops
 * at its next safe step. `asked(id)`: a stop was asked here and not refused, so its button can say
 * so before the job does. A button shown from a page read before the job ended is no error: that
 * answer only reads `refresh` again, which is read again either way.
 */
export function useStopJob(refresh: QueryKey[] = []) {
  const qc = useQueryClient();
  const [asked, setAsked] = useState<ReadonlySet<number>>(() => new Set());
  const mutation = useMutation({
    mutationFn: async (jobId: number) => {
      try {
        await api(`/api/jobs/${jobId}/cancel`, { method: 'POST' });
      } catch (err) {
        if (!cancelWasRequested(err) && !endedAlready(err)) throw err;
      }
    },
    onMutate: (jobId) => setAsked((prev) => new Set(prev).add(jobId)),
    onError: (_err, jobId) =>
      setAsked((prev) => {
        const next = new Set(prev);
        next.delete(jobId);
        return next;
      }),
    onSettled: (_data, _err, jobId) => {
      for (const queryKey of [['job', jobId], ['job', 'console', jobId], ['job-status', jobId], ['jobs'], ...refresh]) {
        void qc.invalidateQueries({ queryKey });
      }
    },
  });
  return {
    stop: (jobId: number) => mutation.mutate(jobId),
    asked: (jobId: number) => asked.has(jobId),
    /** Why the last stop asked of this job was refused. */
    errorOf: (jobId: number): Error | null => (mutation.variables === jobId ? mutation.error : null),
  };
}
