import { describe, expect, it, vi } from "vitest";
import { buildRunShellInPodCommand, createAgentSandboxBackend } from "./backend.js";
import { resolveAgentSandboxPluginConfig } from "./config.js";
import { EXEC_ENV_VAR } from "./wrapper-protocol.js";

const cfg = resolveAgentSandboxPluginConfig(undefined);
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
