import type {
  CreateSandboxBackendParams,
  SandboxBackendFactory,
  SandboxBackendHandle,
} from "openclaw/plugin-sdk/sandbox";
import { createAgentSandboxBackend } from "./backend.js";
import type { AgentSandboxPluginConfig } from "./config.js";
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
  constructor(claimName: string) {
    super(
      `agent-sandbox: claim ${claimName} is dead (not Ready and its Pod is gone; ` +
        `the controller does not recreate sandbox Pods)`,
    );
  }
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
}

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

async function waitForBoundReadyPod(p: {
  k8s: SandboxK8sApi;
  ns: string;
  claimName: string;
  cfg: AgentSandboxPluginConfig;
  /** Absolute epoch-ms deadline (the readyTimeoutSeconds budget), see readyDeadline. */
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
          throw new DeadClaimError(p.claimName);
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
            throw new DeadClaimError(p.claimName);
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
