# Refactor: Cohesion Cleanups Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Behavior-preserving refactors from the 2026-07-02 full-project review: consolidate the wrapper CLI protocol into one module, and remove three small intra-file duplications (backend env construction, factory claim-ensure block, k8s-client error/condition patterns).

**Architecture:** No new features, no public-behavior change. Four independent tasks, each keeps the existing 56-test suite green. One new test file (`wrapper-protocol.test.ts`) adds a round-trip property the old layout could not express.

**Tech Stack:** TypeScript (ESM, `.js` import suffixes required), vitest, biome, tsc.

## Global Constraints

- Pure refactor: all existing tests must stay green unchanged in meaning (import paths may change).
- Relative imports MUST end in `.js` (ESM + tsc build): `import { x } from "./wrapper-protocol.js"`.
- After every task: `npm run typecheck && npm test && npm run check` must all pass (exit 0).
- Do not change `package.json`, `openclaw.plugin.json`, or anything under `docs/` except this plan's checkboxes.
- Commit per task with a `refactor:` prefix.

---

### Task 1: Consolidate the wrapper CLI protocol into `src/wrapper-protocol.ts`

`buildWrapperArgv` (serializer, `src/exec-spec.ts`) and `parseWrapperArgs` (parser, `src/wrapper-args.ts`) implement the two halves of one flag protocol but live in different files that must stay in sync silently. Merge them into one module and pin the invariant with a round-trip test.

**Files:**
- Create: `src/wrapper-protocol.ts` (merged content of `src/exec-spec.ts` + `src/wrapper-args.ts`)
- Create: `src/wrapper-protocol.test.ts` (merged tests + new round-trip test)
- Delete: `src/exec-spec.ts`, `src/exec-spec.test.ts`, `src/wrapper-args.ts`, `src/wrapper-args.test.ts`
- Modify: `src/backend.ts:10` (import path), `src/exec-wrapper.ts:4,6` (import paths), plus any other hit of `rg -l 'exec-spec|wrapper-args' src index.ts src/*.test.ts`

**Interfaces:**
- Consumes: nothing from other tasks.
- Produces: `src/wrapper-protocol.ts` exporting `EXEC_ENV_VAR: "AGENT_SANDBOX_EXEC_ENV"`, `buildWrapperArgv(p): string[]`, `parseWrapperArgs(argv: string[]): WrapperArgs`, `type WrapperArgs` — all signatures identical to today. Task 2 imports `EXEC_ENV_VAR` and `buildWrapperArgv` from this new path.

- [ ] **Step 1: Create `src/wrapper-protocol.ts`**

Full content (bodies copied verbatim from the two old files; only the doc comment on `buildWrapperArgv` is new):

```typescript
export const EXEC_ENV_VAR = "AGENT_SANDBOX_EXEC_ENV" as const;

export type WrapperArgs = {
  ns: string;
  pod: string;
  container: string;
  usePty: boolean;
  workdir?: string;
  inPodCommand: string[];
};

/**
 * Serialize the wrapper's CLI flags. `parseWrapperArgs` below is its inverse;
 * the round-trip test in wrapper-protocol.test.ts pins that invariant.
 */
export function buildWrapperArgv(p: {
  wrapperPath: string;
  namespace: string;
  pod: string;
  container: string;
  usePty: boolean;
  workdir?: string;
  inPodCommand: string[];
}): string[] {
  return [
    process.execPath,
    p.wrapperPath,
    "--ns",
    p.namespace,
    "--pod",
    p.pod,
    "--container",
    p.container,
    p.usePty ? "--tty" : "--no-tty",
    ...(p.workdir ? ["--workdir", p.workdir] : []),
    "--",
    ...p.inPodCommand,
  ];
}

export function parseWrapperArgs(argv: string[]): WrapperArgs {
  const sep = argv.indexOf("--");
  if (sep < 0)
    throw new Error("agent-sandbox wrapper: missing '--' separator before the in-pod command");
  const flags = argv.slice(0, sep);
  const inPodCommand = argv.slice(sep + 1);
  if (inPodCommand.length === 0)
    throw new Error("agent-sandbox wrapper: empty in-pod command after '--'");

  const get = (name: string): string | undefined => {
    const i = flags.indexOf(name);
    return i >= 0 ? flags[i + 1] : undefined;
  };
  const required = (name: string): string => {
    const v = get(name);
    if (!v) throw new Error(`agent-sandbox wrapper: missing required flag ${name}`);
    return v;
  };
  const ns = required("--ns");
  const pod = required("--pod");
  const container = required("--container");
  const workdir = get("--workdir");
  const usePty = flags.includes("--tty");

  return {
    ns,
    pod,
    container,
    usePty,
    ...(workdir ? { workdir } : {}),
    inPodCommand,
  };
}
```

