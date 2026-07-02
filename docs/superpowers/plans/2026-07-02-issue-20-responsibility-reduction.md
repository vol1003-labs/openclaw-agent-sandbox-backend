# Issue #20 Responsibility Reduction Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Dissolve the #20 concurrency race by removing the factory's failure rollback and dead-claim delete+recreate self-heal; dead claims fail fast with a remediation message, and the README documents that orphaned claims are reaped by the controller's TTL.

**Architecture:** All behavior changes live in `src/factory.ts` (the sandbox backend factory). The factory keeps adopt-or-create (`ensureClaim`) and the ready-wait with dead-claim *detection* (`waitForBoundReadyPod` + `DeadClaimError`), but no longer deletes claims on any path. Claim cleanup is entirely delegated to the agent-sandbox controller (`spec.lifecycle.shutdownTime` TTL) and to host-driven `manager.removeRuntime`.

**Tech Stack:** TypeScript (ESM, `.js` import specifiers), vitest, biome.

**Spec:** `docs/superpowers/specs/2026-07-02-issue-20-responsibility-reduction-design.md`

## Global Constraints

- Branch: work on `fix/review-issues-14-15-16-17` (this change supersedes part of the #14 fix on that branch).
- `waitForBoundReadyPod` dead-claim **detection** (the `MISSING_POD_RERESOLVE_THRESHOLD` counter, broken-binding handling, `DeadClaimError` throws) must remain byte-for-byte unchanged except where this plan says otherwise.
- No new dependencies.
- Verification commands: `npx vitest run` (all tests), `npm run build`, `npx biome check src/`.

---

### Task 1: factory.ts — remove rollback + self-heal, fail fast on dead claims

**Files:**
- Modify: `src/factory.ts`
- Test: `src/factory.test.ts`

**Interfaces:**
- Consumes: existing `ensureClaim`, `waitForBoundReadyPod`, `DeadClaimError` in `src/factory.ts`.
- Produces: `ensureClaim(p): Promise<void>` (no longer returns `{ createdByUs }`); `DeadClaimError` constructor becomes `constructor(claimName: string)` (the `claim` field is dropped — nothing reads it anymore). `createAgentSandboxBackendFactory` signature unchanged.

- [x] **Step 1: Rewrite the affected tests to the new behavior**

In `src/factory.test.ts`:

1a. Drop `MANAGED_BY_LABEL, MANAGED_BY_VALUE` from the `./constants.js` import (only `ASSIGNED_SANDBOX_NAME_ANNOTATION` and `SANDBOX_POD_NAME_ANNOTATION` remain).

1b. Replace the test `"rolls back a self-created claim if the pod never becomes ready"` (lines 107-130) with:

```ts
it("does NOT delete the claim when the pod never becomes ready (no rollback)", async () => {
  const deleteClaim = vi.fn(async () => {});
  const k8s = fakeK8s({
    getClaim: vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValue({ metadata: { name: "x", annotations: {} } }) as any, // never gets sandbox-name
    getPod: async () => null,
    deleteClaim,
  });
  let nowMs = 0;
  const factory = createAgentSandboxBackendFactory({
    pluginConfig: cfg,
    k8s,
    wrapperPath: "/p",
    buildHandle: handleStub,
    sleep: async (ms: number) => {
      nowMs += ms;
    }, // advance a virtual clock instead of waiting real time
    now: () => new Date(nowMs),
  } as any);
  await expect(factory(createParams as any)).rejects.toThrow(/ready|timeout/i);
  // Orphan cleanup is the controller's job (shutdownTime TTL) — never ours.
  expect(deleteClaim).not.toHaveBeenCalled();
});
```

1c. In `"adopts when createClaim loses a create race (409)"`, update only the final comment (the assertion stays):

```ts
  // must NOT delete — the factory never deletes claims
  expect(deleteClaim).not.toHaveBeenCalled();
```

1d. Replace the stateful `deadClaimK8s` helper (lines 286-347) with a stateless dead-claim fake:

```ts
/** Fake for the dead-claim scenarios: an existing claim that is not Ready and whose
 *  Pod never exists. sandboxGone: the assigned Sandbox object itself no longer exists
 *  (broken binding). */
function deadClaimK8s(opts: { sandboxGone?: boolean } = {}) {
  const deadClaim = {
    metadata: {
      name: "x",
      annotations: { [ASSIGNED_SANDBOX_NAME_ANNOTATION]: "sb-dead" },
    },
    status: { conditions: [{ type: "Ready", status: "False" }] },
  };
  const deleteClaim = vi.fn(async () => {});
  const createClaim = vi.fn();
  const k8s = fakeK8s({
    getClaim: async () => deadClaim as any,
    deleteClaim: deleteClaim as any,
    createClaim: createClaim as any,
    getSandbox: async (_ns: string, name: string) =>
      opts.sandboxGone && name === "sb-dead" ? null : { metadata: { name } },
    getPod: async () => null,
  });
  return { k8s, deleteClaim, createClaim };
}
```

1e. Replace the five recovery-era tests (`"deletes and recreates a dead claim carrying our managed-by label (#14)"`, `"detects a dead claim whose assigned Sandbox itself is gone, and heals it (#14)"`, `"waits out a slow (terminating) claim deletion before recreating"`, `"fails fast on a dead claim WITHOUT our label, and does not delete it"`, `"gives up after one recreate: a recreated claim that dies again is rolled back"`, and `"readyTimeoutSeconds bounds the TOTAL wait, including dead-claim recovery"` — lines 349-493) with these two:

```ts
it("fails fast on a dead claim: no delete, no recreate, message names the remedy (#20)", async () => {
  const { k8s, deleteClaim, createClaim } = deadClaimK8s();
  const factory = createAgentSandboxBackendFactory({
    pluginConfig: cfgLong,
    k8s,
    wrapperPath: "/p",
    buildHandle: handleStub,
    ...virtualClock(),
  } as any);
  const err = await factory(createParams as any).then(
    () => {
      throw new Error("expected rejection");
    },
    (e: unknown) => e as Error,
  );
  expect(err.message).toMatch(/dead/);
  expect(err.message).toContain("delete sandboxclaim");
  // Fail fast well before the 30s ready timeout: detection, not the timeout backstop.
  expect(deleteClaim).not.toHaveBeenCalled();
  expect(createClaim).not.toHaveBeenCalled();
});

it("fails fast when the claim's assigned Sandbox itself is gone (broken binding)", async () => {
  const { k8s, deleteClaim } = deadClaimK8s({ sandboxGone: true });
  const factory = createAgentSandboxBackendFactory({
    pluginConfig: cfgLong,
    k8s,
    wrapperPath: "/p",
    buildHandle: handleStub,
    ...virtualClock(),
  } as any);
  await expect(factory(createParams as any)).rejects.toThrow(/dead/);
  expect(deleteClaim).not.toHaveBeenCalled();
});
```

Keep unchanged: the create test, the adopt test, the 409-race test (except the comment in 1c), the pod-name-annotation test, the #17 re-resolve test, the transient-miss test, and the quota test.

- [x] **Step 2: Run the tests to verify the new ones fail**

Run: `npx vitest run src/factory.test.ts`
Expected: FAIL — the two dead-claim tests fail because the current factory still deletes+recreates (`deleteClaim`/`createClaim` get called; message lacks "delete sandboxclaim"), and the no-rollback test fails on `deleteClaim` having been called.

- [x] **Step 3: Rewrite `src/factory.ts`**

3a. Imports: drop `MANAGED_BY_LABEL, MANAGED_BY_VALUE` — the `./constants.js` import statement disappears entirely. All other imports stay (`isClaimReady` and `SandboxClaimObject` are still used by `waitForBoundReadyPod`).

3b. Simplify `DeadClaimError` (the `claim` field had one consumer, the removed managed-by check) and delete `isManagedByUs`:

```ts
/**
 * The adopted/created claim is not Ready and its resolved Pod is gone.
 * The agent-sandbox controller never recreates a dead Pod (singleton workload),
 * so this claim will not recover on its own — see isClaimReady.
 */
export class DeadClaimError extends Error {
  constructor(claimName: string) {
    super(
      `agent-sandbox: claim ${claimName} is dead (not Ready and its Pod is gone; ` +
        `the controller does not recreate sandbox Pods)`,
    );
  }
}
```

Both `throw new DeadClaimError(re.claim, p.claimName)` sites inside `waitForBoundReadyPod` become `throw new DeadClaimError(p.claimName)`.

3c. Replace the factory body (the `return async (createParams) => { ... }` block) with:

```ts
return async (createParams) => {
  const claimName = buildClaimName(createParams.scopeKey);
  const ns = cfg.namespace;
  const shutdownTime = computeRfc3339(now(), cfg.shutdownAfterSeconds);

  await ensureClaim({
    k8s,
    ns,
    claimName,
    scopeKey: createParams.scopeKey,
    warmPool: cfg.warmPool,
    shutdownTime,
  });

  const readyDeadline = now().getTime() + cfg.readyTimeoutSeconds * 1000;
  try {
    // The bound Pod name is resolved from the Sandbox's pod-name annotation
    // (falling back to the Sandbox name): under warm-pool adoption the controller's
    // Pod name can differ from the Sandbox name. See waitForBoundReadyPod /
    // resolvePodName (mirrors the controller's resolvePodName).
    const podName = await waitForBoundReadyPod({
      k8s,
      ns,
      claimName,
      cfg,
      deadline: readyDeadline,
      now,
      sleep,
    });
    return buildHandle({
      pluginConfig: cfg,
      claimName,
      podName,
      createParams,
      k8s,
      wrapperPath: deps.wrapperPath,
    });
  } catch (err) {
    if (err instanceof DeadClaimError) {
      // Deliberately no auto-recovery and no rollback: the factory never deletes
      // claims (see the design doc for #20 — a shared deterministic claim name
      // makes any delete here a race against concurrent callers). Cleanup is the
      // operator's (removeRuntime / kubectl) or the controller's (shutdownTime TTL).
      throw new Error(
        `${err.message}. The plugin does not auto-replace dead claims — remove the ` +
          `sandbox via OpenClaw (removeRuntime deletes the claim) or run ` +
          `\`kubectl -n ${ns} delete sandboxclaim ${claimName}\`, then retry.`,
        { cause: err },
      );
    }
    throw err;
  }
};
```

(Removed relative to the current code: the `let { createdByUs } = ...` destructuring, the `recreated` flag, the `for (;;)` loop, the recovery branch with `deleteClaim` + `waitForClaimDeletion` + re-`ensureClaim`, and the `if (createdByUs) deleteClaim` rollback.)

3d. `ensureClaim` returns `Promise<void>`; drop the `createdByUs` bookkeeping (docstring updated — the old one explained rollback ownership):

```ts
/**
 * Ensure the SandboxClaim exists and its shutdownTime is extended.
 * Never deletes: orphans from failed setups are reaped by the controller's
 * shutdownTime TTL, not rolled back here.
 */
