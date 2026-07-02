import { expect, it, vi } from "vitest";
import { resolveAgentSandboxPluginConfig } from "./config.js";
import {
  ASSIGNED_SANDBOX_NAME_ANNOTATION,
  MANAGED_BY_LABEL,
  MANAGED_BY_VALUE,
  SANDBOX_POD_NAME_ANNOTATION,
} from "./constants.js";
import { createAgentSandboxBackendFactory } from "./factory.js";
import type { PodLike, SandboxClaimObject, SandboxK8sApi } from "./k8s-client.js";
import { buildShutdownPatch, computeRfc3339 } from "./lifecycle.js";

const cfg = resolveAgentSandboxPluginConfig({ readyTimeoutSeconds: 2 });
const createParams = {
  sessionKey: "agent:coding:main",
  scopeKey: "agent:coding",
  workspaceDir: "/ws",
  agentWorkspaceDir: "/ws/agent",
  cfg: { docker: { env: { FOO: "bar" }, image: "ignored" } } as any,
};

function fakeK8s(over: Partial<SandboxK8sApi>): SandboxK8sApi {
  return {
    getClaim: async () => null,
    createClaim: async (_ns: string, m: any) =>
      ({ metadata: { name: m.metadata.name, annotations: {} } }) as SandboxClaimObject,
    patchClaim: async () => {},
    deleteClaim: async () => {},
    getPod: async () =>
      ({
        status: { phase: "Running", conditions: [{ type: "Ready", status: "True" }] },
      }) as PodLike,
    getSandbox: async (_ns: string, name: string) => ({ metadata: { name } }),
    ...over,
  };
}

const handleStub = (args: any) => ({
  id: "agent-sandbox",
  runtimeId: args.claimName,
  runtimeLabel: args.claimName,
  workdir: "/workspace",
  buildExecSpec: async () => ({ argv: [], env: {}, stdinMode: "pipe-open" as const }),
  runShellCommand: async () => ({ stdout: Buffer.from(""), stderr: Buffer.from(""), code: 0 }),
});

it("creates a claim when none exists, waits for bound ready pod, returns handle with runtimeId=claimName", async () => {
  const createClaim = vi.fn(async (_ns: string, m: any) => ({
    metadata: {
      name: m.metadata.name,
      annotations: { [ASSIGNED_SANDBOX_NAME_ANNOTATION]: "sb-1" },
    },
  }));
  // first getClaim returns null path: emulate not-exists then created with annotation
  const k8s2 = fakeK8s({
    getClaim: vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValue({
        metadata: { name: "x", annotations: { [ASSIGNED_SANDBOX_NAME_ANNOTATION]: "sb-1" } },
      }) as any,
    createClaim,
  });
  const factory = createAgentSandboxBackendFactory({
    pluginConfig: cfg,
    k8s: k8s2,
    wrapperPath: "/p/exec-wrapper.js",
    buildHandle: handleStub,
  } as any);
  const handle = await factory(createParams as any);
  expect(createClaim).toHaveBeenCalledOnce();
  // buildClaimName("agent:coding") → "agent-sandbox-agent-coding-<hash>"
  expect(handle.runtimeId).toMatch(/^agent-sandbox-agent-coding-/);
  expect(handle.id).toBe("agent-sandbox");
});

it("adopts (patches shutdownTime) when the claim already exists, does NOT create", async () => {
  const createClaim = vi.fn();
  const patchClaim = vi.fn(async () => {});
  const k8s = fakeK8s({
    getClaim: async () =>
      ({
        metadata: { name: "x", annotations: { [ASSIGNED_SANDBOX_NAME_ANNOTATION]: "sb-1" } },
      }) as any,
    createClaim: createClaim as any,
    patchClaim,
  });
  const fixedNow = new Date("2026-06-30T00:00:00.000Z");
  const factory = createAgentSandboxBackendFactory({
    pluginConfig: cfg,
    k8s,
    wrapperPath: "/p",
    buildHandle: handleStub,
    now: () => fixedNow,
  } as any);
  await factory(createParams as any);
  expect(createClaim).not.toHaveBeenCalled();
  // adopt = extend shutdownTime to now + shutdownAfterSeconds (value, not just "was called")
  const expectedPatch = buildShutdownPatch(computeRfc3339(fixedNow, cfg.shutdownAfterSeconds));
  expect(patchClaim).toHaveBeenCalledWith(
    cfg.namespace,
    expect.stringMatching(/^agent-sandbox-agent-coding-/),
    expectedPatch,
  );
});

