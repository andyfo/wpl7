/** How long this process computes for `work`, in ms: on a busy computer too, unlike the time on the clock. */
export function cpuMs(work: () => unknown): number {
  const before = process.cpuUsage();
  work();
  const { user, system } = process.cpuUsage(before);
  return (user + system) / 1000;
}
