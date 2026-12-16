// @docs backups/overview
import type { SiteDetail } from '../../../../shared/types';
import { useStopJob } from '../../api/jobs';
import { Button } from '../ui';

/**
 * Stop backup, for the site's backup that is queued or running (SiteDetail.backupJob): `button` is
 * null while there is none. Nothing of a stopped backup is kept, so it is not asked first. `error`
 * is why a stop was refused, for the page to show beside its other errors.
 */
export function useStopBackup(slug: string, job: SiteDetail['backupJob'] | undefined) {
  const stopper = useStopJob([['site', slug], ['backups', slug]]);
  const current = job ?? null;
  const stopping = current !== null && (current.stopping || stopper.asked(current.id));
  return {
    button: current && (
      <Button small variant="secondary" disabled={stopping} onClick={() => stopper.stop(current.id)}>
        {stopping ? 'Stopping…' : 'Stop backup'}
      </Button>
    ),
    error: current ? stopper.errorOf(current.id) : null,
  };
}