it("rolls back a self-created claim if the pod never becomes ready", async () => {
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
  expect(deleteClaim).toHaveBeenCalledOnce(); // rolled back because WE created it
});

it("adopts when createClaim loses a create race (409)", async () => {
  const { AlreadyExistsError } = await import("./k8s-client.js");
  const deleteClaim = vi.fn(async () => {});
  const patchClaim = vi.fn(async () => {});
  // getClaim: first call null (triggers createClaim), subsequent calls return claim with annotation
  const claimAnnotation = { [ASSIGNED_SANDBOX_NAME_ANNOTATION]: "sb-race" };
  const racedClaim = { metadata: { name: "x", annotations: claimAnnotation } } as any;
  const getClaim = vi.fn().mockResolvedValueOnce(null).mockResolvedValue(racedClaim);
  const k8s = fakeK8s({
    getClaim: getClaim as any,
    createClaim: async () => {
      throw new AlreadyExistsError("409 race");
    },
    patchClaim,
    deleteClaim: deleteClaim as any,
  });
  const fixedNow = new Date("2026-06-30T00:00:00.000Z");
  const factory = createAgentSandboxBackendFactory({
    pluginConfig: cfg,
    k8s,
    wrapperPath: "/p",
    buildHandle: handleStub,
    now: () => fixedNow,
  } as any);
  const handle = await factory(createParams as any);
  // adopted, not rejected
  expect(handle.runtimeId).toMatch(/^agent-sandbox-agent-coding-/);
  // adopt path: patchClaim extends shutdownTime to now + shutdownAfterSeconds (value asserted)
  const expectedPatch = buildShutdownPatch(computeRfc3339(fixedNow, cfg.shutdownAfterSeconds));
  expect(patchClaim).toHaveBeenCalledWith(
    cfg.namespace,
    expect.stringMatching(/^agent-sandbox-agent-coding-/),
    expectedPatch,
  );
  // must NOT delete: we did NOT create this claim
  expect(deleteClaim).not.toHaveBeenCalled();
});

it("resolves the Pod name from the Sandbox pod-name annotation (warm-pool adoption may differ from the Sandbox name)", async () => {
  let capturedPodName: string | undefined;
  const getPod = vi.fn(
    async (_ns: string, name: string) =>
      (name === "warm-pod-xyz"
        ? { status: { phase: "Running", conditions: [{ type: "Ready", status: "True" }] } }
        : null) as PodLike | null,
  );
  const k8s = fakeK8s({
    getClaim: async () =>
      ({
        metadata: { name: "x", annotations: { [ASSIGNED_SANDBOX_NAME_ANNOTATION]: "sb-1" } },
      }) as any,
    // Bound Sandbox "sb-1" whose Pod is actually named "warm-pod-xyz" via annotation.
    getSandbox: async (_ns: string, name: string) =>
      ({
        metadata: { name, annotations: { [SANDBOX_POD_NAME_ANNOTATION]: "warm-pod-xyz" } },
      }) as any,
    getPod,
  });
  let nowMs = 0;
  const factory = createAgentSandboxBackendFactory({
    pluginConfig: cfg,
    k8s,
    wrapperPath: "/p",
    buildHandle: (args: any) => {
      capturedPodName = args.podName;
      return handleStub(args);
    },
    sleep: async (ms: number) => {
      nowMs += ms;
    },
    now: () => new Date(nowMs),
  } as any);
  await factory(createParams as any);
  expect(capturedPodName).toBe("warm-pod-xyz");
  expect(getPod).toHaveBeenCalledWith(cfg.namespace, "warm-pod-xyz");
});

