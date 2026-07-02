import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMirrorFsBridge } from "./fs-bridge.js";

let ws: string;
let agent: string;
const run = vi.fn(async () => ({ stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: 0 }));

beforeEach(async () => {
  run.mockClear();
  ws = await mkdtemp(path.join(tmpdir(), "bridge-ws-"));
  agent = await mkdtemp(path.join(tmpdir(), "bridge-agent-"));
});
afterEach(async () => {
  await rm(ws, { recursive: true, force: true });
  await rm(agent, { recursive: true, force: true });
});

function bridge(workspaceAccess: "none" | "ro" | "rw") {
  return createMirrorFsBridge({
    run,
    workdir: "/workspace",
    agentWorkdir: "/agent-workspace",
    sandbox: {
      workspaceDir: ws,
      agentWorkspaceDir: agent,
      workspaceAccess,
      containerName: "runner",
      containerWorkdir: "/workspace",
      docker: {},
    } as never,
  });
}

describe("mirror fs bridge", () => {
  it("reads and stats local files through container paths", async () => {
    await writeFile(path.join(ws, "a.txt"), "hello");
    const b = bridge("rw");
    expect((await b.readFile({ filePath: "/workspace/a.txt" })).toString()).toBe("hello");
    const st = await b.stat({ filePath: "a.txt" });
    expect(st).toMatchObject({ type: "file", size: 5 });
    expect(await b.stat({ filePath: "missing.txt" })).toBeNull();
  });

  it("writeFile writes locally and pushes the single path to the pod", async () => {
    const b = bridge("rw");
    await b.writeFile({ filePath: "/workspace/sub/n.txt", data: "data", mkdir: true });
    expect((await readFile(path.join(ws, "sub", "n.txt"), "utf8")).toString()).toBe("data");
    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({
        args: ["/workspace/sub", "/workspace/sub/n.txt"],
        stdin: expect.anything(),
      }),
    );
  });

  it("denies writes unless workspaceAccess is rw", async () => {
    for (const access of ["none", "ro"] as const) {
      await expect(
        bridge(access).writeFile({ filePath: "/workspace/x.txt", data: "d" }),
      ).rejects.toThrow(/read-only/);
    }
    expect(run).not.toHaveBeenCalled();
  });

  it("agent workspace resolves only when access !== none", async () => {
    await writeFile(path.join(agent, "MEMORY.md"), "mem");
    expect(
      (await bridge("ro").readFile({ filePath: "/agent-workspace/MEMORY.md" })).toString(),
    ).toBe("mem");
    await expect(
      bridge("none").readFile({ filePath: "/agent-workspace/MEMORY.md" }),
    ).rejects.toThrow(/escapes/);
  });

  it("remove deletes locally and remotely; rename moves both sides", async () => {
    await writeFile(path.join(ws, "old.txt"), "x");
    const b = bridge("rw");
    await b.rename({ from: "/workspace/old.txt", to: "/workspace/new.txt" });
    expect((await readFile(path.join(ws, "new.txt"), "utf8")).toString()).toBe("x");
    await b.remove({ filePath: "/workspace/new.txt" });
    await expect(readFile(path.join(ws, "new.txt"))).rejects.toThrow();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("mkdirp creates locally and remotely", async () => {
    await bridge("rw").mkdirp({ filePath: "/workspace/deep/dir" });
    expect((await import("node:fs")).existsSync(path.join(ws, "deep", "dir"))).toBe(true);
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ args: ["/workspace/deep/dir"] }));
  });

  it("rejects paths escaping all mounts", async () => {
    await expect(bridge("rw").readFile({ filePath: "/etc/passwd" })).rejects.toThrow(/escapes/);
  });
});