- [ ] **Step 2: Create `src/wrapper-protocol.test.ts`**

Copy every `it(...)` block from `src/exec-spec.test.ts` and `src/wrapper-args.test.ts` unchanged into this file (imports now from `./wrapper-protocol.js`), then append this new round-trip describe block:

```typescript
describe("round-trip", () => {
  it("parseWrapperArgs inverts buildWrapperArgv (tty + workdir)", () => {
    const argv = buildWrapperArgv({
      wrapperPath: "/w.js",
      namespace: "ns1",
      pod: "pod1",
      container: "c1",
      usePty: true,
      workdir: "/work dir",
      inPodCommand: ["/bin/sh", "-c", "echo hi"],
    });
    // argv[0] is process.execPath, argv[1] the wrapper path; the wrapper sees the rest.
    expect(parseWrapperArgs(argv.slice(2))).toEqual({
      ns: "ns1",
      pod: "pod1",
      container: "c1",
      usePty: true,
      workdir: "/work dir",
      inPodCommand: ["/bin/sh", "-c", "echo hi"],
    });
  });

  it("parseWrapperArgs inverts buildWrapperArgv (no-tty, no workdir)", () => {
    const argv = buildWrapperArgv({
      wrapperPath: "/w.js",
      namespace: "ns1",
      pod: "pod1",
      container: "c1",
      usePty: false,
      inPodCommand: ["ls"],
    });
    expect(parseWrapperArgs(argv.slice(2))).toEqual({
      ns: "ns1",
      pod: "pod1",
      container: "c1",
      usePty: false,
      inPodCommand: ["ls"],
    });
  });
});
```

- [ ] **Step 3: Run the new test file — it must pass already**

Run: `npx vitest run src/wrapper-protocol.test.ts`
Expected: PASS (all copied tests + 2 round-trip tests).

- [ ] **Step 4: Repoint all imports and delete the old files**

Find every consumer: `rg -l 'exec-spec|wrapper-args' index.ts src`
Known hits to edit:
- `src/backend.ts`: `import { buildWrapperArgv, EXEC_ENV_VAR } from "./wrapper-protocol.js";` (was `./exec-spec.js`)
- `src/exec-wrapper.ts`: replace the two imports `from "./exec-spec.js"` and `from "./wrapper-args.js"` with one: `import { EXEC_ENV_VAR, parseWrapperArgs } from "./wrapper-protocol.js";`
- Any test file that imports from `./exec-spec.js` / `./wrapper-args.js` (e.g. `src/backend.test.ts`): same repointing.

Then delete: `git rm src/exec-spec.ts src/exec-spec.test.ts src/wrapper-args.ts src/wrapper-args.test.ts`

- [ ] **Step 5: Verify the whole suite**

Run: `npm run typecheck && npm test && npm run check`
Expected: exit 0; vitest reports 12 test files (13 − 2 removed + 1 added), 56 + 2 = 58 tests passed.

- [ ] **Step 6: Commit**

```bash
git add -A
git commit -m "refactor: merge wrapper argv builder+parser into wrapper-protocol module"
```

---

### Task 2: Deduplicate wrapper env construction in `src/backend.ts`

`{...sanitizeEnvVars(process.env).allowed, [EXEC_ENV_VAR]: JSON.stringify(...)}` is built twice (in `buildExecSpec` at src/backend.ts:58-61 and in `runBufferedWrapper` at src/backend.ts:87-90). Extract one helper.