async function ensureClaim(p: {
  k8s: SandboxK8sApi;
  ns: string;
  claimName: string;
  scopeKey: string;
  warmPool: string;
  shutdownTime: string;
}): Promise<void> {
  const existing = await p.k8s.getClaim(p.ns, p.claimName);
  if (existing != null) {
    // Adopt: extend the idle shutdownTime so the controller does not reap it under us.
    await p.k8s.patchClaim(p.ns, p.claimName, buildShutdownPatch(p.shutdownTime));
    return;
  }

  const manifest = buildClaimManifest({
    name: p.claimName,
    namespace: p.ns,
    warmPool: p.warmPool,
    scopeKey: p.scopeKey,
    shutdownTimeRfc3339: p.shutdownTime,
  });
  try {
    await p.k8s.createClaim(p.ns, manifest);
  } catch (err) {
    if (err instanceof QuotaExceededError) {
      // Quota errors: nothing was created, so nothing lingers.
      throw new Error(`agent-sandbox: cannot create sandbox for ${p.scopeKey}: ${err.message}`);
    }
    if (err instanceof AlreadyExistsError) {
      // Lost a concurrent create race: another caller created the claim first — adopt it.
      const raced = await p.k8s.getClaim(p.ns, p.claimName);
      if (raced == null) {
        // Claim vanished immediately after the race — unusual, surface the error.
        throw err;
      }
      await p.k8s.patchClaim(p.ns, p.claimName, buildShutdownPatch(p.shutdownTime));
      return;
    }
    throw err;
  }
}
```

3e. Delete `waitForClaimDeletion` entirely (function + docstring, current lines 208-229).

3f. Everything inside `waitForBoundReadyPod` stays as is, except the two `DeadClaimError` constructor calls from 3b. The `SandboxClaimObject` type import stays (still used by `resolveFromClaim`'s return type).

- [x] **Step 4: Run the full test suite and static checks**

Run: `npx vitest run && npm run build && npx biome check src/`
Expected: all tests PASS, build clean, biome clean (the removed imports would otherwise flag).

- [x] **Step 5: Commit**

```bash
git add src/factory.ts src/factory.test.ts
git commit -m "fix: drop factory rollback and dead-claim self-heal; fail fast on dead claims (#20)

