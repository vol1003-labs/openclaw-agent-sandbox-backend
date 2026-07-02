import type {
  CreateSandboxBackendParams,
  SandboxBackendFactory,
  SandboxBackendHandle,
} from "openclaw/plugin-sdk/sandbox";
import { createAgentSandboxBackend } from "./backend.js";
import type { AgentSandboxPluginConfig } from "./config.js";
import { MANAGED_BY_LABEL, MANAGED_BY_VALUE } from "./constants.js";
import {
  AlreadyExistsError,
  isClaimReady,
  isPodReady,
  QuotaExceededError,
  type SandboxClaimObject,
  type SandboxK8sApi,
} from "./k8s-client.js";
import {
  buildClaimManifest,
  buildShutdownPatch,
  computeRfc3339,
  readAssignedSandboxName,
  resolvePodName,
} from "./lifecycle.js";
import { buildClaimName } from "./names.js";

export type BuildHandleArgs = {
  pluginConfig: AgentSandboxPluginConfig;
  claimName: string;
  podName: string;
  createParams: CreateSandboxBackendParams;
  k8s: SandboxK8sApi;
  wrapperPath: string;
};

export type FactoryDeps = {
  pluginConfig: AgentSandboxPluginConfig;
  k8s: SandboxK8sApi;
  wrapperPath: string;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  buildHandle?: (args: BuildHandleArgs) => SandboxBackendHandle;
};

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Consecutive getPod misses (~2s at the 500ms poll) before re-resolving the Pod name.
 * Note: with readyTimeoutSeconds below ~3s the deadline allows fewer polls than this
 * threshold, so re-resolution/dead-claim detection never fires and the wait degrades
 * to the plain timeout backstop.
 */
const MISSING_POD_RERESOLVE_THRESHOLD = 4;

/**
 * The adopted/created claim is not Ready and its resolved Pod is gone.
 * The agent-sandbox controller never recreates a dead Pod (singleton workload),
 * so this claim will not recover on its own — see isClaimReady.
 */
export class DeadClaimError extends Error {
  readonly claim: SandboxClaimObject;
  constructor(claim: SandboxClaimObject, claimName: string) {
    super(
      `agent-sandbox: claim ${claimName} is dead (not Ready and its Pod is gone; ` +
        `the controller does not recreate sandbox Pods)`,
    );
    this.claim = claim;
  }
}

function isManagedByUs(claim: SandboxClaimObject): boolean {
  return claim.metadata.labels?.[MANAGED_BY_LABEL] === MANAGED_BY_VALUE;
}

export function createAgentSandboxBackendFactory(deps: FactoryDeps): SandboxBackendFactory {
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? defaultSleep;
  const buildHandle = deps.buildHandle ?? createAgentSandboxBackend;
  const { pluginConfig: cfg, k8s } = deps;

  return async (createParams) => {
    const claimName = buildClaimName(createParams.scopeKey);
    const ns = cfg.namespace;
    const shutdownTime = computeRfc3339(now(), cfg.shutdownAfterSeconds);

    let { createdByUs } = await ensureClaim({
      k8s,
      ns,
      claimName,
      scopeKey: createParams.scopeKey,
      warmPool: cfg.warmPool,
      shutdownTime,
    });

    // readyTimeoutSeconds bounds the TOTAL wait for a ready Pod: one deadline is
    // shared by the initial wait, the dead-claim deletion wait, and the
    // post-recreate wait — recovery does not extend the user's budget.
    const readyDeadline = now().getTime() + cfg.readyTimeoutSeconds * 1000;
    let recreated = false;
    for (;;) {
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
        if (err instanceof DeadClaimError && !recreated) {
          if (!isManagedByUs(err.claim)) {
            // Not ours to reap: fail fast and tell the operator what to do.
            throw new Error(
              `${err.message}. The claim is not labeled ` +
                `${MANAGED_BY_LABEL}=${MANAGED_BY_VALUE}, so it was not deleted — ` +
                `remove it manually (e.g. removeRuntime) to recover.`,
              { cause: err },
            );
          }
          // Self-heal (once): replace the dead claim we manage and wait again.
          recreated = true;
          await k8s.deleteClaim(ns, claimName);
          await waitForClaimDeletion({ k8s, ns, claimName, deadline: readyDeadline, now, sleep });
          ({ createdByUs } = await ensureClaim({
            k8s,
            ns,
            claimName,
            scopeKey: createParams.scopeKey,
            warmPool: cfg.warmPool,
            // Recompute: up to readyTimeoutSeconds may have passed since entry.
            shutdownTime: computeRfc3339(now(), cfg.shutdownAfterSeconds),
          }));
          continue;
        }
        if (createdByUs) {
          // Roll back: delete the claim we created. Best-effort — swallow errors.
          await k8s.deleteClaim(ns, claimName).catch(() => {});
        }
        // For adopted (pre-existing) claims we do NOT delete — we don't own them.
        throw err;
      }
    }
  };
}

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

