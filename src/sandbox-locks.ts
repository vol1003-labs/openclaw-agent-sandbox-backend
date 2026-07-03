/**
 * Per-sandbox keyed async locks (issue #24).
 *
 * The factory returns a NEW backend handle per createSandbox call (no dedup),
 * so serialization must live at module level, keyed by claimName: one lock
 * per sandbox (per claim/Pod), shared by every handle in the gateway process.
 * Promise-FIFO chain, same style as core's command queue.
 *
 * Lock order is fixed — execLock is always acquired before syncLock (sync
 * calls run inside the exec span) — so no deadlock is possible.
 */

export type KeyedLock = {
  /** Resolves when the lock is held. Call the returned release exactly once (idempotent). */
  acquire(key: string): Promise<() => void>;
  /** Number of keys with a live chain (tests only). */
  size(): number;
  /** Drop all chains (tests only). */
  clear(): void;
};

export function createKeyedLock(): KeyedLock {
  const tails = new Map<string, Promise<void>>();
  return {
    async acquire(key) {
      const prev = tails.get(key) ?? Promise.resolve();
      let release!: () => void;
      const current = new Promise<void>((resolve) => {
        let released = false;
        release = () => {
          if (released) return;
          released = true;
          resolve();
        };
      });
      const tail = prev.then(() => current);
      tails.set(key, tail);
      // Drop the entry once the chain drains so the map stays bounded.
      void tail.then(() => {
        if (tails.get(key) === tail) tails.delete(key);
      });
      await prev;
      return release;
    },
    size: () => tails.size,
    clear: () => tails.clear(),
  };
}

/** Wrap fn so every call runs under lock[key]; releases on return or throw. */
export function withKeyedLock<A extends unknown[], R>(
  lock: KeyedLock,
  key: string,
  fn: (...args: A) => Promise<R>,
): (...args: A) => Promise<R> {
  return async (...args) => {
    const release = await lock.acquire(key);
    try {
      return await fn(...args);
    } finally {
      release();
    }
  };
}

/** Serializes the whole exec span (buildExecSpec → finalizeExec) per sandbox. */
export const execLock = createKeyedLock();

/** Held only while a sync (clear/upload, download/replace) or fs-bridge push runs. */
export const syncLock = createKeyedLock();

/** Tests share module singletons; abandoned holds would deadlock the next test. */
export function resetSandboxLocksForTests(): void {
  execLock.clear();
  syncLock.clear();
}
