/**
 * What a lookup answered about a connection's peer, kept for the connection: its address cannot change while it is
 * open, so every request on a kept-alive connection can share one whois. A kept answer lasts `ttlMs`, or for as long
 * as the connection lives without one, and a lookup that failed is not kept, so the next request asks again. Keyed
 * by the socket object, never by its address, so a new connection from the same address always asks afresh.
 */
export function perSocket<T>(ttlMs = Infinity, now: () => number = Date.now): (socket: object, ask: () => Promise<T>) => Promise<T> {
  const kept = new WeakMap<object, { at: number; pending: Promise<T> }>();
  return (socket, ask) => {
    const hit = kept.get(socket);
    if (hit !== undefined && now() - hit.at < ttlMs) return hit.pending;
    const entry = { at: now(), pending: ask() };
    kept.set(socket, entry);
    entry.pending.catch(() => { if (kept.get(socket) === entry) kept.delete(socket); });
    return entry.pending;
  };
}