const cfgLong = resolveAgentSandboxPluginConfig({ readyTimeoutSeconds: 30 });
const readyPod = {
  status: { phase: "Running", conditions: [{ type: "Ready", status: "True" }] },
} as PodLike;

function virtualClock() {
  let nowMs = 0;
  return {
    sleep: async (ms: number) => {
      nowMs += ms;
    },
    now: () => new Date(nowMs),
  };
}

it("re-resolves the Pod name when the bound Pod is replaced under a different name (#17)", async () => {
  const getSandbox = vi
    .fn()
    // first resolution: annotation points at the soon-to-be-deleted Pod
    .mockResolvedValueOnce({
      metadata: { name: "sb-1", annotations: { [SANDBOX_POD_NAME_ANNOTATION]: "pod-old" } },
    })
    // any later resolution: controller re-pointed the Sandbox at a new Pod
    .mockResolvedValue({
      metadata: { name: "sb-1", annotations: { [SANDBOX_POD_NAME_ANNOTATION]: "pod-new" } },
    });
  const getPod = vi.fn(async (_ns: string, name: string) => (name === "pod-new" ? readyPod : null));
  let capturedPodName: string | undefined;
  const k8s = fakeK8s({
    getClaim: async () =>
      ({
        metadata: { name: "x", annotations: { [ASSIGNED_SANDBOX_NAME_ANNOTATION]: "sb-1" } },
        status: { conditions: [{ type: "Ready", status: "False" }] },
      }) as any,
    getSandbox: getSandbox as any,
    getPod: getPod as any,
  });
  const factory = createAgentSandboxBackendFactory({
    pluginConfig: cfgLong,
    k8s,
    wrapperPath: "/p",
    buildHandle: (args: any) => {
      capturedPodName = args.podName;
      return handleStub(args);
    },
    ...virtualClock(),
  } as any);
  await factory(createParams as any);
  expect(capturedPodName).toBe("pod-new");
});

it("does not re-resolve on a transient getPod miss below the threshold", async () => {
  const getSandbox = vi.fn(async (_ns: string, name: string) => ({ metadata: { name } }));
  const getPod = vi
    .fn()
    .mockResolvedValueOnce(null) // two transient misses...
    .mockResolvedValueOnce(null)
    .mockResolvedValue(readyPod); // ...then the pod shows up
  const k8s = fakeK8s({
    getClaim: async () =>
      ({
        metadata: { name: "x", annotations: { [ASSIGNED_SANDBOX_NAME_ANNOTATION]: "sb-1" } },
      }) as any,
    getSandbox: getSandbox as any,
    getPod: getPod as any,
  });
  const factory = createAgentSandboxBackendFactory({
    pluginConfig: cfgLong,
    k8s,
    wrapperPath: "/p",
    buildHandle: handleStub,
    ...virtualClock(),
  } as any);
  await factory(createParams as any);
  expect(getSandbox).toHaveBeenCalledTimes(1); // initial resolution only — no re-resolve churn
});

/** Stateful fake for the dead-claim scenarios: an existing dead claim that we may
 *  delete and recreate. `sb-dead`'s Pod never exists; `sb-new`'s Pod is ready.
 *  sandboxGone: the dead claim's assigned Sandbox object itself no longer exists.
 *  deletionTakesPolls: after deleteClaim, getClaim keeps returning the terminating
 *  claim for N calls before it reads as gone (finalizer / grace-period delay). */
