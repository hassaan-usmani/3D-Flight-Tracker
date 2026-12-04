/**
 * ttl-cache.js - "remember this answer for a while" with request sharing.
 *
 *   const cached = createTtlCache();
 *   const board = await cached("JED:1", 59000, () => fetchBoard("JED", 1));
 *
 * - a fresh answer is returned without calling `load` again,
 * - callers that arrive while `load` is still running share its promise,
 * - failures are never remembered (the next caller tries again).
 */

"use strict";

function createTtlCache() {
  /** @type {Map<string, {value?: any, at?: number, ttl?: number, inflight?: Promise<any>|null}>} */
  const entries = new Map();

  return function cached(key, ttlMs, load) {
    const now = Date.now();

    // Keep the map from growing without bound.
    if (entries.size > 200) {
      for (const [k, e] of entries) {
        if (!e.inflight && now - (e.at || 0) > (e.ttl || 0)) entries.delete(k);
      }
    }

    const entry = entries.get(key) || {};
    entries.set(key, entry);

    if (entry.at !== undefined && now - entry.at < ttlMs) return Promise.resolve(entry.value);
    if (entry.inflight) return entry.inflight;

    entry.inflight = Promise.resolve()
      .then(load)
      .then((value) => {
        entry.value = value;
        entry.at = Date.now();
        entry.ttl = ttlMs;
        return value;
      })
      .finally(() => {
        entry.inflight = null;
      });
    entry.inflight.catch(() => {}); // the callers handle the error; avoid "unhandled rejection"
    return entry.inflight;
  };
}

module.exports = { createTtlCache };