**Files:**
- Modify: `src/backend.ts`

**Interfaces:**
- Consumes: `EXEC_ENV_VAR` from `./wrapper-protocol.js` (Task 1). If Task 1 has not run yet, the import stays `./exec-spec.js` — the helper is identical either way.
- Produces: nothing used by other tasks (module-private helper `buildWrapperEnv`).

- [ ] **Step 1: Add the helper and use it at both sites**

Add below the imports in `src/backend.ts` (no explicit return type — inherit `sanitizeEnvVars` result typing):

```typescript
/** Host-side env for the spawned wrapper: sanitized host env + the in-pod env payload. */
function buildWrapperEnv(execEnv: Record<string, string>) {
  return {
    ...sanitizeEnvVars(process.env).allowed,
    [EXEC_ENV_VAR]: JSON.stringify(execEnv),
  };
}
```

In `buildExecSpec`, replace the inline object:

```typescript
    async buildExecSpec({ command, workdir, env, usePty }): Promise<SandboxBackendExecSpec> {
      const inPodCommand = ["/bin/sh", "-c", command];
      return {
        argv: wrapperArgvFor(inPodCommand, usePty, workdir),
        env: buildWrapperEnv(env ?? {}),
        stdinMode: "pipe-open",
      };
    },
```

In `runBufferedWrapper`, replace the spawn env:

```typescript
    const child = spawn(cmd, rest, {
      stdio: ["pipe", "pipe", "pipe"],
      env: buildWrapperEnv({}),
    });
```

- [ ] **Step 2: Verify**

Run: `npm run typecheck && npx vitest run src/backend.test.ts`
Expected: exit 0, all backend tests pass (they already assert the env contents at both sites).

- [ ] **Step 3: Commit**

```bash
git add src/backend.ts
git commit -m "refactor: extract buildWrapperEnv for the two wrapper env sites"
```

---

### Task 3: Extract `ensureClaim` from the factory

The create/adopt/race block (src/factory.ts:54-91) is the densest part of the factory and its `createdByUs` flag threads through 40 lines. Extract it into a function whose return value states the ownership decision; the factory body becomes name → ensure → wait → handle (+ rollback).

**Files:**
- Modify: `src/factory.ts`
- Test: `src/factory.test.ts` (no edits expected — existing create/adopt/race/quota tests must stay green)

**Interfaces:**
- Consumes: `buildClaimManifest`, `buildShutdownPatch` from `./lifecycle.js`; `AlreadyExistsError`, `QuotaExceededError`, `SandboxK8sApi` from `./k8s-client.js` (all already imported).
- Produces: module-private `ensureClaim(p): Promise<{ createdByUs: boolean }>` — not exported; other tasks do not depend on it.

- [ ] **Step 1: Add `ensureClaim` below `createAgentSandboxBackendFactory`**

Bodies and comments moved verbatim from the current factory:

```typescript
/**
 * Ensure the SandboxClaim exists and its shutdownTime is extended.
 * Returns whether WE created it — the caller only rolls back claims it owns.
 */
async function ensureClaim(p: {
  k8s: SandboxK8sApi;
  ns: string;
  claimName: string;
  scopeKey: string;
  warmPool: string;
  shutdownTime: string;
}): Promise<{ createdByUs: boolean }> {
  const existing = await p.k8s.getClaim(p.ns, p.claimName);
  if (existing != null) {
    // Adopt: extend the idle shutdownTime so the controller does not reap it under us.
    await p.k8s.patchClaim(p.ns, p.claimName, buildShutdownPatch(p.shutdownTime));
    return { createdByUs: false };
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
    return { createdByUs: true };
  } catch (err) {
    if (err instanceof QuotaExceededError) {
      // Quota errors: nothing was created, so no rollback needed.
      throw new Error(`agent-sandbox: cannot create sandbox for ${p.scopeKey}: ${err.message}`);
    }
    if (err instanceof AlreadyExistsError) {
      // Lost a concurrent create race: another caller created the claim first.
      // Adopt the existing claim — createdByUs stays false so we never roll it back.
      const raced = await p.k8s.getClaim(p.ns, p.claimName);
      if (raced == null) {
        // Claim vanished immediately after the race — unusual, surface the error.
        throw err;
      }
      await p.k8s.patchClaim(p.ns, p.claimName, buildShutdownPatch(p.shutdownTime));
      return { createdByUs: false };
    }
    throw err;
  }
}
```