function deadClaimK8s(opts: {
  labels: Record<string, string>;
  sandboxGone?: boolean;
  deletionTakesPolls?: number;
  newPodNeverReady?: boolean;
}) {
  let phase: "dead" | "deleted" | "recreated" = "dead";
  let terminatingReads = opts.deletionTakesPolls ?? 0;
  const deadClaim = {
    metadata: {
      name: "x",
      labels: opts.labels,
      annotations: { [ASSIGNED_SANDBOX_NAME_ANNOTATION]: "sb-dead" },
    },
    status: { conditions: [{ type: "Ready", status: "False" }] },
  };
  const newClaim = {
    metadata: {
      name: "x",
      labels: { [MANAGED_BY_LABEL]: MANAGED_BY_VALUE },
      annotations: { [ASSIGNED_SANDBOX_NAME_ANNOTATION]: "sb-new" },
    },
    status: { conditions: [{ type: "Ready", status: "True" }] },
  };
  const deleteClaim = vi.fn(async () => {
    phase = "deleted";
  });
  const createClaim = vi.fn(async () => {
    phase = "recreated";
    return newClaim as any;
  });
  const k8s = fakeK8s({
    getClaim: async () => {
      if (phase === "dead") return deadClaim as any;
      if (phase === "recreated") return newClaim as any;
      // deleted: still visible (terminating) for the first N reads
      if (terminatingReads > 0) {
        terminatingReads -= 1;
        return deadClaim as any;
      }
      return null;
    },
    deleteClaim: deleteClaim as any,
    createClaim: createClaim as any,
    getSandbox: async (_ns: string, name: string) =>
      opts.sandboxGone && name === "sb-dead" ? null : { metadata: { name } },
    getPod: async (_ns: string, name: string) =>
      name === "sb-new"
        ? opts.newPodNeverReady
          ? ({
              status: { phase: "Running", conditions: [{ type: "Ready", status: "False" }] },
            } as PodLike)
          : readyPod
        : null,
  });
  return { k8s, deleteClaim, createClaim };
}

it("deletes and recreates a dead claim carrying our managed-by label (#14)", async () => {
  const { k8s, deleteClaim, createClaim } = deadClaimK8s({
    labels: { [MANAGED_BY_LABEL]: MANAGED_BY_VALUE },
  });
  let capturedPodName: string | undefined;
  const factory = createAgentSandboxBackendFactory({
    pluginConfig: cfgLong,
    k8s,
    wrapperPath: "/p",
    buildHandle: (args: any) => {
      capturedPodName = args.podName;
      return handleStub(args);
    },
    ...virtualClock(),
  } as any);
  await factory(createParams as any);
  expect(deleteClaim).toHaveBeenCalledOnce();
  expect(createClaim).toHaveBeenCalledOnce();
  expect(capturedPodName).toBe("sb-new");
});

it("detects a dead claim whose assigned Sandbox itself is gone, and heals it (#14)", async () => {
  const { k8s, deleteClaim, createClaim } = deadClaimK8s({
    labels: { [MANAGED_BY_LABEL]: MANAGED_BY_VALUE },
    sandboxGone: true, // annotation points at a reaped Sandbox — Pod name never resolves
  });
  let capturedPodName: string | undefined;
  const factory = createAgentSandboxBackendFactory({
    pluginConfig: cfgLong,
    k8s,
    wrapperPath: "/p",
    buildHandle: (args: any) => {
      capturedPodName = args.podName;
      return handleStub(args);
    },
    ...virtualClock(),
  } as any);
  await factory(createParams as any);
  expect(deleteClaim).toHaveBeenCalledOnce();
  expect(createClaim).toHaveBeenCalledOnce();
  expect(capturedPodName).toBe("sb-new");
});

it("waits out a slow (terminating) claim deletion before recreating", async () => {
  const { k8s, deleteClaim, createClaim } = deadClaimK8s({
    labels: { [MANAGED_BY_LABEL]: MANAGED_BY_VALUE },
    deletionTakesPolls: 3, // finalizer keeps the claim visible for a few reads
  });
  let capturedPodName: string | undefined;
  const factory = createAgentSandboxBackendFactory({
    pluginConfig: cfgLong,
    k8s,
    wrapperPath: "/p",
    buildHandle: (args: any) => {
      capturedPodName = args.podName;
      return handleStub(args);
    },
    ...virtualClock(),
  } as any);
  await factory(createParams as any);
  expect(deleteClaim).toHaveBeenCalledOnce();
  expect(createClaim).toHaveBeenCalledOnce(); // created FRESH, not adopted while terminating
  expect(capturedPodName).toBe("sb-new");
});

