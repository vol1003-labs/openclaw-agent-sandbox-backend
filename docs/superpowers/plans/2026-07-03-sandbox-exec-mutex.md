# Per-Sandbox Exec Mutex Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Serialize execs per sandbox (issue #24) with a two-level keyed lock: an exec mutex spanning `buildExecSpec` → `finalizeExec`, plus a short sync-window lock that fs-bridge pushes wait on.

**Architecture:** A new `src/sandbox-locks.ts` module holds promise-FIFO keyed locks in module-level maps keyed by `claimName` (the factory creates a new handle per call, so instance fields cannot serialize across handles). `backend.ts` acquires the exec lock in `buildExecSpec` and releases in `finalizeExec`; sync calls and the handle/fs-bridge `runShellCommand` are wrapped in the sync-window lock. Lock order is always execLock → syncLock, so no deadlock.

**Tech Stack:** TypeScript (ESM, `.js` import suffixes), vitest, biome.

**Spec:** `docs/superpowers/specs/2026-07-03-sandbox-exec-mutex-design.md`

## Global Constraints

- Keys are `claimName` (derived from scopeKey): one lock per sandbox, different agents stay parallel.
- No timeout/steal on locks; release is idempotent; map entries drain when the chain empties.
- `createWorkspaceSync` keeps the **unwrapped** `runShellCommand` — its internal clear/du commands run inside an already-held sync window; wrapping them would deadlock.
- Existing `backend.test.ts` tests reuse one claimName without calling `finalizeExec` — every describe block touching `buildExecSpec` needs `beforeEach(resetSandboxLocksForTests)` or the suite deadlocks.
- Run tests with `npx vitest run <file>`; full gate is `npm test && npm run typecheck && npm run check`.

---

### Task 1: Keyed lock module

**Files:**
- Create: `src/sandbox-locks.ts`
- Test: `src/sandbox-locks.test.ts`

**Interfaces:**
- Produces: `createKeyedLock(): KeyedLock` where `KeyedLock = { acquire(key: string): Promise<() => void>; size(): number; clear(): void }`; `withKeyedLock(lock, key, fn)` returning a same-signature async wrapper; singletons `execLock`, `syncLock`; `resetSandboxLocksForTests()`.

- [ ] **Step 1: Write the failing test**

Create `src/sandbox-locks.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { createKeyedLock, execLock, syncLock, withKeyedLock } from "./sandbox-locks.js";

const tick = () => new Promise<void>((r) => setImmediate(r));

describe("createKeyedLock", () => {
  it("grants the lock FIFO per key", async () => {
    const lock = createKeyedLock();
    const events: string[] = [];
    const r1 = await lock.acquire("k");
    const p2 = lock.acquire("k").then((r) => {
      events.push("2");
      return r;
    });
    const p3 = lock.acquire("k").then((r) => {
      events.push("3");
      return r;
    });
    await tick();
    expect(events).toEqual([]); // both blocked while r1 held
    r1();
    const r2 = await p2;
    await tick();
    expect(events).toEqual(["2"]); // 3 still blocked
    r2();
    const r3 = await p3;
    expect(events).toEqual(["2", "3"]);
    r3();
  });

  it("keys are independent", async () => {
    const lock = createKeyedLock();
    const rA = await lock.acquire("a");
    const rB = await lock.acquire("b"); // resolves without waiting on "a"
    rA();
    rB();
  });

  it("release is idempotent (double release does not free the next holder's slot)", async () => {
    const lock = createKeyedLock();
    const r1 = await lock.acquire("k");
    r1();
    const r2 = await lock.acquire("k");
    r1(); // stale double-release: must be a no-op
    let third = false;
    const p3 = lock.acquire("k").then((r) => {
      third = true;
      return r;
    });
    await tick();
    expect(third).toBe(false); // still held by r2
    r2();
    (await p3)();
  });

  it("drops the map entry once the chain drains", async () => {
    const lock = createKeyedLock();
    const r = await lock.acquire("k");
    expect(lock.size()).toBe(1);
    r();
    await tick();
    expect(lock.size()).toBe(0);
  });
});

describe("withKeyedLock", () => {
  it("holds the lock for the duration of fn and passes args/result through", async () => {
    const lock = createKeyedLock();
    let resolveFn!: () => void;
    const gate = new Promise<void>((r) => {
      resolveFn = r;
    });
    const wrapped = withKeyedLock(lock, "k", async (x: number) => {
      await gate;
      return x * 2;
    });
    const p = wrapped(21);
    await tick();
    let acquired = false;
    const waiter = lock.acquire("k").then((r) => {
      acquired = true;
      return r;
    });
    await tick();
    expect(acquired).toBe(false); // held while fn runs
    resolveFn();
    await expect(p).resolves.toBe(42);
    (await waiter)();
  });

  it("releases on fn rejection", async () => {
    const lock = createKeyedLock();
    const wrapped = withKeyedLock(lock, "k", async () => {
      throw new Error("boom");
    });
    await expect(wrapped()).rejects.toThrow("boom");
    (await lock.acquire("k"))(); // acquirable again
  });
});

describe("singletons", () => {
  it("exports distinct execLock and syncLock instances", async () => {
    const r = await execLock.acquire("same-key");
    const rSync = await syncLock.acquire("same-key"); // independent: no wait
    r();
    rSync();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/sandbox-locks.test.ts`