- [ ] **Step 2: Replace the inline block in the returned factory closure**

The factory body becomes:

```typescript
  return async (createParams) => {
    const claimName = buildClaimName(createParams.scopeKey);
    const ns = cfg.namespace;
    const shutdownTime = computeRfc3339(now(), cfg.shutdownAfterSeconds);

    const { createdByUs } = await ensureClaim({
      k8s,
      ns,
      claimName,
      scopeKey: createParams.scopeKey,
      warmPool: cfg.warmPool,
      shutdownTime,
    });

    try {
      // The bound Pod name is resolved from the Sandbox's pod-name annotation
      // (falling back to the Sandbox name): under warm-pool adoption the controller's
      // Pod name can differ from the Sandbox name. See waitForBoundReadyPod /
      // resolvePodName (mirrors the controller's resolvePodName).
      const podName = await waitForBoundReadyPod({ k8s, ns, claimName, cfg, now, sleep });
      return buildHandle({
        pluginConfig: cfg,
        claimName,
        podName,
        createParams,
        k8s,
        wrapperPath: deps.wrapperPath,
      });
    } catch (err) {
      if (createdByUs) {
        // Roll back: delete the claim we created. Best-effort — swallow errors.
        await k8s.deleteClaim(ns, claimName).catch(() => {});
      }
      // For adopted (pre-existing) claims we do NOT delete — we don't own them.
      throw err;
    }
  };
```

- [ ] **Step 3: Verify**

Run: `npm run typecheck && npx vitest run src/factory.test.ts && npm test`
Expected: exit 0, all tests pass with zero test-file edits.

- [ ] **Step 4: Commit**

```bash
git add src/factory.ts
git commit -m "refactor: extract ensureClaim from the sandbox factory"
```

---

### Task 4: Deduplicate error/condition patterns in `src/k8s-client.ts`

Three cleanups in one file: (a) the try/catch "NotFound → null" pattern is written four times (`getClaim`, `deleteClaim`, `getPod`, `getSandbox`); (b) `createClaim` calls `classifyK8sError(err)` twice on the same error; (c) `isPodReady` and `isClaimReady` duplicate the Ready-condition scan.

**Files:**
- Modify: `src/k8s-client.ts`
- Test: `src/k8s-client.test.ts`, `src/k8s-client-lazy.test.ts` (no edits expected)

**Interfaces:**
- Consumes: nothing from other tasks.
- Produces: exported `isPodReady` / `isClaimReady` signatures unchanged; `orNullOnNotFound` and `hasReadyTrue` stay module-private.

- [ ] **Step 1: Add the two helpers near the top of the file (below the error classes)**

```typescript
/** Run a k8s call, mapping a NotFound (404) error to null. */
async function orNullOnNotFound<T>(fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (err) {
    if (classifyK8sError(err) === "notfound") return null;
    throw err;
  }
}

type ConditionLike = { type?: string; status?: string };

function hasReadyTrue(conditions: ConditionLike[] | undefined): boolean {
  return (conditions ?? []).some((c) => c.type === "Ready" && c.status === "True");
}
```

- [ ] **Step 2: Rewrite the two readiness predicates on the shared scan**

```typescript
export function isPodReady(pod: PodLike): boolean {
  if (pod.status?.phase !== "Running") return false;
  return hasReadyTrue(pod.status.conditions);
}

/**
 * A SandboxClaim is "running" only when its forwarded Ready condition is True.
 * The controller does NOT recreate a dead Pod (singleton workload); the claim
 * lingers with Ready=False, so mere existence is not a liveness signal.
 */
export function isClaimReady(claim: {
  status?: { conditions?: ConditionLike[] };
}): boolean {
  return hasReadyTrue(claim.status?.conditions);
}
```