/**
 * deleteClaim resolves when the API server ACCEPTS the delete, not when the object
 * is gone (finalizers / deletion grace period). Wait until it actually disappears,
 * so the follow-up ensureClaim creates a fresh claim instead of adopting the
 * terminating one.
 */
async function waitForClaimDeletion(p: {
  k8s: SandboxK8sApi;
  ns: string;
  claimName: string;
  deadline: number;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
}): Promise<void> {
  while (p.now().getTime() < p.deadline) {
    if ((await p.k8s.getClaim(p.ns, p.claimName)) == null) return;
    await p.sleep(500);
  }
  throw new Error(
    `agent-sandbox: dead claim ${p.claimName} was deleted but was still terminating when the ready timeout expired`,
  );
}

async function waitForBoundReadyPod(p: {
  k8s: SandboxK8sApi;
  ns: string;
  claimName: string;
  cfg: AgentSandboxPluginConfig;
  /** Absolute epoch-ms deadline — shared across recovery, see readyDeadline. */
  deadline: number;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
}): Promise<string> {
  let podName: string | undefined;
  let consecutiveMisses = 0;

  // Read the claim and re-derive the Pod name from its assigned Sandbox.
  // brokenBinding: the claim's annotation names a Sandbox that no longer exists.
  const resolveFromClaim = async (): Promise<{
    claim: SandboxClaimObject;
    podName: string | undefined;
    brokenBinding: boolean;
  }> => {
    const claim = await p.k8s.getClaim(p.ns, p.claimName);
    if (claim == null) {
      throw new Error(`agent-sandbox: claim ${p.claimName} disappeared while waiting for bind`);
    }
    const sandboxName = readAssignedSandboxName(claim);
    let name: string | undefined;
    let brokenBinding = false;
    if (sandboxName !== undefined) {
      const sandbox = await p.k8s.getSandbox(p.ns, sandboxName);
      if (sandbox !== null) name = resolvePodName(sandbox);
      else brokenBinding = true;
    }
    return { claim, podName: name, brokenBinding };
  };

  while (p.now().getTime() < p.deadline) {
    if (podName === undefined) {
      const re = await resolveFromClaim();
      podName = re.podName;
      if (podName === undefined) {
        // Unbound. An unassigned claim is normal startup, but a binding that keeps
        // pointing at a gone Sandbox on a not-Ready claim is dead — the controller
        // will not rebind it.
        consecutiveMisses = re.brokenBinding ? consecutiveMisses + 1 : 0;
        if (consecutiveMisses >= MISSING_POD_RERESOLVE_THRESHOLD && !isClaimReady(re.claim)) {
          throw new DeadClaimError(re.claim, p.claimName);
        }
      } else {
        consecutiveMisses = 0;
      }
    }

    if (podName !== undefined) {
      const pod = await p.k8s.getPod(p.ns, podName);
      if (pod !== null && isPodReady(pod)) return podName;
      if (pod === null) {
        consecutiveMisses += 1;
        // The annotation-named Pod may be stale: after enough consecutive misses,
        // re-derive the name instead of polling a ghost until the deadline.
        if (consecutiveMisses >= MISSING_POD_RERESOLVE_THRESHOLD) {
          const re = await resolveFromClaim();
          if (re.podName !== undefined && re.podName !== podName) {
            podName = re.podName; // replaced under a new name
          } else if (!isClaimReady(re.claim)) {
            // Same gone Pod — or the Sandbox binding vanished — on a not-Ready
            // claim: the controller will not bring this back (it never recreates
            // sandbox Pods) — surface it to the factory.
            throw new DeadClaimError(re.claim, p.claimName);
          } else {
            podName = re.podName; // claim reports Ready; trust the fresh resolution
          }
          consecutiveMisses = 0;
        }
      } else {
        consecutiveMisses = 0; // pod exists, just not Ready yet
      }
    }

    await p.sleep(500);
  }

  throw new Error(
    `agent-sandbox: timeout (${p.cfg.readyTimeoutSeconds}s) waiting for sandbox Pod to become ready for claim ${p.claimName}`,
  );
}