Expected: FAIL — cannot resolve `./sandbox-locks.js`.

- [ ] **Step 3: Write the implementation**

Create `src/sandbox-locks.ts`:

```ts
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
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run src/sandbox-locks.test.ts`
Expected: PASS (7 tests).

- [ ] **Step 5: Commit**

```bash
git add src/sandbox-locks.ts src/sandbox-locks.test.ts
git commit -m "feat(locks): keyed promise-FIFO locks for per-sandbox serialization (#24)"
```

---

### Task 2: Exec mutex in backend

**Files:**
- Modify: `src/backend.ts` (imports; `buildExecSpec` at ~line 79; `finalizeExec` at ~line 92)
- Test: `src/backend.test.ts`

**Interfaces:**
- Consumes: `execLock.acquire(key): Promise<() => void>`, `resetSandboxLocksForTests()` from Task 1.
- Produces: `buildExecSpec` blocks until the sandbox's exec lock is free; `finalizeExec` releases it. Release-on-throw in `buildExecSpec`.

- [ ] **Step 1: Write the failing tests**

In `src/backend.test.ts`, add to the imports:

```ts
import { beforeEach } from "vitest";
import { resetSandboxLocksForTests, syncLock } from "./sandbox-locks.js";
```

Add a top-level reset so existing tests (which reuse one claimName and never call `finalizeExec`) keep passing once the lock exists:

```ts
beforeEach(() => {
  resetSandboxLocksForTests();
});
```

Add a new describe block at the end of the file:

