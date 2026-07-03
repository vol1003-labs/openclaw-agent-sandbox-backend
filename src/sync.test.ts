import { describe, expect, it, vi } from "vitest";
import type { AgentSandboxPluginConfig } from "./config.js";
import { createWorkspaceSync, WRITEBACK_PROTECTED_DIRS } from "./sync.js";

const CFG: AgentSandboxPluginConfig = {
  namespace: "openclaw",
  warmPool: "openclaw-runner",
  container: "runner",
  workdir: "/workspace",
  agentWorkdir: "/agent-workspace",
  shutdownAfterSeconds: 86400,
  readyTimeoutSeconds: 120,
  syncExcludeDirs: ["node_modules"],
  maxSyncBytes: 1000,
  execLockStealSeconds: 900,
};

function makeDeps(over: {
  workspaceAccess?: "none" | "ro" | "rw";
  skillsWorkspaceDir?: string;
  agentWorkspaceDir?: string;
  cfg?: Partial<AgentSandboxPluginConfig>;
  sizes?: Record<string, number>;
  duBytes?: number;
}) {
  const calls: string[] = [];
  const run = vi.fn(async (p: { script: string; args?: string[] }) => {
    calls.push(`run:${p.args?.join(",") ?? ""}`);
    return { stdout: Buffer.from(`${over.duBytes ?? 10}\n`), stderr: Buffer.alloc(0), code: 0 };
  });
  const io = {
    uploadTree: vi.fn(async (p: { localDir: string }) => {
      calls.push(`upload:${p.localDir}`);
    }),
    downloadTree: vi.fn(async (p: { localDir: string }) => {
      calls.push(`download:${p.localDir}`);
    }),
    estimateDirSizeBytes: vi.fn(async (p: { dir: string }) => over.sizes?.[p.dir] ?? 10),
    replaceDirectoryContents: vi.fn(async (p: { targetDir: string; excludeTopLevel: string[] }) => {
      calls.push(`replace:${p.targetDir}`);
    }),
    mkdtemp: vi.fn(async () => "/tmp/sync-x"),
    rm: vi.fn(async () => {}),
  };
  const deps = {
    cfg: { ...CFG, ...over.cfg },
    createParams: {
      sessionKey: "s",
      scopeKey: "scope",
      workspaceDir: "/host/ws",
      agentWorkspaceDir: over.agentWorkspaceDir ?? "/host/agent",
      ...(over.skillsWorkspaceDir ? { skillsWorkspaceDir: over.skillsWorkspaceDir } : {}),
      cfg: { workspaceAccess: over.workspaceAccess ?? "rw", docker: { env: {} } },
    } as never,
    run,
    wrapperArgvFor: (cmd: string[]) => ["wrapper", ...cmd],
    wrapperEnv: {} as NodeJS.ProcessEnv,
    io,
  };
  return { deps, calls, run, io };
}

