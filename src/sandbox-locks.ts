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
 *
 * Steal semantics: core can leak a held exec lock (bash-tools runtime skips
 * finalizeExec on spawn-throw/wait-rejection — see the design spec's
 * core-contract note). A waiter passing `stealAfterMs` force-releases the
 * current holder after waiting that long, keeping FIFO order; the stale
 * holder's own release becomes a no-op. An update race beats a permanent
 * hang (2026-07-03 decision).
 */

export type AcquireOpts = {
  /** Force-release the current holder after waiting this long (re-armed per blocker). */
  stealAfterMs?: number;
  /** Called just before each forced release. */
  onSteal?: () => void;
};

export type KeyedLock = {
  /** Resolves when the lock is held. Call the returned release exactly once (idempotent). */
  acquire(key: string, opts?: AcquireOpts): Promise<() => void>;
  /** Number of keys with a live chain (tests only). */
  size(): number;
  /** Drop all chains (tests only; abandons in-flight holders without rejecting waiters). */
  clear(): void;
};

type Segment = {
  /** Resolves when this segment releases (normally or via steal). */
  done: Promise<void>;
  release: () => void;
};

export function createKeyedLock(): KeyedLock {
  // Per key: FIFO of unreleased segments. segs[0] is the current holder
  // (its predecessor's done has resolved); the rest are waiters in order.
  const chains = new Map<string, Segment[]>();

  const makeSegment = (key: string): Segment => {
    let resolve!: () => void;
    const done = new Promise<void>((r) => {
      resolve = r;
    });
    let released = false;
    const seg: Segment = {
      done,
      release: () => {
        if (released) return;
        released = true;
        const segs = chains.get(key);
        if (segs) {
          const i = segs.indexOf(seg);
          if (i >= 0) segs.splice(i, 1);
          if (segs.length === 0) chains.delete(key);
        }
        resolve();
      },
    };
    return seg;
  };

  return {
    async acquire(key, opts) {
      let segs = chains.get(key);
      if (segs === undefined) {
        segs = [];
        chains.set(key, segs);
      }
      const prev = segs.length > 0 ? (segs[segs.length - 1] as Segment) : undefined;
      const seg = makeSegment(key);
      segs.push(seg);
      if (prev === undefined) return seg.release; // uncontended: holder immediately

      if (opts?.stealAfterMs === undefined) {
        await prev.done;
        return seg.release;
      }

      // Steal loop: wait for the segment directly ahead; every stealAfterMs
      // without progress, force-release the current holder (segs[0]) and
      // re-arm. FIFO order is preserved — the freed slot goes to the oldest
      // waiter, not necessarily to us.
      while (true) {
        let timer: NodeJS.Timeout | undefined;
        const timedOut = await Promise.race([
          prev.done.then(() => false),
          new Promise<boolean>((r) => {
            timer = setTimeout(() => r(true), opts.stealAfterMs);
            timer.unref?.();
          }),
        ]);
        if (timer !== undefined) clearTimeout(timer);
        if (!timedOut) return seg.release;
        // clear() detached this chain (test-only reset): stop spinning on the
        // orphaned array and proceed — the reset abandoned every hold in it.
        if (chains.get(key) !== segs) return seg.release;
        const head = segs[0];
        if (head === undefined || head === seg) return seg.release; // drained/cleared under us
        opts.onSteal?.();
        head.release(); // idempotent; the stale holder's own release becomes a no-op
      }
    },
    size: () => chains.size,
    clear: () => chains.clear(),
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