```ts
describe("per-sandbox exec mutex (issue #24)", () => {
  const execParams = { command: "x", env: {}, usePty: false } as const;
  const finalizeParams = { status: "completed", exitCode: 0, timedOut: false, token: {} } as const;
  const eventSync = (tag: string, events: string[]) => ({
    syncToRemote: async () => {
      events.push(`${tag}:to`);
    },
    syncFromRemote: async () => {
      events.push(`${tag}:from`);
    },
  });
  const tick = () => new Promise<void>((r) => setImmediate(r));

  it("serializes execs on the same claim across handles", async () => {
    const events: string[] = [];
    const a = createAgentSandboxBackend(baseArgs(), eventSync("A", events));
    const b = createAgentSandboxBackend(baseArgs(), eventSync("B", events));
    await a.buildExecSpec(execParams);
    const bSpec = b.buildExecSpec(execParams);
    await tick();
    expect(events).toEqual(["A:to"]); // B blocked until A finalizes
    await a.finalizeExec?.(finalizeParams);
    await bSpec;
    expect(events).toEqual(["A:to", "A:from", "B:to"]);
    await b.finalizeExec?.(finalizeParams);
  });

  it("execs on different claims run in parallel", async () => {
    const events: string[] = [];
    const argsB = { ...baseArgs(), claimName: "agent-sandbox-other-cafe" };
    const a = createAgentSandboxBackend(baseArgs(), eventSync("A", events));
    const b = createAgentSandboxBackend(argsB, eventSync("B", events));
    await a.buildExecSpec(execParams); // A holds its lock, no finalize yet
    await b.buildExecSpec(execParams); // must not wait on A
    expect(events).toEqual(["A:to", "B:to"]);
    await a.finalizeExec?.(finalizeParams);
    await b.finalizeExec?.(finalizeParams);
  });

  it("releases the lock when syncToRemote throws", async () => {
    const failing = {
      syncToRemote: async () => {
        throw new Error("upload broke");
      },
      syncFromRemote: async () => {},
    };
    const events: string[] = [];
    const bad = createAgentSandboxBackend(baseArgs(), failing);
    await expect(bad.buildExecSpec(execParams)).rejects.toThrow("upload broke");
    const ok = createAgentSandboxBackend(baseArgs(), eventSync("OK", events));
    await ok.buildExecSpec(execParams); // would hang if the lock leaked
    expect(events).toEqual(["OK:to"]);
    await ok.finalizeExec?.(finalizeParams);
  });

  it("releases the lock even when the writeback fails", async () => {
    const events: string[] = [];
    const failingBack = {
      syncToRemote: async () => {},
      syncFromRemote: async () => {
        throw new Error("writeback broke");
      },
    };
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const a = createAgentSandboxBackend(baseArgs(), failingBack);
      await a.buildExecSpec(execParams);
      await a.finalizeExec?.(finalizeParams);
      const next = createAgentSandboxBackend(baseArgs(), eventSync("N", events));
      await next.buildExecSpec(execParams); // would hang if the lock leaked
      expect(events).toEqual(["N:to"]);
      await next.finalizeExec?.(finalizeParams);
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("finalizeExec without a prior buildExecSpec is a no-op release", async () => {
    const events: string[] = [];
    const a = createAgentSandboxBackend(baseArgs(), eventSync("A", events));
    await a.finalizeExec?.(finalizeParams); // must not throw
    expect(events).toEqual(["A:from"]);
  });
});
```

Note: `baseArgs()`, `createAgentSandboxBackend`, and `vi` already exist in this file.

- [ ] **Step 2: Run tests to verify the new ones fail**

Run: `npx vitest run src/backend.test.ts`
Expected: FAIL — "serializes execs" gets `["A:to", "B:to"]` (no blocking); the leak tests pass trivially. Existing tests still pass.

- [ ] **Step 3: Implement the exec mutex**

In `src/backend.ts`, add the import:

```ts
import { execLock } from "./sandbox-locks.js";
```

Inside `createAgentSandboxBackend`, after the `sync` const (~line 68), add:

```ts
  // Issue #24: execs on one sandbox run strictly one at a time — core's queue
  // serializes per session only, so concurrent sessions of the same agent
  // would otherwise interleave sync phases destructively. Acquired in
  // buildExecSpec, released in finalizeExec (core calls it on both completed
  // and failed paths). FIFO pairing; the mutex itself keeps it length ≤ 1.
  const pendingExecReleases: Array<() => void> = [];
```

Replace the `buildExecSpec` body:

```ts
    async buildExecSpec({ command, workdir, env, usePty }): Promise<SandboxBackendExecSpec> {
      const release = await execLock.acquire(claimName);
      // Host stays canonical: the Pod copy is rebuilt before every exec, so a
      // failed sync must fail the exec rather than run against stale state.
      try {
        await sync.syncToRemote();
      } catch (err) {
        release();
        throw err;
      }
      pendingExecReleases.push(release);
      const inPodCommand = ["/bin/sh", "-c", command];
      return {
        argv: wrapperArgvFor(inPodCommand, usePty, workdir),
        env: buildWrapperEnv(env ?? {}),
        stdinMode: "pipe-open",
        finalizeToken: { syncBack: true },
      };
    },
```

