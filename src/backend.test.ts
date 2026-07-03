import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildRunShellInPodCommand, createAgentSandboxBackend } from "./backend.js";
import { resolveAgentSandboxPluginConfig } from "./config.js";
import { resetSandboxLocksForTests, syncLock } from "./sandbox-locks.js";
import { EXEC_ENV_VAR } from "./wrapper-protocol.js";

const cfg = resolveAgentSandboxPluginConfig(undefined);

beforeEach(() => {
  resetSandboxLocksForTests();
});

const args = {
  pluginConfig: cfg,
  claimName: "agent-sandbox-coding-deadbeef",
  podName: "sb-1",
  createParams: {
    scopeKey: "agent:coding",
    cfg: { docker: { env: { FOO: "bar" }, image: "img" } },
  } as any,
  k8s: {} as any,
  wrapperPath: "/p/dist/exec-wrapper.js",
};

const noopSync = {
  syncToRemote: async () => {},
  syncFromRemote: async () => {},
};

const baseArgs = () =>
  ({
    pluginConfig: cfg,
    claimName: "agent-sandbox-coding-deadbeef",
    podName: "sb-1",
    createParams: {
      scopeKey: "agent:coding",
      workspaceDir: "/host/ws",
      agentWorkspaceDir: "/host/agent",
      cfg: { workspaceAccess: "rw", docker: { env: { FOO: "bar" } } },
    },
    k8s: {},
    wrapperPath: "/p/dist/exec-wrapper.js",
  }) as any;

describe("createAgentSandboxBackend handle", () => {
  it("has the strict id, runtimeId=claimName, workdir from config", () => {
    const h = createAgentSandboxBackend(args as any);
    expect(h.id).toBe("agent-sandbox");
    expect(h.runtimeId).toBe("agent-sandbox-coding-deadbeef");
    expect(h.workdir).toBe("/workspace");
    expect(h.configLabel).toBe("openclaw-runner");
  });

  it("buildExecSpec emits wrapper argv targeting the pod and passes exec env as JSON (not argv)", async () => {
    const h = createAgentSandboxBackend(args as any, noopSync);
    const spec = await h.buildExecSpec({
      command: "echo hi",
      workdir: "/workspace",
      env: { SECRETLESS: "1" },
      usePty: false,
    });
    expect(spec.argv[0]).toBe(process.execPath);
    expect(spec.argv).toContain("--pod");
    expect(spec.argv[spec.argv.indexOf("--pod") + 1]).toBe("sb-1");
    expect(spec.argv).toContain("--no-tty");
    expect(spec.argv.slice(spec.argv.indexOf("--") + 1)).toEqual(["/bin/sh", "-c", "echo hi"]);
    expect(spec.stdinMode).toBe("pipe-open");
    expect(JSON.parse(String(spec.env[EXEC_ENV_VAR]))).toEqual({ SECRETLESS: "1" });
    // the exec env must NOT leak into argv:
    expect(spec.argv.join(" ")).not.toContain("SECRETLESS");
  });

  it("buildExecSpec uses --tty when usePty", async () => {
    const h = createAgentSandboxBackend(args as any, noopSync);
    const spec = await h.buildExecSpec({ command: "bash", env: {}, usePty: true });
    expect(spec.argv).toContain("--tty");
  });

  it("buildExecSpec env does NOT carry removed TTL vars", async () => {
    const h = createAgentSandboxBackend(args as any, noopSync);
    const spec = await h.buildExecSpec({ command: "x", env: {}, usePty: false });
    expect(spec.env).not.toHaveProperty("AGENT_SANDBOX_TTL_ACTIVE_SECONDS");
    expect(spec.env).not.toHaveProperty("AGENT_SANDBOX_TTL_IDLE_SECONDS");
    expect(spec.env).not.toHaveProperty("AGENT_SANDBOX_RENEW_INTERVAL_SECONDS");
  });
});

describe("createAgentSandboxBackend fs bridge", () => {
  it("exposes createFsBridge returning a 7-method bridge under the config workdir", () => {
    const h = createAgentSandboxBackend(args as any);
    expect(typeof h.createFsBridge).toBe("function");
    const bridge = h.createFsBridge?.({
      sandbox: {
        workspaceDir: "/workspace",
        agentWorkspaceDir: "/workspace",
        workspaceAccess: "ro",
        containerName: "runner",
        containerWorkdir: "/workspace",
        docker: {},
      },
    });
    for (const m of [
      "resolvePath",
      "readFile",
      "writeFile",
      "mkdirp",
      "remove",
      "rename",
      "stat",
    ]) {
      expect(typeof (bridge as unknown as Record<string, unknown>)[m]).toBe("function");
    }
    expect(bridge?.resolvePath({ filePath: "a/b.txt" })).toMatchObject({
      containerPath: "/workspace/a/b.txt",
    });
  });
});

describe("buildRunShellInPodCommand", () => {
  it("runs the script via /bin/sh -c with positional args after $0", () => {
    expect(buildRunShellInPodCommand({ script: "echo $1", args: ["a", "b"] })).toEqual([
      "/bin/sh",
      "-c",
      "echo $1",
      "agent-sandbox",
      "a",
      "b",
    ]);
  });
  it("handles no args", () => {
    expect(buildRunShellInPodCommand({ script: "id" })).toEqual([
      "/bin/sh",
      "-c",
      "id",
      "agent-sandbox",
    ]);
  });
});

describe("mirror sync wiring", () => {
  const makeSync = () => {
    const calls: string[] = [];
    return {
      calls,
      sync: {
        syncToRemote: vi.fn(async () => {
          calls.push("to");
        }),
        syncFromRemote: vi.fn(async () => {
          calls.push("from");
        }),
      },
    };
  };

  it("buildExecSpec syncs to remote before returning and sets a finalize token", async () => {
    const { sync, calls } = makeSync();
    const handle = createAgentSandboxBackend(baseArgs(), sync);
    const spec = await handle.buildExecSpec({ command: "ls", env: {}, usePty: false });
    expect(calls).toEqual(["to"]);
    expect(spec.finalizeToken).toBeDefined();
    expect(spec.argv.length).toBeGreaterThan(0);
  });

  it("buildExecSpec propagates sync failures (exec must not run stale)", async () => {
    const { sync } = makeSync();
    sync.syncToRemote.mockRejectedValueOnce(new Error("upload broke"));
    const handle = createAgentSandboxBackend(baseArgs(), sync);
    await expect(handle.buildExecSpec({ command: "ls", env: {}, usePty: false })).rejects.toThrow(
      /upload broke/,
    );
  });

  it("finalizeExec syncs from remote", async () => {
    const { sync, calls } = makeSync();
    const handle = createAgentSandboxBackend(baseArgs(), sync);
    await handle.finalizeExec?.({ status: "completed", exitCode: 0, timedOut: false, token: {} });
    expect(calls).toEqual(["from"]);
  });

  it("finalizeExec surfaces writeback failure without failing the exec", async () => {
    const { sync } = makeSync();
    sync.syncFromRemote.mockRejectedValueOnce(new Error("writeback broke"));
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const handle = createAgentSandboxBackend(baseArgs(), sync);
      await expect(
        handle.finalizeExec?.({ status: "completed", exitCode: 0, timedOut: false, token: {} }),
      ).resolves.toBeUndefined();
      expect(stderrSpy).toHaveBeenCalledWith(
        expect.stringContaining("writeback failed: writeback broke"),
      );
    } finally {
      stderrSpy.mockRestore();
    }
  });
});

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