it("fails fast on a dead claim WITHOUT our label, and does not delete it", async () => {
  const { k8s, deleteClaim, createClaim } = deadClaimK8s({
    labels: { "app.kubernetes.io/managed-by": "someone-else" },
  });
  const factory = createAgentSandboxBackendFactory({
    pluginConfig: cfgLong,
    k8s,
    wrapperPath: "/p",
    buildHandle: handleStub,
    ...virtualClock(),
  } as any);
  await expect(factory(createParams as any)).rejects.toThrow(
    /dead.*not deleted|not deleted.*dead/s,
  );
  expect(deleteClaim).not.toHaveBeenCalled();
  expect(createClaim).not.toHaveBeenCalled();
});

it("gives up after one recreate: a recreated claim that dies again is rolled back", async () => {
  // Like deadClaimK8s, but the recreated claim is dead too (sb-dead2, Pod never exists).
  let phase: "dead" | "deleted" | "recreated" = "dead";
  const mkDead = (sb: string) => ({
    metadata: {
      name: "x",
      labels: { [MANAGED_BY_LABEL]: MANAGED_BY_VALUE },
      annotations: { [ASSIGNED_SANDBOX_NAME_ANNOTATION]: sb },
    },
    status: { conditions: [{ type: "Ready", status: "False" }] },
  });
  const deleteClaim = vi.fn(async () => {
    phase = "deleted";
  });
  const createClaim = vi.fn(async () => {
    phase = "recreated";
    return mkDead("sb-dead2") as any;
  });
  const k8s = fakeK8s({
    getClaim: async () =>
      (phase === "dead"
        ? mkDead("sb-dead")
        : phase === "recreated"
          ? mkDead("sb-dead2")
          : null) as any,
    deleteClaim: deleteClaim as any,
    createClaim: createClaim as any,
    getSandbox: async (_ns: string, name: string) => ({ metadata: { name } }),
    getPod: async () => null,
  });
  const factory = createAgentSandboxBackendFactory({
    pluginConfig: cfgLong,
    k8s,
    wrapperPath: "/p",
    buildHandle: handleStub,
    ...virtualClock(),
  } as any);
  await expect(factory(createParams as any)).rejects.toThrow(/dead/);
  expect(createClaim).toHaveBeenCalledOnce(); // exactly one recreate attempt
  expect(deleteClaim).toHaveBeenCalledTimes(2); // recovery delete + rollback of the recreated claim
});

it("readyTimeoutSeconds bounds the TOTAL wait, including dead-claim recovery", async () => {
  const cfgShort = resolveAgentSandboxPluginConfig({ readyTimeoutSeconds: 5 });
  // Dead claim → heal succeeds, but the recreated claim's Pod never becomes Ready.
  const { k8s } = deadClaimK8s({
    labels: { [MANAGED_BY_LABEL]: MANAGED_BY_VALUE },
    newPodNeverReady: true,
  });
  const clock = virtualClock();
  const factory = createAgentSandboxBackendFactory({
    pluginConfig: cfgShort,
    k8s,
    wrapperPath: "/p",
    buildHandle: handleStub,
    ...clock,
  } as any);
  await expect(factory(createParams as any)).rejects.toThrow(/timeout \(5s\)/);
  // One shared budget across first wait + deletion wait + post-recreate wait —
  // NOT readyTimeoutSeconds per phase.
  expect(clock.now().getTime()).toBeLessThanOrEqual(5500);
});

it("surfaces quota errors without rollback (nothing was created)", async () => {
  const { QuotaExceededError } = await import("./k8s-client.js");
  const deleteClaim = vi.fn();
  const k8s = fakeK8s({
    getClaim: async () => null,
    createClaim: async () => {
      throw new QuotaExceededError("quota");
    },
    deleteClaim: deleteClaim as any,
  });
  const factory = createAgentSandboxBackendFactory({
    pluginConfig: cfg,
    k8s,
    wrapperPath: "/p",
    buildHandle: handleStub,
  } as any);
  await expect(factory(createParams as any)).rejects.toThrow(/quota/i);
  expect(deleteClaim).not.toHaveBeenCalled();
});