Replace the `finalizeExec` body:

```ts
    async finalizeExec() {
      // rw-gated internally; runs even on failed execs — partial artifacts
      // beat silent loss.
      try {
        await sync.syncFromRemote();
      } catch (err) {
        // Design §6: a failed writeback must not flip a successful exec to
        // failed — surface it loudly and keep the exec status truthful.
        process.stderr.write(
          `agent-sandbox sync: writeback failed: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      } finally {
        pendingExecReleases.shift()?.();
      }
    },
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/backend.test.ts src/sandbox-locks.test.ts`
Expected: PASS (all, including pre-existing backend tests thanks to the `beforeEach` reset).

- [ ] **Step 5: Commit**

```bash
git add src/backend.ts src/backend.test.ts
git commit -m "fix(mirror): per-sandbox exec mutex spanning buildExecSpec→finalizeExec (#24)"
```

---

### Task 3: Sync window lock for syncs and pushes

**Files:**
- Modify: `src/backend.ts` (sync wrappers after the `sync` const; `runShellCommand` uses in the handle object at ~lines 106-113)
- Test: `src/backend.test.ts`

**Interfaces:**
- Consumes: `syncLock`, `withKeyedLock` from Task 1.
- Produces: `syncToRemote`/`syncFromRemote` hold `syncLock(claimName)` while running; the handle's exported `runShellCommand` and the fs-bridge `run` wait on the same lock. `createWorkspaceSync` keeps the raw `runShellCommand` (its clear/du commands run inside the held window).

- [ ] **Step 1: Write the failing tests**

Append inside the `per-sandbox exec mutex (issue #24)` describe block (or a sibling block) in `src/backend.test.ts`:

```ts
describe("sync window lock (issue #24)", () => {
  const tick = () => new Promise<void>((r) => setImmediate(r));

  it("a push (runShellCommand) waits out an in-flight sync window", async () => {
    const release = await syncLock.acquire("agent-sandbox-coding-deadbeef");
    const h = createAgentSandboxBackend(baseArgs(), noopSync);
    // wrapperPath does not exist, so node exits non-zero — allowFailure keeps
    // the promise resolving; what we assert is that it cannot settle while
    // the sync window is held.
    const p = h.runShellCommand({ script: "true", allowFailure: true });
    let settled = false;
    void p.finally(() => {
      settled = true;
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(settled).toBe(false);
    release();
    await expect(p).resolves.toBeDefined();
  });

  it("a sync holds the window: a push cannot start mid-sync", async () => {
    let releaseSyncGate!: () => void;
    const gate = new Promise<void>((r) => {
      releaseSyncGate = r;
    });
    const gatedSync = {
      syncToRemote: async () => {
        await gate; // sync window stays open until we say so
      },
      syncFromRemote: async () => {},
    };
    const h = createAgentSandboxBackend(baseArgs(), gatedSync);
    const specP = h.buildExecSpec({ command: "x", env: {}, usePty: false });
    await tick();
    const push = h.runShellCommand({ script: "true", allowFailure: true });
    let pushSettled = false;
    void push.finally(() => {
      pushSettled = true;
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(pushSettled).toBe(false); // blocked by the open sync window
    releaseSyncGate();
    await specP;
    await expect(push).resolves.toBeDefined();
    await h.finalizeExec?.({ status: "completed", exitCode: 0, timedOut: false, token: {} });
  });

  it("fs-bridge run goes through the sync window lock", async () => {
    const release = await syncLock.acquire("agent-sandbox-coding-deadbeef");
    const h = createAgentSandboxBackend(baseArgs(), noopSync);
    const bridge = h.createFsBridge?.({
      sandbox: {
        workspaceDir: "/host/ws",
        agentWorkspaceDir: "/host/agent",
        workspaceAccess: "rw",
        containerName: "runner",
        containerWorkdir: "/workspace",
        docker: {},
      },
    } as any);
    // mkdirp pushes to the Pod before touching the host — it must wait.
    const p = bridge?.mkdirp({ filePath: "newdir" });
    let settled = false;
    void p?.finally(() => {
      settled = true;
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(settled).toBe(false);
    release();
    // The push itself fails (fake wrapperPath ⇒ non-zero exit without
    // allowFailure) — rejection is fine; the assertion is the wait.
    await p?.catch(() => {});
  });
});
```

Note: `mkdirp` on a real host path would `mkdir` under `/host/ws` — it rejects at the pod-push step first (fake wrapper exits non-zero, no `allowFailure`), so no host dir is created.

- [ ] **Step 2: Run tests to verify the new ones fail**

Run: `npx vitest run src/backend.test.ts`
Expected: FAIL — the three new tests observe `settled === true` (nothing waits yet).

- [ ] **Step 3: Implement the sync window**

In `src/backend.ts`, extend the locks import:

```ts
import { execLock, syncLock, withKeyedLock } from "./sandbox-locks.js";
```

After the `sync` const (before `pendingExecReleases`), add:

```ts
  // Sync window (issue #24): the clear/upload and download/replace phases and
  // single-path pushes never interleave on one sandbox. Pushes wait out a
  // sync window but NOT the exec body, so file tools stay responsive during
  // long execs. Always taken inside the exec mutex — fixed order, no deadlock.
  const syncToRemote = withKeyedLock(syncLock, claimName, (signal?: AbortSignal) =>
    sync.syncToRemote(signal),
  );
  const syncFromRemote = withKeyedLock(syncLock, claimName, (signal?: AbortSignal) =>
    sync.syncFromRemote(signal),
  );
  // createWorkspaceSync keeps the raw runShellCommand: its clear/du commands
  // run inside the already-held window and would self-deadlock if wrapped.
  const runShellCommandLocked = withKeyedLock(syncLock, claimName, runShellCommand);
```

Then swap the call sites:
- In `buildExecSpec`: `await sync.syncToRemote()` → `await syncToRemote()`.
- In `finalizeExec`: `await sync.syncFromRemote()` → `await syncFromRemote()`.
- In the returned handle object: `runShellCommand,` → `runShellCommand: runShellCommandLocked,` and in `createFsBridge`: `run: runShellCommand,` → `run: runShellCommandLocked,`.

The `sync` const itself (and `createWorkspaceSync`'s `run: runShellCommand`) stays untouched.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/backend.test.ts src/fs-bridge.test.ts src/sandbox-locks.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/backend.ts src/backend.test.ts
git commit -m "fix(mirror): sync-window lock so pushes never race a clear/replace (#24)"
```

---

### Task 4: Changelog and full verification

**Files:**
- Modify: `CHANGELOG.md` (under `## [Unreleased]`)

- [ ] **Step 1: Add the changelog entry**

Under `## [Unreleased]` in `CHANGELOG.md`, add:

```markdown
### Fixed

- Concurrent execs on the same sandbox no longer race the workspace sync:
  a per-sandbox exec mutex (keyed by claim name) serializes
  `buildExecSpec` → exec → `finalizeExec`, and a short sync-window lock keeps
  fs-bridge single-path pushes from racing a mid-clear/replace. File tools and
  memory search stay outside the exec mutex, so conversations remain
  responsive during long execs. (#24)
```

- [ ] **Step 2: Run the full gate**

Run: `npm test && npm run typecheck && npm run check`
Expected: all pass, no lint/format diagnostics.

- [ ] **Step 3: Commit**

```bash
git add CHANGELOG.md
git commit -m "docs: changelog for per-sandbox exec serialization (#24)"
```
