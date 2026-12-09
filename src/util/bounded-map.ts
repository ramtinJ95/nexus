/**
 * Runs `work` on each of `items`, at most `limit` at a time, and resolves to the results in the items' order, however
 * the runs finish. Each item starts as soon as a run ends. `work` must settle each item itself: a rejection rejects the
 * map at once and starts no further item, while the runs already started go on, so a caller that needs every item's result catches inside `work`.
 */
export async function boundedMap<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  if (!Number.isInteger(limit) || limit < 1) throw new Error(`a bounded map needs a whole limit of at least 1, not ${limit}`);
  const results: R[] = new Array<R>(items.length);
  let next = 0;
  const run = async () => {
    while (next < items.length) {
      const i = next++;
      try {
        results[i] = await work(items[i]!);
      } catch (err) {
        // No item starts after a rejection.
        next = items.length;
        throw err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results;
}