describe("syncToRemote", () => {
  it("clears then uploads workspace, agent workspace, in order", async () => {
    const { deps, calls } = makeDeps({ workspaceAccess: "ro" });
    await createWorkspaceSync(deps).syncToRemote();
    expect(calls).toEqual([
      "run:/workspace",
      "upload:/host/ws",
      "run:/agent-workspace",
      "upload:/host/agent",
    ]);
  });

  it("access none uploads only the workspace", async () => {
    const { deps, io } = makeDeps({ workspaceAccess: "none" });
    await createWorkspaceSync(deps).syncToRemote();
    expect(io.uploadTree).toHaveBeenCalledTimes(1);
  });

  it("skips the agent workspace when it equals the workspace", async () => {
    const { deps, io } = makeDeps({ workspaceAccess: "rw", agentWorkspaceDir: "/host/ws" });
    await createWorkspaceSync(deps).syncToRemote();
    expect(io.uploadTree).toHaveBeenCalledTimes(1);
  });

  it("uploads skills only in rw with a skillsWorkspaceDir", async () => {
    const { deps, calls } = makeDeps({ workspaceAccess: "rw", skillsWorkspaceDir: "/host/skills" });
    await createWorkspaceSync(deps).syncToRemote();
    expect(calls).toContain("upload:/host/skills");
    expect(calls).toContain("run:/workspace/.openclaw/sandbox-skills");
  });

  it("extracts with --no-overwrite-dir so pre-existing workdirs owned by another uid survive", async () => {
    // /workspace is an emptyDir the runner user does not own; without the flag
    // GNU tar tries to chmod/utime "." from the archive and exits 2.
    const { deps, io } = makeDeps({ workspaceAccess: "rw" });
    await createWorkspaceSync(deps).syncToRemote();
    for (const call of io.uploadTree.mock.calls) {
      expect((call[0] as unknown as { wrapperArgv: string[] }).wrapperArgv).toEqual([
        "wrapper",
        "tar",
        "-C",
        expect.any(String),
        "--no-overwrite-dir",
        "-xf",
        "-",
      ]);
    }
    expect(io.uploadTree.mock.calls.length).toBeGreaterThan(0);
  });

  it("fails fast with an actionable error when a dir exceeds maxSyncBytes", async () => {
    const { deps, io } = makeDeps({ sizes: { "/host/ws": 5000 } });
    await expect(createWorkspaceSync(deps).syncToRemote()).rejects.toThrow(
      /maxSyncBytes.*syncExcludeDirs/s,
    );
    expect(io.uploadTree).not.toHaveBeenCalled();
  });
});

describe("syncFromRemote", () => {
  it("is a no-op unless workspaceAccess is rw", async () => {
    const { deps, io } = makeDeps({ workspaceAccess: "ro" });
    await createWorkspaceSync(deps).syncFromRemote();
    expect(io.downloadTree).not.toHaveBeenCalled();
  });

  it("downloads to a temp dir, replaces with protections, cleans up", async () => {
    const { deps, io } = makeDeps({ workspaceAccess: "rw" });
    await createWorkspaceSync(deps).syncFromRemote();
    expect(io.downloadTree).toHaveBeenCalledWith(
      expect.objectContaining({ localDir: "/tmp/sync-x" }),
    );
    expect(io.replaceDirectoryContents).toHaveBeenCalledWith({
      sourceDir: "/tmp/sync-x",
      targetDir: "/host/ws",
      excludeTopLevel: [...WRITEBACK_PROTECTED_DIRS, "node_modules"],
    });
    expect(io.rm).toHaveBeenCalled();
  });

  it("checks the pod-side size before downloading", async () => {
    const { deps, io } = makeDeps({ workspaceAccess: "rw", duBytes: 99999 });
    await expect(createWorkspaceSync(deps).syncFromRemote()).rejects.toThrow(/maxSyncBytes/);
    expect(io.downloadTree).not.toHaveBeenCalled();
  });

  it("fails loudly when the pod-side du output is unparseable", async () => {
    const { deps, io, run } = makeDeps({ workspaceAccess: "rw" });
    run.mockResolvedValueOnce({
      stdout: Buffer.from("du: cannot access '/workspace'\n"),
      stderr: Buffer.alloc(0),
      code: 0,
    });
    await expect(createWorkspaceSync(deps).syncFromRemote()).rejects.toThrow(/pod workspace size/);
    expect(io.downloadTree).not.toHaveBeenCalled();
  });

  it("cleans the temp dir even when replace fails", async () => {
    const { deps, io } = makeDeps({ workspaceAccess: "rw" });
    io.replaceDirectoryContents.mockRejectedValueOnce(new Error("disk full"));
    await expect(createWorkspaceSync(deps).syncFromRemote()).rejects.toThrow(/disk full/);
    expect(io.rm).toHaveBeenCalledWith("/tmp/sync-x", { recursive: true, force: true });
  });
});