- [ ] **Step 3: Rewrite the four NotFound sites and the double classify**

```typescript
    async getClaim(ns, name) {
      const { custom } = get();
      return orNullOnNotFound(
        async () =>
          (await custom.getNamespacedCustomObject({
            ...g,
            namespace: ns,
            name,
          })) as unknown as SandboxClaimObject,
      );
    },

    async createClaim(ns, manifest) {
      const { custom } = get();
      try {
        const res = await custom.createNamespacedCustomObject({
          ...g,
          namespace: ns,
          body: manifest,
        });
        return res as unknown as SandboxClaimObject;
      } catch (err) {
        const kind = classifyK8sError(err);
        if (kind === "quota") {
          throw new QuotaExceededError(
            `ResourceQuota exceeded creating SandboxClaim ${manifest.metadata.name}`,
            { cause: err },
          );
        }
        if (kind === "alreadyexists") {
          throw new AlreadyExistsError(
            `SandboxClaim ${manifest.metadata.name} already exists (concurrent create race)`,
            { cause: err },
          );
        }
        throw err;
      }
    },

    async patchClaim(ns, name, patch) {
      const { custom } = get();
      await custom.patchNamespacedCustomObject(
        { ...g, namespace: ns, name, body: patch },
        k8s.setHeaderOptions("Content-Type", k8s.PatchStrategy.MergePatch),
      );
    },

    async deleteClaim(ns, name) {
      const { custom } = get();
      // NotFound is fine: delete is idempotent.
      await orNullOnNotFound(() => custom.deleteNamespacedCustomObject({ ...g, namespace: ns, name }));
    },

    async getPod(ns, name) {
      const { core } = get();
      return orNullOnNotFound(
        async () => (await core.readNamespacedPod({ namespace: ns, name })) as unknown as PodLike,
      );
    },

    async getSandbox(ns, name) {
      const { custom } = get();
      return orNullOnNotFound(
        async () =>
          (await custom.getNamespacedCustomObject({
            group: SANDBOX_GROUP,
            version: SANDBOX_VERSION,
            plural: SANDBOX_PLURAL,
            namespace: ns,
            name,
          })) as unknown as SandboxLike,
      );
    },
```

- [ ] **Step 4: Verify**

Run: `npm run typecheck && npx vitest run src/k8s-client.test.ts src/k8s-client-lazy.test.ts && npm test && npm run check`
Expected: exit 0, all tests pass with zero test-file edits.

- [ ] **Step 5: Commit**

```bash
git add src/k8s-client.ts
git commit -m "refactor: dedupe NotFound handling and Ready-condition scan in k8s client"
```

---

## Out of scope (behavioral findings from the review — separate decisions, not refactors)

Recorded here so they are not lost; each changes observable behavior and needs its own spec/approval:

1. **Dead-claim adoption stalls creation.** Adopting an existing claim with `Ready=False` (dead Pod; controller never recreates it) makes `waitForBoundReadyPod` burn the full `readyTimeoutSeconds` and leaves the dead claim in place — every retry stalls again until someone runs `removeRuntime`. Consider fast-failing (or delete-and-recreate) when the adopted claim is not Ready and has no assigned sandbox progressing.
2. **`runExecToExitCode` NaN exit code.** `Number(causeCode)` for a malformed ExitCode cause yields `NaN`; `process.exit(NaN)` exits 0, masking failure. Guard with `Number.isInteger`.
3. **Config typos are silently ignored.** `resolveAgentSandboxPluginConfig` skips unknown keys (`nameSpace` → default silently used). Consider rejecting unknown keys.
4. **Stale pod-name lock-in.** Once `waitForBoundReadyPod` resolves a `podName`, it never re-reads the claim; if that Pod is deleted/replaced during the wait, it polls a ghost until timeout.
5. **Protocol asymmetry.** `buildWrapperArgv` emits `--no-tty` but `parseWrapperArgs` only tests for `--tty`; harmless today, pinned by Task 1's round-trip test.
