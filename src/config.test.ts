import { describe, expect, it } from "vitest";
import { resolveAgentSandboxPluginConfig } from "./config.js";

describe("resolveAgentSandboxPluginConfig", () => {
  it("applies defaults when given undefined", () => {
    expect(resolveAgentSandboxPluginConfig(undefined)).toEqual({
      namespace: "openclaw",
      warmPool: "openclaw-runner",
      container: "runner",
      workdir: "/workspace",
      agentWorkdir: "/agent-workspace",
      shutdownAfterSeconds: 86400,
      readyTimeoutSeconds: 120,
      syncExcludeDirs: [],
      maxSyncBytes: 536870912,
      execLockStealSeconds: 900,
    });
  });

  it("accepts execLockStealSeconds overrides and rejects non-positive values", () => {
    expect(
      resolveAgentSandboxPluginConfig({ execLockStealSeconds: 1800 }).execLockStealSeconds,
    ).toBe(1800);
    expect(() => resolveAgentSandboxPluginConfig({ execLockStealSeconds: 0 })).toThrow(
      /execLockStealSeconds/,
    );
  });

  it("overrides only provided fields", () => {
    const c = resolveAgentSandboxPluginConfig({ namespace: "ns2", shutdownAfterSeconds: 3600 });
    expect(c.namespace).toBe("ns2");
    expect(c.shutdownAfterSeconds).toBe(3600);
    expect(c.warmPool).toBe("openclaw-runner");
  });

  it("rejects wrong types", () => {
    expect(() => resolveAgentSandboxPluginConfig({ namespace: 5 })).toThrow(/namespace/);
    expect(() => resolveAgentSandboxPluginConfig({ shutdownAfterSeconds: "x" })).toThrow(
      /shutdownAfterSeconds/,
    );
  });

  it("rejects non-positive shutdownAfterSeconds", () => {
    expect(() => resolveAgentSandboxPluginConfig({ shutdownAfterSeconds: 0 })).toThrow(
      /shutdownAfterSeconds/,
    );
  });

  it("rejects unknown keys, naming the offender and the valid keys", () => {
    expect(() => resolveAgentSandboxPluginConfig({ nameSpace: "x" })).toThrow(
      /unknown key.*"nameSpace".*valid keys.*namespace/s,
    );
  });

  it("lists every unknown key when there are several", () => {
    expect(() => resolveAgentSandboxPluginConfig({ warmpool: "a", foo: 1 })).toThrow(
      /"warmpool".*"foo"|"foo".*"warmpool"/s,
    );
  });
});

describe("workspace mirror config", () => {
  it("applies defaults", () => {
    const cfg = resolveAgentSandboxPluginConfig(undefined);
    expect(cfg.agentWorkdir).toBe("/agent-workspace");
    expect(cfg.syncExcludeDirs).toEqual([]);
    expect(cfg.maxSyncBytes).toBe(536870912);
  });

  it("accepts overrides", () => {
    const cfg = resolveAgentSandboxPluginConfig({
      agentWorkdir: "/agents",
      syncExcludeDirs: ["node_modules", ".venv"],
      maxSyncBytes: 1024,
    });
    expect(cfg.agentWorkdir).toBe("/agents");
    expect(cfg.syncExcludeDirs).toEqual(["node_modules", ".venv"]);
    expect(cfg.maxSyncBytes).toBe(1024);
  });

  it("rejects syncExcludeDirs entries that are not bare names", () => {
    expect(() => resolveAgentSandboxPluginConfig({ syncExcludeDirs: ["a/b"] })).toThrow(
      /syncExcludeDirs/,
    );
    expect(() => resolveAgentSandboxPluginConfig({ syncExcludeDirs: [""] })).toThrow(
      /syncExcludeDirs/,
    );
    expect(() => resolveAgentSandboxPluginConfig({ syncExcludeDirs: "node_modules" })).toThrow(
      /syncExcludeDirs/,
    );
  });

  it("rejects overlapping workdir and agentWorkdir", () => {
    expect(() =>
      resolveAgentSandboxPluginConfig({ workdir: "/workspace", agentWorkdir: "/workspace" }),
    ).toThrow(/agentWorkdir/);
    expect(() =>
      resolveAgentSandboxPluginConfig({ workdir: "/workspace", agentWorkdir: "/workspace/agent" }),
    ).toThrow(/agentWorkdir/);
    expect(() => resolveAgentSandboxPluginConfig({ workdir: "/a/b", agentWorkdir: "/a" })).toThrow(
      /agentWorkdir/,
    );
  });

  it("normalizes trailing slashes when checking overlap", () => {
    expect(() =>
      resolveAgentSandboxPluginConfig({ workdir: "/workspace///", agentWorkdir: "/workspace" }),
    ).toThrow(/agentWorkdir/);
    expect(() =>
      resolveAgentSandboxPluginConfig({
        workdir: "/workspace/",
        agentWorkdir: "/workspace/agent/",
      }),
    ).toThrow(/agentWorkdir/);
    const cfg = resolveAgentSandboxPluginConfig({ workdir: "/ws/", agentWorkdir: "/agent/" });
    expect(cfg.workdir).toBe("/ws/"); // norm() affects only the check, not the stored value
  });
});
