# Design: Resolve #20 by reducing factory lifecycle responsibility

Date: 2026-07-02
Issue: #20 (concurrent callers can race the dead-claim delete+recreate recovery;
follow-up from the review of the #14 fix, PR #19)
Base branch: `fix/review-issues-14-15-16-17`

## Problem

While caller A performs the dead-claim recovery (delete + recreate), caller B's
`waitForBoundReadyPod` can observe `getClaim === null` and throw "claim disappeared";
if B has `createdByUs === true`, its rollback then best-effort-deletes the claim A just
recreated — failing both callers. The deterministic per-scopeKey claim name means the
rollback was always a shared-name delete, but delete+recreate enlarged the window.

## Decision (user-approved): remove the responsibility, not patch the race

A comparison against OpenClaw's built-in backends (docker, ssh — read from the bundled
dist) showed the plugin exceeds what backends do elsewhere:

- The SDK contract: the **factory** creates-or-reuses and returns a live handle; the
  optional **manager** (`describeRuntime`/`removeRuntime`) is what the host's
  `list`/`remove`/prune paths drive. Idle shutdown/reaping is the host's (or here, the
  agent-sandbox controller's) job, not the factory's.
- The Docker backend does **no** failure rollback (partially created containers are
  left in place) and **no** broken-runtime recovery (only "missing → create",
  "stopped → start", and config-hash drift rm+recreate on the next acquisition).
- Neither the host nor the built-in backends serialize concurrent factory calls.

Both #20 ingredients — the rollback delete and the delete+recreate window — are
responsibilities the built-in backends do not take. Removing them dissolves the race
instead of coordinating it (the mutex/UID-precondition alternative was considered and
rejected as adding coordination machinery to defend an overreach).

Out of scope (explicitly): config-drift remediation. Docker rm+recreates on hash
mismatch inside the factory, keyed off a self-describing container label. The K8s
equivalent (`claim.spec.warmPoolRef.name !== cfg.warmPool`) is possible but inherently
partial — a `namespace` change orphans the old claim where the plugin can no longer see
it — so drift stays report-only (`describeRuntime.configLabelMatch`) and is left to the
operator. Documented in the README instead (see below).

## Changes

### 1. Drop the failure rollback (`src/factory.ts`)

Delete the catch-side `if (createdByUs) deleteClaim(...)` and the `createdByUs`
bookkeeping end to end: `ensureClaim` no longer returns it (the AlreadyExistsError
adopt path itself stays). Orphaned claims from failed setups are reaped by the
controller via `spec.lifecycle.shutdownTime` + `shutdownPolicy: Delete` — the same
TTL that already backstops zombie sandboxes.

### 2. Drop the delete+recreate self-heal; fail fast on dead claims (revisits #14)

Remove the recovery loop from the factory: the `recreated` flag, the
`deleteClaim` → `waitForClaimDeletion` → re-`ensureClaim` sequence, and
`waitForClaimDeletion` itself. `isManagedByUs` and the managed/foreign message split
go too — the plugin no longer auto-deletes either kind.

Dead-claim **detection** in `waitForBoundReadyPod` stays exactly as is (consecutive
broken-binding/missing-Pod counter → `DeadClaimError`): without it a dead claim burns
the full `readyTimeoutSeconds` with a generic timeout. The factory now converts
`DeadClaimError` into a fail-fast error whose message names the claim and the remedy:
remove the sandbox via OpenClaw (`removeRuntime` deletes the claim) or
`kubectl delete sandboxclaim <name>`, then retry. `describeRuntime` already reports
such claims as `running: false` (Ready-gated), so the host's view agrees.

With no recovery loop, `readyDeadline` no longer spans phases; it simplifies back to
a single `waitForBoundReadyPod` budget. The `for (;;)` wrapper collapses to a plain
call.

### 3. README: document orphaned claims

Add a lifecycle note (after "Host wiring"): claim reaping is delegated to the
controller's `shutdownTime` TTL (`shutdownAfterSeconds`); the plugin does not roll
back claims on failed setup, and dead claims are not auto-replaced — so claims can
linger until the TTL fires. Changing `namespace` orphans old claims where the plugin
no longer looks. Immediate cleanup: OpenClaw's sandbox remove, or
`kubectl delete sandboxclaim`.

### 4. Issue bookkeeping

Close #20 via this change (the race's two ingredients no longer exist). Comment on
#14 recording the reversal: auto-recovery traded away for fail-fast + a clear remedy,
per the backend-responsibility comparison.

## What #20's race becomes

No factory-initiated delete window exists anymore; "claim disappeared" can only fire
if something external (TTL, operator, host remove) deletes the claim mid-wait, and the
thrower no longer deletes anything on the way out — one caller fails with a clear
error, nobody destroys a neighbor's claim. Concurrent create/create still resolves via
the existing AlreadyExistsError adopt path.

## Tests (`src/factory.test.ts`)

Rework the recovery/rollback suites:

- Dead claim (ours or foreign) → fail fast; `deleteClaim` is **never** called; message
  names the claim and the remedy.
- Any wait failure after we created the claim → error propagates and `deleteClaim` is
  **not** called (rollback removed).
- Existing coverage that must survive: adopt-or-create, AlreadyExistsError adoption,
  Pod-name re-resolution (#17), transient-miss tolerance, ready-timeout backstop.
- Drop: recreate-success, recreate-twice-dead, foreign-label-no-delete (superseded by
  the unified fail-fast case), `waitForClaimDeletion` suites.
