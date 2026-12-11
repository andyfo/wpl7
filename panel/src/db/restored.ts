/**
 * A setting a snapshot restore leaves in the panel database it puts in place (cli/snapshotRestore.ts),
 * for the panel's first start on it. The jobs queued when the snapshot was taken were run or canceled
 * by the old panel after it - a bulk delete of backups among them - so that start cancels them rather
 * than run them again (JobWorker.reconcileOnBoot), and deletes the setting. Its value says which
 * snapshot, for the log.
 */
export const RESTORED_FROM_SNAPSHOT = 'panel.restoredFromSnapshot';
