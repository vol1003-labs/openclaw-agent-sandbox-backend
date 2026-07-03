# Per-sandbox exec mutex + sync window lock (issue #24)

Date: 2026-07-03
Issue: #24 — mirror: concurrent execs on the same sandbox race the workspace sync

## Problem

The mirror sync pipeline (`buildExecSpec` → exec → `finalizeExec`) has no
per-sandbox serialization. OpenClaw core serializes runs per *session* only, so
two sessions of the same agent (scope `agent` — one sandbox per agent) run
concurrent execs against the same Pod and the same host workspace mirror.
Interleaved sync phases then destroy each other's state:

1. **Mid-exec wipe** — B's `syncToRemote` clears the Pod workspace while A's
   exec is still running.
2. **Lost exec output** — files A's exec created are cleared by B before A's
   `syncFromRemote` downloads them.
3. **Last-writeback-wins rollback** — `syncFromRemote` is a full host-side
   replace; interleaved writebacks can roll the host workspace back to a stale
   snapshot.

fs-bridge file tools and the memory pipeline are host-first and not affected,
except that a single-path push can race a concurrent clear window.

## Decision

Two-level locking, keyed per sandbox (option (c) from brainstorming):

- **execMutex** — held for the whole exec span (`buildExecSpec` acquire →
  `finalizeExec` release). Execs on one sandbox run strictly one at a time.
- **syncWindow** — held only while `syncToRemote` / `syncFromRemote` actually
  run. fs-bridge single-path pushes wait on this lock only, so file tools stay
  responsive during a long exec and are blocked only during the short
  clear/upload and download/replace windows.

Lock ordering is fixed — execMutex is always acquired before syncWindow (the
sync calls run inside the exec span) — so no deadlock is possible.

### Keying

Locks are keyed by `claimName` (derived from `createParams.scopeKey` via
`buildClaimName`). The factory returns a **new handle per createSandbox call**
without dedup, so an instance-field mutex would not serialize across handles.
Locks live in a module-level `Map<string, …>` in a new `src/sandbox-locks.ts`.
OpenClaw core runs the plugin in a single gateway process, so a process-level
map covers all sessions of an agent. Scope: one lock per sandbox (per
claim/Pod), not per session, not global — different agents stay parallel.

### Lock primitive

Promise-FIFO chain, same style as core's command queue:

```ts
acquire(key): Promise<() => void>  // resolves when the lock is yours;
                                   // call the returned release exactly once
```

Release is idempotent (double-release is a no-op). Map entries are removed
when the chain drains, so the map does not grow unboundedly across sandboxes.

`acquire` optionally takes `{ stealAfterMs, onSteal }`: a waiter that has
waited `stealAfterMs` force-releases the current holder (idempotent — the
stale holder's own later release becomes a no-op) and keeps waiting FIFO;
the timer re-arms per blocker. See "Steal semantics" below.

## Changes

### `src/sandbox-locks.ts` (new)

Exports two keyed lock instances, `execLock` and `syncLock`, each backed by
its own map. Plus a test hook to reset state between tests.

### `src/backend.ts`

- `buildExecSpec`: acquire `execLock(claimName)` first. If `syncToRemote` (or
  anything else before returning the spec) throws, release before re-throwing.
  On success, keep the release function in a per-handle FIFO queue.
- `finalizeExec`: existing `syncFromRemote` try/catch unchanged; in `finally`,
  dequeue and call the matching release. The execMutex itself guarantees at
  most one in-flight exec per sandbox, but the FIFO keeps acquire/release
  pairing robust even if core ever overlaps calls on one handle.
- `syncToRemote` / `syncFromRemote` call sites wrap the actual sync in
  `syncLock(claimName)` acquire/release (inside the already-held execMutex).

Core-contract note (verified against the installed dist): `finalizeExec` is
invoked on both completed and failed paths in the managed-process and
streaming-HTTP runtimes (`run-attempt`: abort/spawn-error → `finalizeProcess`;
streaming `fail()`/success). **Known gap:** the bash-tools exec runtime
(`bash-tools.exec-runtime`) skips `finalizeExec` on two paths — a
`supervisor.spawn` throw after a successful `buildExecSpec`, and a
`managedRun.wait()` rejection. On those paths the exec lock leaks while the
gateway keeps running. This is a core bug to fix upstream
(finalize-on-spawn-failure); tracked as a follow-up. The exposure is rare
(transient spawn failure, e.g. EMFILE). Because a permanent hang is judged
worse than an update race, the exec lock uses waiter-side steal semantics as
a backstop — see below.

### Steal semantics (`execLockStealSeconds`)

A leaked exec lock must not require a gateway restart: a waiting
`buildExecSpec` that has been blocked for `execLockStealSeconds` (config key,
default 900 = 15 minutes) force-releases the current holder, writes a loud
warning to stderr, and keeps waiting FIFO (the timer re-arms per blocker).
Consequences, accepted by design (2026-07-03 decision — an update race beats
a permanent hang):

- If the holder was genuinely leaked (the core gap above), this self-heals —
  nothing was running, so there is no race at all.
- If the holder is a legitimate exec still running past the threshold AND
  another session is waiting, the steal reintroduces the issue-#24 race for
  that pair only. The default is high enough that ordinary execs finish well
  inside it; operators can raise it for long-build workloads.

The stale holder's release becomes a no-op (idempotent), so a late
`finalizeExec` from the stolen exec cannot release the stealer's hold. The
sync-window lock takes no steal option: `withKeyedLock` releases in `finally`
on every path, so it cannot leak.

### fs-bridge pushes (wired in `src/backend.ts`)

The `run` passed to `createMirrorFsBridge` — and the handle's exported
`runShellCommand` — are wrapped so each call holds `syncLock(claimName)` for
its duration. `fs-bridge.ts` itself is unchanged; the lock lives at the
injection point. `createWorkspaceSync` keeps the raw unwrapped run (its
clear/du commands execute inside the already-held sync window and would
self-deadlock if wrapped). Reads and host-side operations stay lock-free.

## Testing

`src/sandbox-locks.test.ts` (new) plus extensions to `backend.test.ts` /
`fs-bridge.test.ts`:

1. Two execs on the same claimName serialize — B's `syncToRemote` starts only
   after A's `finalizeExec` completes.
2. Execs on different claimNames run in parallel.
3. `syncToRemote` throw releases the lock; the next exec proceeds.
4. A push during a sync window waits; a push during the exec body (between
   syncs) does not.
5. Writeback failure in `finalizeExec` (existing catch path) still releases
   the lock.
6. Double-release is a no-op; map entry is removed once drained.

## Non-goals

- No change to core's session-level queue or cross-agent concurrency.
- No steal on the sync-window lock (it cannot leak; only the exec lock has
  the `execLockStealSeconds` backstop).
- No serialization of read-only fs-bridge operations or the memory pipeline.

## Trade-off

Execs of the same agent serialize: a long-running exec delays a delegated
child's exec. Accepted per issue #24 — file tools and memory search stay
outside the exec mutex, so conversations remain responsive.