The delete+recreate recovery and the createdByUs rollback were the two
ingredients of the #20 race (concurrent callers deleting each other's
recreated claim behind the shared deterministic claim name). Neither
responsibility exists in OpenClaw's built-in backends: orphaned claims
are reaped by the controller's shutdownTime TTL, and dead claims now
fail fast with the removal remedy in the message.

Reverts the auto-recovery half of the #14 fix by design.

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 2: README — document claim lifecycle and orphaned claims

**Files:**
- Modify: `README.md` (insert a new section between "Host wiring" and the final NetworkPolicy paragraph, i.e. before current line 93)

**Interfaces:**
- Consumes: nothing from Task 1 (prose only; must agree with Task 1's fail-fast message).
- Produces: nothing consumed by other tasks.

- [x] **Step 1: Insert the lifecycle section**

Add before the `NetworkPolicy, quotas, ...` closing paragraph:

```markdown
## Claim lifecycle & orphaned claims

The plugin creates and adopts `SandboxClaim`s but deliberately does minimal lifecycle
management, mirroring OpenClaw's built-in sandbox backends:

- **Reaping is the controller's job.** Every claim is created with
  `spec.lifecycle.shutdownTime` = now + `shutdownAfterSeconds` (`shutdownPolicy:
  Delete`), extended on each use. The plugin never deletes claims on its own — not
  even when sandbox setup fails partway.
- **Dead claims fail fast, not self-heal.** A claim whose Pod is gone and never comes
  back (the controller does not recreate sandbox Pods) makes the backend fail with an
  error naming the claim; it is not auto-replaced.
- **Config changes can orphan claims.** Changing `namespace` leaves old claims where
  the plugin no longer looks. Changing `warmPool` is only *reported* as a config
  mismatch (`describeRuntime`); existing claims keep the pool they were created with.

Orphaned or dead claims therefore linger until their `shutdownTime` TTL fires. To
clean up immediately, remove the sandbox via OpenClaw (drives `removeRuntime`, which
deletes the claim) or run `kubectl -n <namespace> delete sandboxclaim <claim-name>`.
```

- [x] **Step 2: Sanity-check rendering**

Run: `grep -n "Claim lifecycle" README.md`
Expected: the heading appears once, after the RBAC block and before the NetworkPolicy paragraph.

- [x] **Step 3: Commit**

```bash
git add README.md
git commit -m "docs: README note on claim lifecycle and orphaned claims

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 3: Verification and issue bookkeeping

**Files:**
- None (verification + GitHub only).

**Interfaces:**
- Consumes: Tasks 1-2 committed on `fix/review-issues-14-15-16-17`.

- [x] **Step 1: Full verification**

Run: `npx vitest run && npm run build && npx biome check src/`
Expected: everything green. Also `git status` must be clean.

- [x] **Step 2: Comment on #14 recording the reversal**

```bash
gh issue comment 14 --repo vol1003-labs/openclaw-agent-sandbox-backend --body "Design reversal (from the #20 follow-up): the auto delete+recreate recovery added for this issue is removed again. Comparing against OpenClaw's built-in backends showed neither failure rollback nor broken-runtime recovery is a backend responsibility, and the delete window it opened is exactly what made #20 racy. Dead claims are still *detected* early (no full-timeout burn) but now fail fast with a removal remedy (OpenClaw sandbox remove / kubectl delete sandboxclaim); orphans are reaped by the controller's shutdownTime TTL. See docs/superpowers/specs/2026-07-02-issue-20-responsibility-reduction-design.md."
```

- [x] **Step 3: Ensure the eventual PR closes #20**

When the branch's PR is created/updated (finishing-a-development-branch), the PR body must contain `Closes #20`. Do not close #20 manually.
