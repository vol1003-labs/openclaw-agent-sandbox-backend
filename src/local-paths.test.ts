import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assertHostPathSafety, buildMirrorMounts, resolveMirrorTarget } from "./local-paths.js";

const WORK = { workdir: "/workspace", agentWorkdir: "/agent-workspace" };

describe("buildMirrorMounts", () => {
  it("always mounts the workspace; agent workspace only when access !== none and distinct", () => {
    const base = { ...WORK, workspaceDir: "/host/ws", agentWorkspaceDir: "/host/agent" };
    expect(buildMirrorMounts({ ...base, workspaceAccess: "none" })).toEqual([
      { hostRoot: path.resolve("/host/ws"), containerRoot: "/workspace" },
    ]);
    expect(buildMirrorMounts({ ...base, workspaceAccess: "ro" })).toEqual([
      { hostRoot: path.resolve("/host/ws"), containerRoot: "/workspace" },
      { hostRoot: path.resolve("/host/agent"), containerRoot: "/agent-workspace" },
    ]);
    expect(
      buildMirrorMounts({ ...base, agentWorkspaceDir: "/host/ws", workspaceAccess: "rw" }),
    ).toHaveLength(1);
  });
});

describe("resolveMirrorTarget", () => {
  const mounts = [
    { hostRoot: "/host/ws", containerRoot: "/workspace" },
    { hostRoot: "/host/agent", containerRoot: "/agent-workspace" },
  ];
  it("maps container-absolute paths to the longest matching mount", () => {
    const t = resolveMirrorTarget({
      mounts,
      filePath: "/agent-workspace/MEMORY.md",
      containerWorkdir: "/workspace",
    });
    expect(t.hostPath).toBe(path.join("/host/agent", "MEMORY.md"));
    expect(t.containerPath).toBe("/agent-workspace/MEMORY.md");
    expect(t.relativePath).toBe("MEMORY.md");
  });
  it("resolves relative paths against cwd, defaulting to containerWorkdir", () => {
    expect(
      resolveMirrorTarget({ mounts, filePath: "a/b.txt", containerWorkdir: "/workspace" }).hostPath,
    ).toBe(path.join("/host/ws", "a/b.txt"));
    expect(
      resolveMirrorTarget({
        mounts,
        filePath: "b.txt",
        cwd: "/workspace/sub",
        containerWorkdir: "/workspace",
      }).hostPath,
    ).toBe(path.join("/host/ws", "sub/b.txt"));
  });
  it("accepts host-view absolute paths within a mount (the gateway resolves fs tool paths against the host workspace)", () => {
    const t = resolveMirrorTarget({
      mounts,
      filePath: "/host/ws/dod3-probe.txt",
      containerWorkdir: "/workspace",
    });
    expect(t.hostPath).toBe(path.join("/host/ws", "dod3-probe.txt"));
    expect(t.containerPath).toBe("/workspace/dod3-probe.txt");
    expect(t.relativePath).toBe("dod3-probe.txt");
    const agent = resolveMirrorTarget({
      mounts,
      filePath: "/host/agent/MEMORY.md",
      containerWorkdir: "/workspace",
    });
    expect(agent.containerPath).toBe("/agent-workspace/MEMORY.md");
  });
  it("maps a host-view mount root itself", () => {
    const t = resolveMirrorTarget({ mounts, filePath: "/host/ws", containerWorkdir: "/workspace" });
    expect(t.containerPath).toBe("/workspace");
    expect(t.relativePath).toBe("");
  });
  it("throws on escapes", () => {
    for (const filePath of [
      "/etc/passwd",
      "../../x",
      "/workspace/../etc",
      "/host/ws/../secrets",
      "/host/other",
    ]) {
      expect(() =>
        resolveMirrorTarget({ mounts, filePath, containerWorkdir: "/workspace" }),
      ).toThrow(/escapes/);
    }
  });
});

describe("assertHostPathSafety", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "local-paths-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("accepts a real nested file", async () => {
    await mkdir(path.join(root, "a"), { recursive: true });
    await writeFile(path.join(root, "a", "f.txt"), "x");
    await expect(
      assertHostPathSafety({
        hostRoot: root,
        hostPath: path.join(root, "a", "f.txt"),
        allowMissingLeaf: false,
        allowFinalSymlink: false,
      }),
    ).resolves.toBeUndefined();
  });

  it("rejects a symlinked intermediate directory", async () => {
    await mkdir(path.join(root, "real"));
    await symlink(path.join(root, "real"), path.join(root, "link"));
    await expect(
      assertHostPathSafety({
        hostRoot: root,
        hostPath: path.join(root, "link", "f.txt"),
        allowMissingLeaf: true,
        allowFinalSymlink: false,
      }),
    ).rejects.toThrow(/symlink/);
  });

  it("rejects a symlink leaf unless allowed", async () => {
    await writeFile(path.join(root, "real.txt"), "x");
    await symlink(path.join(root, "real.txt"), path.join(root, "leaf"));
    const p = { hostRoot: root, hostPath: path.join(root, "leaf"), allowMissingLeaf: false };
    await expect(assertHostPathSafety({ ...p, allowFinalSymlink: false })).rejects.toThrow(
      /symlink/,
    );
    await expect(assertHostPathSafety({ ...p, allowFinalSymlink: true })).resolves.toBeUndefined();
  });

  it("missing leaf: allowed only when allowMissingLeaf", async () => {
    const p = {
      hostRoot: root,
      hostPath: path.join(root, "nope.txt"),
      allowFinalSymlink: false,
    };
    await expect(assertHostPathSafety({ ...p, allowMissingLeaf: true })).resolves.toBeUndefined();
    await expect(assertHostPathSafety({ ...p, allowMissingLeaf: false })).rejects.toThrow(
      /does not exist/,
    );
  });
});
