/**
 * Work that must not run side by side on one thing, a site's files say: each piece starts once every
 * one asked for before it, for the same key, has ended. Whatever a piece decides from what the ones
 * before it left, it reads in its turn.
 */
export class Turns<K> {
  private readonly last = new Map<K, Promise<void>>();

  take<T>(key: K, work: () => Promise<T>): Promise<T> {
    const run = (this.last.get(key) ?? Promise.resolve()).then(work);
    const ended = run.then(
      () => undefined,
      () => undefined,
    );
    this.last.set(key, ended);
    void ended.then(() => {
      if (this.last.get(key) === ended) this.last.delete(key);
    });
    return run;
  }

  /** The keys with work under way, or waiting for its turn. */
  busy(): K[] {
    return [...this.last.keys()];
  }
}
