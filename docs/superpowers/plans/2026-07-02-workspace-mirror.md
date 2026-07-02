# Workspace Mirror Sync Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Mirror the host workspace into the sandbox Pod around each exec (OpenShell-style), with a local-first fs bridge, so the host stays canonical and Pod loss never loses data.

**Architecture:** Before each exec, the Pod workspace is cleared and re-uploaded from the host via streamed tar over `pods/exec`; after each exec (rw only) the Pod workspace is downloaded to a temp dir and written back with `.git`/hooks/symlink protections. File tools operate on host paths directly and push each mutation to the Pod. Spec: `docs/superpowers/specs/2026-07-02-workspace-mirror-design.md`.

**Tech Stack:** TypeScript (ESM, strict), vitest, `@kubernetes/client-node` (existing wrapper binary), system `tar` on host and in the runner image.

## Global Constraints

- Branch: `feat/workspace-mirror`. Never commit to `main`.
- New config keys and defaults (spec §1/§3): `agentWorkdir` = `"/agent-workspace"`, `syncExcludeDirs` = `[]`, `maxSyncBytes` = `536870912`.
- Writeback always excludes `.git`, `hooks`, `git-hooks` (top-level names) and `.openclaw/sandbox-skills`; symlinks are never dereferenced; writeback never copies symlinks and never overwrites a local symlink (uploads carry symlink entries).
- `workspaceAccess`: `none` → workspace uploaded only; `ro` → + agent workspace uploaded; `rw` → + skills upload and post-exec writeback. Writeback ONLY when `rw`.
- Size breaches and upload failures fail the exec with actionable messages; never silently partial-sync.
- All in-pod scripts take data as positional args (`"$1"`…), never interpolated into script text (existing repo convention).
- Tests: vitest, colocated `src/<name>.test.ts`, fakes at process/API boundaries only. Run a file with `npx vitest run src/<name>.test.ts`.
- TypeScript `exactOptionalPropertyTypes`-style spreads for optional fields (existing convention: `...(x ? { x } : {})`).

---

### Task 1: Config keys (`agentWorkdir`, `syncExcludeDirs`, `maxSyncBytes`)

**Files:**
- Modify: `src/config.ts`
- Test: `src/config.test.ts`

**Interfaces:**
- Produces: `AgentSandboxPluginConfig` gains `agentWorkdir: string`, `syncExcludeDirs: string[]`, `maxSyncBytes: number`. All later tasks read these from the resolved config.

- [ ] **Step 1: Write the failing tests** (append to `src/config.test.ts`)

```ts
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
    expect(() =>
      resolveAgentSandboxPluginConfig({ workdir: "/a/b", agentWorkdir: "/a" }),
    ).toThrow(/agentWorkdir/);
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/config.test.ts`
Expected: FAIL — `agentWorkdir` undefined / unknown key errors.

- [ ] **Step 3: Implement** (modify `src/config.ts`)

```ts
export type AgentSandboxPluginConfig = {
  namespace: string;
  warmPool: string;
  container: string;
  workdir: string;
  agentWorkdir: string;
  shutdownAfterSeconds: number;
  readyTimeoutSeconds: number;
  syncExcludeDirs: string[];
  maxSyncBytes: number;
};

const DEFAULTS: AgentSandboxPluginConfig = {
  namespace: "openclaw",
  warmPool: "openclaw-runner",
  container: "runner",
  workdir: "/workspace",
  agentWorkdir: "/agent-workspace",
  shutdownAfterSeconds: 86400,
  readyTimeoutSeconds: 120,
  syncExcludeDirs: [],
  maxSyncBytes: 536870912,
};

const STRING_KEYS = ["namespace", "warmPool", "container", "workdir", "agentWorkdir"] as const;
const POSITIVE_INT_KEYS = [
  "shutdownAfterSeconds",
  "readyTimeoutSeconds",
  "maxSyncBytes",
] as const;
const KNOWN_KEYS: ReadonlySet<string> = new Set<string>([
  ...STRING_KEYS,
  ...POSITIVE_INT_KEYS,
  "syncExcludeDirs",
]);
```

In `resolveAgentSandboxPluginConfig`, after the existing key loops add:

```ts
  const excl = input["syncExcludeDirs"];
  if (excl !== undefined) {
    if (
      !Array.isArray(excl) ||
      excl.some((e) => typeof e !== "string" || e.length === 0 || e.includes("/"))
    ) {
      throw new Error(
        'agent-sandbox config: "syncExcludeDirs" must be an array of bare directory names (no "/")',
      );
    }
    out.syncExcludeDirs = [...(excl as string[])];
  }

  // Overlapping mount roots would make one workspace shadow the other in the Pod.
  const norm = (p: string) => p.replace(/\/+$/, "") || "/";
  const wd = norm(out.workdir);
  const awd = norm(out.agentWorkdir);
  if (wd === awd || awd.startsWith(`${wd}/`) || wd.startsWith(`${awd}/`)) {
    throw new Error(
      `agent-sandbox config: "agentWorkdir" (${out.agentWorkdir}) must not equal or nest with "workdir" (${out.workdir})`,
    );
  }
  return out;
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/config.test.ts`
Expected: PASS (all, including pre-existing tests).

- [ ] **Step 5: Commit**

```bash
git add src/config.ts src/config.test.ts
git commit -m "feat: add agentWorkdir, syncExcludeDirs, maxSyncBytes config keys"
```

---

### Task 2: Local path resolution and safety (`src/local-paths.ts`)

**Files:**
- Create: `src/local-paths.ts`
- Test: `src/local-paths.test.ts`

**Interfaces:**
- Produces (consumed by Task 6):
  - `type MirrorMount = { hostRoot: string; containerRoot: string }`
  - `buildMirrorMounts(p: { workdir: string; agentWorkdir: string; workspaceDir: string; agentWorkspaceDir: string; workspaceAccess: "none" | "ro" | "rw" }): MirrorMount[]`
  - `type MirrorTarget = { hostPath: string; containerPath: string; relativePath: string; mount: MirrorMount }`
  - `resolveMirrorTarget(p: { mounts: MirrorMount[]; filePath: string; cwd?: string; containerWorkdir: string }): MirrorTarget` (throws on escape)
  - `assertHostPathSafety(p: { hostRoot: string; hostPath: string; allowMissingLeaf: boolean; allowFinalSymlink: boolean }): Promise<void>` (throws on symlink/containment violation)

- [ ] **Step 1: Write the failing tests** (`src/local-paths.test.ts`)

```ts
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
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
  it("throws on escapes", () => {
    for (const filePath of ["/etc/passwd", "../../x", "/workspace/../etc"]) {
      expect(() => resolveMirrorTarget({ mounts, filePath, containerWorkdir: "/workspace" })).toThrow(
        /escapes/,
      );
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
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/local-paths.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement** (`src/local-paths.ts`)

```ts
import { lstat } from "node:fs/promises";
import path from "node:path";

export type MirrorMount = { hostRoot: string; containerRoot: string };

export type MirrorTarget = {
  hostPath: string;
  containerPath: string;
  relativePath: string;
  mount: MirrorMount;
};

/**
 * Container-side mount table for the mirror bridge. Mirrors upstream semantics:
 * the project workspace is always exposed; the agent workspace only when
 * workspaceAccess !== "none" and it is a distinct directory.
 */
export function buildMirrorMounts(p: {
  workdir: string;
  agentWorkdir: string;
  workspaceDir: string;
  agentWorkspaceDir: string;
  workspaceAccess: "none" | "ro" | "rw";
}): MirrorMount[] {
  const mounts: MirrorMount[] = [
    { hostRoot: path.resolve(p.workspaceDir), containerRoot: p.workdir },
  ];
  if (
    p.workspaceAccess !== "none" &&
    path.resolve(p.agentWorkspaceDir) !== path.resolve(p.workspaceDir)
  ) {
    mounts.push({ hostRoot: path.resolve(p.agentWorkspaceDir), containerRoot: p.agentWorkdir });
  }
  return mounts;
}

/** Resolve a bridge filePath (container view) to a host path within a mount. */
export function resolveMirrorTarget(p: {
  mounts: MirrorMount[];
  filePath: string;
  cwd?: string;
  containerWorkdir: string;
}): MirrorTarget {
  const abs = path.posix.normalize(
    path.posix.isAbsolute(p.filePath)
      ? p.filePath
      : path.posix.join(p.cwd ?? p.containerWorkdir, p.filePath),
  );
  const byLongestRoot = [...p.mounts].sort(
    (a, b) => b.containerRoot.length - a.containerRoot.length,
  );
  for (const mount of byLongestRoot) {
    const rel = path.posix.relative(mount.containerRoot, abs);
    if (rel === "" || (!rel.startsWith("..") && !path.posix.isAbsolute(rel))) {
      return {
        hostPath: path.join(mount.hostRoot, rel),
        containerPath: abs,
        relativePath: rel,
        mount,
      };
    }
  }
  throw new Error(`Sandbox path escapes the mirrored workspace roots: ${p.filePath}`);
}

/**
 * Reject symlinks anywhere on the path from hostRoot to hostPath (the SDK does
 * not export its local path-safety helpers, so this is our equivalent). The
 * leaf may be missing (writes/mkdir) or a symlink (unlink) when allowed.
 */
export async function assertHostPathSafety(p: {
  hostRoot: string;
  hostPath: string;
  allowMissingLeaf: boolean;
  allowFinalSymlink: boolean;
}): Promise<void> {
  const rel = path.relative(p.hostRoot, p.hostPath);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`host path escapes its mount root: ${p.hostPath}`);
  }
  const segments = rel === "" ? [] : rel.split(path.sep);
  let current = p.hostRoot;
  for (let i = 0; i < segments.length; i++) {
    current = path.join(current, segments[i] as string);
    const isLeaf = i === segments.length - 1;
    const stats = await lstat(current).catch(() => null);
    if (stats === null) {
      if (p.allowMissingLeaf) return; // rest of the chain cannot exist either
      throw new Error(`path does not exist: ${current}`);
    }
    if (stats.isSymbolicLink() && !(isLeaf && p.allowFinalSymlink)) {
      throw new Error(`refusing to traverse symlink: ${current}`);
    }
  }
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/local-paths.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/local-paths.ts src/local-paths.test.ts
git commit -m "feat: local mount resolution and path safety for the mirror bridge"
```

---

### Task 3: Streamed tar transfer + size estimation (`src/tar-transfer.ts`)

**Files:**
- Create: `src/tar-transfer.ts`
- Test: `src/tar-transfer.test.ts`

**Interfaces:**
- Consumes: nothing internal (spawns host `tar` and the wrapper argv it is given).
- Produces (consumed by Task 5):
  - `uploadTree(p: { localDir: string; excludeTopLevel: string[]; wrapperArgv: string[]; env: NodeJS.ProcessEnv; signal?: AbortSignal }): Promise<void>`
  - `downloadTree(p: { localDir: string; wrapperArgv: string[]; env: NodeJS.ProcessEnv; signal?: AbortSignal }): Promise<void>`
  - `estimateDirSizeBytes(p: { dir: string; excludeTopLevel: string[] }): Promise<number>`
- Note: `wrapperArgv` is a full host argv (wrapper binary + flags + in-pod command). Tests substitute `["/bin/sh", "-c", "exec tar -C <dir> -xf -"]` — the contract is only "a process whose stdin/stdout carries the tar stream", so no k8s fake is needed.

- [ ] **Step 1: Write the failing tests** (`src/tar-transfer.test.ts`)

```ts
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { downloadTree, estimateDirSizeBytes, uploadTree } from "./tar-transfer.js";

let src: string;
let dst: string;
beforeEach(async () => {
  src = await mkdtemp(path.join(tmpdir(), "tar-src-"));
  dst = await mkdtemp(path.join(tmpdir(), "tar-dst-"));
});
afterEach(async () => {
  await rm(src, { recursive: true, force: true });
  await rm(dst, { recursive: true, force: true });
});

describe("estimateDirSizeBytes", () => {
  it("sums file sizes, skipping excluded top-level dirs and symlinks", async () => {
    await writeFile(path.join(src, "a.txt"), "12345");
    await mkdir(path.join(src, "sub"));
    await writeFile(path.join(src, "sub", "b.txt"), "123");
    await mkdir(path.join(src, "node_modules"));
    await writeFile(path.join(src, "node_modules", "big.js"), "x".repeat(1000));
    await symlink(path.join(src, "a.txt"), path.join(src, "link"));
    await expect(
      estimateDirSizeBytes({ dir: src, excludeTopLevel: ["node_modules"] }),
    ).resolves.toBe(8);
  });
  it("returns 0 for a missing dir", async () => {
    await expect(
      estimateDirSizeBytes({ dir: path.join(src, "nope"), excludeTopLevel: [] }),
    ).resolves.toBe(0);
  });
});

describe("uploadTree / downloadTree round-trip", () => {
  it("uploads a tree through a piped process, honoring excludes", async () => {
    await writeFile(path.join(src, "a.txt"), "hello");
    await mkdir(path.join(src, "sub"));
    await writeFile(path.join(src, "sub", "b.txt"), "world");
    await mkdir(path.join(src, "skipme"));
    await writeFile(path.join(src, "skipme", "c.txt"), "no");
    await uploadTree({
      localDir: src,
      excludeTopLevel: ["skipme"],
      wrapperArgv: ["/bin/sh", "-c", `exec tar -C ${dst} -xf -`],
      env: process.env as NodeJS.ProcessEnv,
    });
    expect((await readFile(path.join(dst, "a.txt"), "utf8")).toString()).toBe("hello");
    expect((await readFile(path.join(dst, "sub", "b.txt"), "utf8")).toString()).toBe("world");
    expect((await readdir(dst)).sort()).toEqual(["a.txt", "sub"]);
  });

  it("downloads a tree produced by a piped process", async () => {
    await writeFile(path.join(src, "out.txt"), "result");
    await downloadTree({
      localDir: dst,
      wrapperArgv: ["/bin/sh", "-c", `exec tar -C ${src} -cf - .`],
      env: process.env as NodeJS.ProcessEnv,
    });
    expect((await readFile(path.join(dst, "out.txt"), "utf8")).toString()).toBe("result");
  });

  it("fails with the process stderr when the remote side exits non-zero", async () => {
    await expect(
      uploadTree({
        localDir: src,
        excludeTopLevel: [],
        wrapperArgv: ["/bin/sh", "-c", "echo boom >&2; exit 3"],
        env: process.env as NodeJS.ProcessEnv,
      }),
    ).rejects.toThrow(/boom|exited 3/);
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/tar-transfer.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement** (`src/tar-transfer.ts`)

```ts
import { type ChildProcess, spawn } from "node:child_process";
import { readdir, lstat } from "node:fs/promises";
import path from "node:path";

/**
 * Streamed tar transfer between a host directory and a process (the exec
 * wrapper in production; any stdin/stdout-carrying argv in tests). Nothing is
 * buffered beyond pipe backpressure — parity with OpenShell's tar-over-SSH.
 */

function waitExit(child: ChildProcess, label: string, stderr: Buffer[]): Promise<void> {
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) return resolve();
      const err = Buffer.concat(stderr).toString().slice(0, 500);
      reject(new Error(`agent-sandbox sync: ${label} exited ${code ?? -1}: ${err}`));
    });
  });
}

function collectStderr(child: ChildProcess): Buffer[] {
  const chunks: Buffer[] = [];
  child.stderr?.on("data", (d: Buffer) => chunks.push(d));
  return chunks;
}

function spawnArgv(argv: string[], env: NodeJS.ProcessEnv): ChildProcess {
  const [cmd, ...rest] = argv;
  if (cmd === undefined) throw new Error("agent-sandbox sync: empty argv");
  return spawn(cmd, rest, { stdio: ["pipe", "pipe", "pipe"], env });
}

const abortKiller = (signal: AbortSignal | undefined, children: ChildProcess[]) => {
  if (!signal) return () => {};
  const onAbort = () => {
    for (const c of children) c.kill("SIGTERM");
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  return () => signal.removeEventListener("abort", onAbort);
};

/** Stream `tar -cf -` of localDir into the wrapper's stdin (in-pod `tar -xf -`). */
export async function uploadTree(p: {
  localDir: string;
  excludeTopLevel: string[];
  wrapperArgv: string[];
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}): Promise<void> {
  const tarArgs = [
    "-C",
    p.localDir,
    ...p.excludeTopLevel.map((name) => `--exclude=./${name}`),
    "-cf",
    "-",
    ".",
  ];
  const tar = spawn("tar", tarArgs, { stdio: ["ignore", "pipe", "pipe"] });
  const wrapper = spawnArgv(p.wrapperArgv, p.env);
  const cleanup = abortKiller(p.signal, [tar, wrapper]);
  const tarErr = collectStderr(tar);
  const wrapErr = collectStderr(wrapper);
  tar.stdout?.pipe(wrapper.stdin as NodeJS.WritableStream);
  wrapper.stdin?.on("error", () => {}); // EPIPE when the remote side dies first
  wrapper.stdout?.resume(); // drain
  try {
    await Promise.all([
      waitExit(tar, "host tar (create)", tarErr),
      waitExit(wrapper, "in-pod tar (extract)", wrapErr),
    ]);
  } finally {
    cleanup();
  }
}

/** Stream the wrapper's stdout (in-pod `tar -cf -`) into a local `tar -xf -`. */
export async function downloadTree(p: {
  localDir: string;
  wrapperArgv: string[];
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}): Promise<void> {
  const wrapper = spawnArgv(p.wrapperArgv, p.env);
  const tar = spawn("tar", ["-C", p.localDir, "-xf", "-"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const cleanup = abortKiller(p.signal, [tar, wrapper]);
  const tarErr = collectStderr(tar);
  const wrapErr = collectStderr(wrapper);
  wrapper.stdout?.pipe(tar.stdin as NodeJS.WritableStream);
  tar.stdin?.on("error", () => {});
  wrapper.stdin?.end();
  try {
    await Promise.all([
      waitExit(wrapper, "in-pod tar (create)", wrapErr),
      waitExit(tar, "host tar (extract)", tarErr),
    ]);
  } finally {
    cleanup();
  }
}

/** Walk a directory summing file sizes; excluded top-level names and all symlinks skipped. */
export async function estimateDirSizeBytes(p: {
  dir: string;
  excludeTopLevel: string[];
}): Promise<number> {
  const excluded = new Set(p.excludeTopLevel);
  let total = 0;
  const walk = async (dir: string, depth: number): Promise<void> => {
    const entries = await readdir(dir).catch(() => null);
    if (entries === null) return;
    await Promise.all(
      entries.map(async (name) => {
        if (depth === 0 && excluded.has(name)) return;
        const full = path.join(dir, name);
        const stats = await lstat(full).catch(() => null);
        if (stats === null || stats.isSymbolicLink()) return;
        if (stats.isDirectory()) await walk(full, depth + 1);
        else if (stats.isFile()) total += stats.size;
      }),
    );
  };
  await walk(p.dir, 0);
  return total;
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/tar-transfer.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/tar-transfer.ts src/tar-transfer.test.ts
git commit -m "feat: streamed tar upload/download and size estimation"
```

---

### Task 4: Writeback tree replace (`src/writeback.ts`)

**Files:**
- Create: `src/writeback.ts`
- Test: `src/writeback.test.ts`

**Interfaces:**
- Produces (consumed by Task 5):
  - `replaceDirectoryContents(p: { sourceDir: string; targetDir: string; excludeTopLevel: string[] }): Promise<void>`
- Behavioral port of OpenShell's `replaceDirectoryContents`/`copyTreeWithoutSymlinks`: excluded top-level names are neither deleted in the target nor copied from the source; symlinks are never copied; existing target symlinks are never deleted or overwritten.

- [ ] **Step 1: Write the failing tests** (`src/writeback.test.ts`)

```ts
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile, lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { replaceDirectoryContents } from "./writeback.js";

let src: string;
let dst: string;
beforeEach(async () => {
  src = await mkdtemp(path.join(tmpdir(), "wb-src-"));
  dst = await mkdtemp(path.join(tmpdir(), "wb-dst-"));
});
afterEach(async () => {
  await rm(src, { recursive: true, force: true });
  await rm(dst, { recursive: true, force: true });
});

describe("replaceDirectoryContents", () => {
  it("replaces target contents with source contents", async () => {
    await writeFile(path.join(src, "new.txt"), "new");
    await mkdir(path.join(src, "sub"));
    await writeFile(path.join(src, "sub", "n.txt"), "n");
    await writeFile(path.join(dst, "stale.txt"), "old");
    await replaceDirectoryContents({ sourceDir: src, targetDir: dst, excludeTopLevel: [] });
    expect((await readdir(dst)).sort()).toEqual(["new.txt", "sub"]);
    expect((await readFile(path.join(dst, "sub", "n.txt"), "utf8")).toString()).toBe("n");
  });

  it("preserves excluded target dirs and does not copy excluded source dirs", async () => {
    await mkdir(path.join(dst, ".git"));
    await writeFile(path.join(dst, ".git", "HEAD"), "ref");
    await mkdir(path.join(src, ".git"));
    await writeFile(path.join(src, ".git", "HEAD"), "tampered");
    await writeFile(path.join(src, "code.txt"), "ok");
    await replaceDirectoryContents({ sourceDir: src, targetDir: dst, excludeTopLevel: [".git"] });
    expect((await readFile(path.join(dst, ".git", "HEAD"), "utf8")).toString()).toBe("ref");
    expect((await readFile(path.join(dst, "code.txt"), "utf8")).toString()).toBe("ok");
  });

  it("never copies symlinks and never deletes or overwrites target symlinks", async () => {
    await writeFile(path.join(src, "real.txt"), "x");
    await symlink(path.join(src, "real.txt"), path.join(src, "evil-link"));
    await writeFile(path.join(dst, "keep.txt"), "keep");
    await symlink(path.join(dst, "keep.txt"), path.join(dst, "existing-link"));
    await writeFile(path.join(src, "existing-link"), "overwrite-attempt");
    await replaceDirectoryContents({ sourceDir: src, targetDir: dst, excludeTopLevel: [] });
    await expect(lstat(path.join(dst, "evil-link"))).rejects.toThrow();
    expect((await lstat(path.join(dst, "existing-link"))).isSymbolicLink()).toBe(true);
    // OpenShell parity: keep.txt is not in the source, so it is deleted; the
    // protected symlink remains (dangling). Pod-side deletions must propagate.
    await expect(lstat(path.join(dst, "keep.txt"))).rejects.toThrow();
    expect((await readdir(dst)).sort()).toEqual(["existing-link", "real.txt"]);
  });

  it("creates the target dir when missing", async () => {
    const fresh = path.join(dst, "deep", "target");
    await writeFile(path.join(src, "a.txt"), "a");
    await replaceDirectoryContents({ sourceDir: src, targetDir: fresh, excludeTopLevel: [] });
    expect((await readFile(path.join(fresh, "a.txt"), "utf8")).toString()).toBe("a");
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/writeback.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement** (`src/writeback.ts`)

```ts
import { copyFile, lstat, mkdir, readdir, rm } from "node:fs/promises";
import path from "node:path";

/**
 * Behavioral port of OpenShell's mirror writeback replace: swap targetDir's
 * contents for sourceDir's, except that excluded top-level names are left
 * untouched on both sides, symlinks are never copied, and existing target
 * symlinks are never deleted or overwritten (git-hook/symlink attack guards).
 */
export async function replaceDirectoryContents(p: {
  sourceDir: string;
  targetDir: string;
  excludeTopLevel: string[];
}): Promise<void> {
  const excluded = new Set(p.excludeTopLevel);
  await mkdir(p.targetDir, { recursive: true });

  const existing = await readdir(p.targetDir);
  await Promise.all(
    existing
      .filter((name) => !excluded.has(name))
      .map(async (name) => {
        const targetPath = path.join(p.targetDir, name);
        const stats = await lstat(targetPath).catch(() => null);
        if (stats?.isSymbolicLink()) return;
        await rm(targetPath, { recursive: true, force: true });
      }),
  );

  const sourceEntries = await readdir(p.sourceDir);
  for (const name of sourceEntries) {
    if (excluded.has(name)) continue;
    await copyTreeWithoutSymlinks({
      sourcePath: path.join(p.sourceDir, name),
      targetPath: path.join(p.targetDir, name),
    });
  }
}

async function copyTreeWithoutSymlinks(p: {
  sourcePath: string;
  targetPath: string;
}): Promise<void> {
  const stats = await lstat(p.sourcePath);
  if (stats.isSymbolicLink()) return;
  const targetStats = await lstat(p.targetPath).catch(() => null);
  if (targetStats?.isSymbolicLink()) return; // never follow or replace a local symlink
  if (stats.isDirectory()) {
    await mkdir(p.targetPath, { recursive: true });
    const entries = await readdir(p.sourcePath);
    for (const entry of entries) {
      await copyTreeWithoutSymlinks({
        sourcePath: path.join(p.sourcePath, entry),
        targetPath: path.join(p.targetPath, entry),
      });
    }
    return;
  }
  if (stats.isFile()) {
    await mkdir(path.dirname(p.targetPath), { recursive: true });
    await copyFile(p.sourcePath, p.targetPath);
  }
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/writeback.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/writeback.ts src/writeback.test.ts
git commit -m "feat: writeback tree replace with git-hook and symlink guards"
```

---

### Task 5: Sync engine (`src/sync.ts`)

**Files:**
- Create: `src/sync.ts`
- Test: `src/sync.test.ts`

**Interfaces:**
- Consumes: Task 3 (`uploadTree`, `downloadTree`, `estimateDirSizeBytes`), Task 4 (`replaceDirectoryContents`), Task 1 config keys, `RunInPod` from `src/fs-bridge.ts` (`(p: SandboxBackendCommandParams) => Promise<SandboxBackendCommandResult>`).
- Produces (consumed by Task 7):
  - `createWorkspaceSync(deps: WorkspaceSyncDeps): { syncToRemote(signal?: AbortSignal): Promise<void>; syncFromRemote(signal?: AbortSignal): Promise<void> }`
  - `type WorkspaceSyncDeps = { cfg: AgentSandboxPluginConfig; createParams: CreateSandboxBackendParams; run: RunInPod; wrapperArgvFor: (inPodCommand: string[]) => string[]; wrapperEnv: NodeJS.ProcessEnv; io?: Partial<SyncIo> }`
  - `WRITEBACK_PROTECTED_DIRS = [".git", "hooks", "git-hooks"]`
- `io` bundles the fs/transfer effects (`uploadTree`, `downloadTree`, `estimateDirSizeBytes`, `replaceDirectoryContents`, `mkdtemp`, `rm`) so tests inject fakes; production uses the real modules by default.

- [ ] **Step 1: Write the failing tests** (`src/sync.test.ts`)

```ts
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
    expect(io.downloadTree).toHaveBeenCalledWith(expect.objectContaining({ localDir: "/tmp/sync-x" }));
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

  it("cleans the temp dir even when replace fails", async () => {
    const { deps, io } = makeDeps({ workspaceAccess: "rw" });
    io.replaceDirectoryContents.mockRejectedValueOnce(new Error("disk full"));
    await expect(createWorkspaceSync(deps).syncFromRemote()).rejects.toThrow(/disk full/);
    expect(io.rm).toHaveBeenCalled();
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/sync.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement** (`src/sync.ts`)

```ts
import { mkdtemp as fsMkdtemp, rm as fsRm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CreateSandboxBackendParams } from "openclaw/plugin-sdk/sandbox";
import type { AgentSandboxPluginConfig } from "./config.js";
import type { RunInPod } from "./fs-bridge.js";
import {
  downloadTree as realDownloadTree,
  estimateDirSizeBytes as realEstimate,
  uploadTree as realUploadTree,
} from "./tar-transfer.js";
import { replaceDirectoryContents as realReplace } from "./writeback.js";

/** Never written back to the host: git-hook injection guards (OpenShell parity). */
export const WRITEBACK_PROTECTED_DIRS = [".git", "hooks", "git-hooks"] as const;

/** In-pod materialized skills live under the workspace; stripped from writeback. */
const SKILLS_REMOTE_PARTS = [".openclaw", "sandbox-skills"] as const;

const CLEAR_DIR_SCRIPT = 'mkdir -p -- "$1" && find "$1" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +';
const DU_BYTES_SCRIPT = 'du -sb -- "$1" | cut -f1';

export type SyncIo = {
  uploadTree: typeof realUploadTree;
  downloadTree: typeof realDownloadTree;
  estimateDirSizeBytes: typeof realEstimate;
  replaceDirectoryContents: typeof realReplace;
  mkdtemp: (prefix: string) => Promise<string>;
  rm: (dir: string, opts: { recursive: boolean; force: boolean }) => Promise<void>;
};

export type WorkspaceSyncDeps = {
  cfg: AgentSandboxPluginConfig;
  createParams: CreateSandboxBackendParams;
  run: RunInPod;
  /** Builds the host argv that execs the given in-pod command (no PTY). */
  wrapperArgvFor: (inPodCommand: string[]) => string[];
  wrapperEnv: NodeJS.ProcessEnv;
  io?: Partial<SyncIo>;
};

const sizeError = (dir: string, bytes: number, limit: number) =>
  new Error(
    `agent-sandbox sync: ${dir} is ~${bytes} bytes, over maxSyncBytes (${limit}). ` +
      `Exclude directories via syncExcludeDirs or raise maxSyncBytes.`,
  );

export function createWorkspaceSync(deps: WorkspaceSyncDeps) {
  const io: SyncIo = {
    uploadTree: realUploadTree,
    downloadTree: realDownloadTree,
    estimateDirSizeBytes: realEstimate,
    replaceDirectoryContents: realReplace,
    mkdtemp: (prefix) => fsMkdtemp(path.join(tmpdir(), prefix)),
    rm: (dir, opts) => fsRm(dir, opts),
    ...deps.io,
  };
  const { cfg, createParams } = deps;
  const access = createParams.cfg.workspaceAccess;
  const excludes = cfg.syncExcludeDirs;
  const skillsRemoteDir = path.posix.join(cfg.workdir, ...SKILLS_REMOTE_PARTS);

  const clearRemote = async (remoteDir: string, signal?: AbortSignal) => {
    await deps.run({
      script: CLEAR_DIR_SCRIPT,
      args: [remoteDir],
      ...(signal ? { signal } : {}),
    });
  };

  const uploadDir = async (localDir: string, remoteDir: string, signal?: AbortSignal) => {
    const bytes = await io.estimateDirSizeBytes({ dir: localDir, excludeTopLevel: excludes });
    if (bytes > cfg.maxSyncBytes) throw sizeError(localDir, bytes, cfg.maxSyncBytes);
    await clearRemote(remoteDir, signal);
    await io.uploadTree({
      localDir,
      excludeTopLevel: excludes,
      wrapperArgv: deps.wrapperArgvFor(["tar", "-C", remoteDir, "-xf", "-"]),
      env: deps.wrapperEnv,
      ...(signal ? { signal } : {}),
    });
  };

  return {
    /** Before each exec: make the Pod workspace(s) an exact copy of the host. */
    async syncToRemote(signal?: AbortSignal): Promise<void> {
      await uploadDir(createParams.workspaceDir, cfg.workdir, signal);
      if (
        access !== "none" &&
        path.resolve(createParams.agentWorkspaceDir) !== path.resolve(createParams.workspaceDir)
      ) {
        await uploadDir(createParams.agentWorkspaceDir, cfg.agentWorkdir, signal);
      }
      if (access === "rw" && createParams.skillsWorkspaceDir) {
        await uploadDir(createParams.skillsWorkspaceDir, skillsRemoteDir, signal);
      }
    },

    /**
     * After each exec (rw only): pull the Pod workspace back to the host.
     * Only the primary workspace returns (OpenShell parity); the agent
     * workspace is push-only.
     */
    async syncFromRemote(signal?: AbortSignal): Promise<void> {
      if (access !== "rw") return;
      const duResult = await deps.run({
        script: DU_BYTES_SCRIPT,
        args: [cfg.workdir],
        ...(signal ? { signal } : {}),
      });
      const podBytes = Number(duResult.stdout.toString().trim());
      if (!Number.isFinite(podBytes) || podBytes < 0) {
        throw new Error(
          `agent-sandbox sync: could not determine pod workspace size before writeback ` +
            `(du output: ${JSON.stringify(duResult.stdout.toString().trim().slice(0, 100))})`,
        );
      }
      if (podBytes > cfg.maxSyncBytes) {
        throw sizeError(`pod:${cfg.workdir}`, podBytes, cfg.maxSyncBytes);
      }
      const tmp = await io.mkdtemp("agent-sandbox-sync-");
      try {
        await io.downloadTree({
          localDir: tmp,
          wrapperArgv: deps.wrapperArgvFor(["tar", "-C", cfg.workdir, "-cf", "-", "."]),
          env: deps.wrapperEnv,
          ...(signal ? { signal } : {}),
        });
        await io.rm(path.join(tmp, ...SKILLS_REMOTE_PARTS), { recursive: true, force: true });
        await io.replaceDirectoryContents({
          sourceDir: tmp,
          targetDir: createParams.workspaceDir,
          excludeTopLevel: [...WRITEBACK_PROTECTED_DIRS, ...excludes],
        });
      } finally {
        await io.rm(tmp, { recursive: true, force: true });
      }
    },
  };
}
```

Note: the `io.rm` call for the skills subdir uses `io.rm`, which the test fake records; in production it is `fs.rm`.

Tar-entry containment (spec §1) is satisfied in layers, not by hand-parsing tar: GNU/BSD `tar` reject `..` members and strip absolute paths by default (a rejection makes the extract exit non-zero, which `downloadTree` turns into a failure), extraction targets a fresh temp dir, and `replaceDirectoryContents` copies only `readdir`-discovered entries from that temp dir while skipping all symlinks.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/sync.test.ts`
Expected: PASS. (If the `run:` call-order assertion fails because `uploadDir` estimates before clearing, adjust the first test's expectation to match implementation order — estimate happens before `run:`, which does not emit a `calls` entry.)

- [ ] **Step 5: Commit**

```bash
git add src/sync.ts src/sync.test.ts
git commit -m "feat: workspace sync engine (mirror to/from pod with size guards)"
```

---

### Task 6: Mirror fs bridge (rewrite `src/fs-bridge.ts`)

**Files:**
- Modify: `src/fs-bridge.ts` (full replacement)
- Test: `src/fs-bridge.test.ts` (full replacement)

**Interfaces:**
- Consumes: Task 2 (`buildMirrorMounts`, `resolveMirrorTarget`, `assertHostPathSafety`).
- Keeps (Task 5 and Task 7 import it): `export type RunInPod = (p: SandboxBackendCommandParams) => Promise<SandboxBackendCommandResult>;`
- Produces (consumed by Task 7): `createMirrorFsBridge(deps: { run: RunInPod; workdir: string; agentWorkdir: string; sandbox: SandboxFsBridgeContext }): SandboxFsBridge`
- `SandboxFsBridgeContext` is not exported from the SDK subpath; derive it as the current file does, but from `SandboxBackendHandle["createFsBridge"]`:
  `type SandboxFsBridgeContext = Parameters<NonNullable<SandboxBackendHandle["createFsBridge"]>>[0]["sandbox"];`

- [ ] **Step 1: Write the failing tests** (`src/fs-bridge.test.ts`, replace file)

```ts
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
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/fs-bridge.test.ts`
Expected: FAIL — `createMirrorFsBridge` not exported.

- [ ] **Step 3: Implement** (`src/fs-bridge.ts`, replace file)

```ts
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  SandboxBackendCommandParams,
  SandboxBackendCommandResult,
  SandboxBackendHandle,
  SandboxFsBridge,
  SandboxFsStat,
} from "openclaw/plugin-sdk/sandbox";
import {
  assertHostPathSafety,
  buildMirrorMounts,
  type MirrorTarget,
  resolveMirrorTarget,
} from "./local-paths.js";

// SandboxFsBridgeContext is not re-exported from the public plugin-sdk/sandbox
// subpath, so we derive it from the handle's own factory parameter type.
type SandboxFsBridgeContext = Parameters<
  NonNullable<SandboxBackendHandle["createFsBridge"]>
>[0]["sandbox"];

/** The buffered in-pod exec primitive every remote push runs through. */
export type RunInPod = (p: SandboxBackendCommandParams) => Promise<SandboxBackendCommandResult>;

const PUSH_FILE_SCRIPT = 'mkdir -p -- "$1" && cat > "$2"';
const MKDIRP_SCRIPT = 'mkdir -p -- "$1"';
const REMOVE_SCRIPT = [
  'if [ "$2" = "1" ] && [ "$3" = "1" ]; then rm -rf -- "$1";',
  'elif [ "$2" = "1" ]; then rm -r -- "$1";',
  'elif [ "$3" = "1" ]; then rm -f -- "$1";',
  'else rm -- "$1"; fi',
].join(" ");
const RENAME_SCRIPT = 'mkdir -p -- "$(dirname -- "$2")" && mv -- "$1" "$2"';

/**
 * Local-first mirror bridge (OpenShell mirror-mode parity): file tools read and
 * write the HOST workspace directly — writes survive Pod loss with no writeback
 * pending — and every mutation additionally pushes that single path to the Pod
 * so subsequent execs see it without waiting for the next full sync.
 */
export function createMirrorFsBridge(deps: {
  run: RunInPod;
  workdir: string;
  agentWorkdir: string;
  sandbox: SandboxFsBridgeContext;
}): SandboxFsBridge {
  const mounts = buildMirrorMounts({
    workdir: deps.workdir,
    agentWorkdir: deps.agentWorkdir,
    workspaceDir: deps.sandbox.workspaceDir,
    agentWorkspaceDir: deps.sandbox.agentWorkspaceDir,
    workspaceAccess: deps.sandbox.workspaceAccess,
  });

  const resolve = (p: { filePath: string; cwd?: string }): MirrorTarget =>
    resolveMirrorTarget({
      mounts,
      filePath: p.filePath,
      ...(p.cwd ? { cwd: p.cwd } : {}),
      containerWorkdir: deps.sandbox.containerWorkdir,
    });

  const ensureWritable = (target: MirrorTarget, action: string): void => {
    if (deps.sandbox.workspaceAccess !== "rw") {
      throw new Error(`Sandbox path is read-only; cannot ${action}: ${target.containerPath}`);
    }
  };

  const safety = (
    target: MirrorTarget,
    opts: { allowMissingLeaf: boolean; allowFinalSymlink: boolean },
  ) =>
    assertHostPathSafety({
      hostRoot: target.mount.hostRoot,
      hostPath: target.hostPath,
      ...opts,
    });

  return {
    resolvePath(p) {
      const t = resolve(p);
      return { hostPath: t.hostPath, relativePath: t.relativePath, containerPath: t.containerPath };
    },

    async readFile(p) {
      const t = resolve(p);
      await safety(t, { allowMissingLeaf: false, allowFinalSymlink: false });
      return await readFile(t.hostPath);
    },

    async stat(p) {
      const t = resolve(p);
      await safety(t, { allowMissingLeaf: true, allowFinalSymlink: false });
      const s = await stat(t.hostPath).catch(() => null);
      if (s === null) return null;
      const type: SandboxFsStat["type"] = s.isFile() ? "file" : s.isDirectory() ? "directory" : "other";
      return { type, size: s.size, mtimeMs: s.mtimeMs };
    },

    async writeFile(p) {
      const t = resolve(p);
      ensureWritable(t, "write files");
      await safety(t, { allowMissingLeaf: true, allowFinalSymlink: false });
      const data = Buffer.isBuffer(p.data) ? p.data : Buffer.from(p.data, p.encoding ?? "utf8");
      if (p.mkdir) await mkdir(path.dirname(t.hostPath), { recursive: true });
      await writeFile(t.hostPath, data);
      await deps.run({
        script: PUSH_FILE_SCRIPT,
        args: [path.posix.dirname(t.containerPath), t.containerPath],
        stdin: data,
        ...(p.signal ? { signal: p.signal } : {}),
      });
    },

    async mkdirp(p) {
      const t = resolve(p);
      ensureWritable(t, "create directories");
      await safety(t, { allowMissingLeaf: true, allowFinalSymlink: false });
      await deps.run({
        script: MKDIRP_SCRIPT,
        args: [t.containerPath],
        ...(p.signal ? { signal: p.signal } : {}),
      });
      await mkdir(t.hostPath, { recursive: true });
    },

    async remove(p) {
      const t = resolve(p);
      ensureWritable(t, "remove files");
      await safety(t, { allowMissingLeaf: p.force !== false, allowFinalSymlink: true });
      await deps.run({
        script: REMOVE_SCRIPT,
        args: [t.containerPath, p.recursive ? "1" : "0", p.force !== false ? "1" : "0"],
        ...(p.signal ? { signal: p.signal } : {}),
      });
      await rm(t.hostPath, { recursive: p.recursive ?? false, force: p.force !== false });
    },

    async rename(p) {
      const from = resolve({ filePath: p.from, ...(p.cwd ? { cwd: p.cwd } : {}) });
      const to = resolve({ filePath: p.to, ...(p.cwd ? { cwd: p.cwd } : {}) });
      ensureWritable(from, "rename files");
      ensureWritable(to, "rename files");
      await safety(from, { allowMissingLeaf: false, allowFinalSymlink: true });
      await safety(to, { allowMissingLeaf: true, allowFinalSymlink: false });
      await deps.run({
        script: RENAME_SCRIPT,
        args: [from.containerPath, to.containerPath],
        ...(p.signal ? { signal: p.signal } : {}),
      });
      await mkdir(path.dirname(to.hostPath), { recursive: true });
      await rename(from.hostPath, to.hostPath);
    },
  };
}
```

Delete the old `createAgentSandboxFsBridge` and its `createRemoteShellSandboxFsBridge` import (Task 7 rewires the caller in the same PR; the intermediate state only needs `npx vitest run src/fs-bridge.test.ts` to pass — `npm run build` may fail until Task 7 and that is acceptable between tasks).

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/fs-bridge.test.ts src/local-paths.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/fs-bridge.ts src/fs-bridge.test.ts
git commit -m "feat: local-first mirror fs bridge with per-mutation pod push"
```

---

### Task 7: Backend wiring (`src/backend.ts`)

**Files:**
- Modify: `src/backend.ts`
- Test: `src/backend.test.ts` (extend)

**Interfaces:**
- Consumes: Task 5 (`createWorkspaceSync`), Task 6 (`createMirrorFsBridge`), existing `buildWrapperArgv`, `BuildHandleArgs`.
- Produces: the `SandboxBackendHandle` now performs `syncToRemote()` inside `buildExecSpec` and `syncFromRemote()` inside `finalizeExec`. For tests, `createAgentSandboxBackend` accepts an optional `syncOverride` second parameter: `createAgentSandboxBackend(args: BuildHandleArgs, syncOverride?: { syncToRemote(s?: AbortSignal): Promise<void>; syncFromRemote(s?: AbortSignal): Promise<void> })`.

- [ ] **Step 1: Write the failing tests and adapt existing ones** (`src/backend.test.ts`)

The existing module-level `args` fixture lacks `workspaceDir`/`agentWorkspaceDir`, and without an override `buildExecSpec` would now run the real sync engine (spawning real processes) — so this step also touches existing tests:

1. Add `vi` to the vitest import.
2. Define shared fixtures after the existing `args`:

```ts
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
```

3. In every existing test that calls `buildExecSpec`, construct the handle as `createAgentSandboxBackend(args as any, noopSync)` so no real sync runs. Handle-shape and fs-bridge tests keep the one-arg form.
4. Append the new suite:

```ts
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
});
```

`baseArgs()` must set `createParams.cfg.workspaceAccess` to `"rw"` and provide `workspaceDir`/`agentWorkspaceDir` temp paths, matching the shape used by existing tests in the file.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/backend.test.ts`
Expected: FAIL — second parameter not accepted / `finalizeExec` undefined.

- [ ] **Step 3: Implement** (modify `src/backend.ts`)

Replace the `createFsBridge` import and add sync imports:

```ts
import { createMirrorFsBridge, type RunInPod } from "./fs-bridge.js";
import { createWorkspaceSync } from "./sync.js";
```

Inside `createAgentSandboxBackend`, after `runShellCommand` is defined:

```ts
export function createAgentSandboxBackend(
  args: BuildHandleArgs,
  syncOverride?: {
    syncToRemote(signal?: AbortSignal): Promise<void>;
    syncFromRemote(signal?: AbortSignal): Promise<void>;
  },
): SandboxBackendHandle {
  // ... existing wrapperArgvFor / dockerEnv / runShellCommand unchanged ...

  const sync =
    syncOverride ??
    createWorkspaceSync({
      cfg,
      createParams,
      run: runShellCommand,
      wrapperArgvFor: (inPodCommand) => wrapperArgvFor(inPodCommand, false),
      wrapperEnv: buildWrapperEnv({}),
    });

  return {
    // ... existing identity fields unchanged ...

    async buildExecSpec({ command, workdir, env, usePty }): Promise<SandboxBackendExecSpec> {
      // Host stays canonical: the Pod copy is rebuilt before every exec, so a
      // failed sync must fail the exec rather than run against stale state.
      await sync.syncToRemote();
      const inPodCommand = ["/bin/sh", "-c", command];
      return {
        argv: wrapperArgvFor(inPodCommand, usePty, workdir),
        env: buildWrapperEnv(env ?? {}),
        stdinMode: "pipe-open",
        finalizeToken: { syncBack: true },
      };
    },

    async finalizeExec() {
      // rw-gated internally; runs even on failed execs — partial artifacts
      // beat silent loss.
      await sync.syncFromRemote();
    },

    runShellCommand,
    createFsBridge: ({ sandbox }) =>
      createMirrorFsBridge({
        run: runShellCommand,
        workdir: cfg.workdir,
        agentWorkdir: cfg.agentWorkdir,
        sandbox,
      }),
  };
}
```

The old `createAgentSandboxFsBridge` call and its `workdir: cfg.workdir` bridge arg disappear with the rewrite.

- [ ] **Step 4: Run the full suite**

Run: `npx vitest run && npm run build`
Expected: PASS, clean build (this is the task where the tree must compile again end-to-end).

- [ ] **Step 5: Commit**

```bash
git add src/backend.ts src/backend.test.ts
git commit -m "feat: wire mirror sync into buildExecSpec/finalizeExec and mirror bridge into the handle"
```

---

### Task 8: Documentation (README, CHANGELOG)

**Files:**
- Modify: `README.md`
- Modify: `CHANGELOG.md`

- [ ] **Step 1: README — config table rows** (append to the existing table)

```markdown
| `agentWorkdir` | `/agent-workspace` | In-pod mount point for the agent workspace (`workspaceAccess` ≠ `none`). Must not nest with `workdir`. |
| `syncExcludeDirs` | `[]` | Top-level directory names excluded from workspace sync in both directions (e.g. `["node_modules"]`). |
| `maxSyncBytes` | `536870912` | Per-directory size cap for each sync transfer; breaching it fails the exec. |
```

- [ ] **Step 2: README — workspace mirroring section** (new section after "Configuration")

```markdown
## Workspace mirroring

The host workspace is canonical; the Pod copy is disposable. Before every exec the
plugin clears the Pod workspace and re-uploads the host workspace (streamed tar over
`pods/exec`). With `workspaceAccess: "rw"`, the Pod workspace is downloaded back to
the host after each exec; `ro`/`none` never write back — which *enforces* read-only.
`none` still uploads the project workspace but exposes no agent workspace. File
tools operate on host paths directly and push each mutation into the Pod.

Writeback protections: `.git`, `hooks`, and `git-hooks` are never written back
(git-hook injection guard); symlinks are never transferred in either direction.

Requirements: `tar` must be available in the runner container **and** in the
OpenClaw host image. Transfers stream through the Kubernetes API server; size the
`maxSyncBytes` cap and `syncExcludeDirs` accordingly for large workspaces.
```

Also update the "Host wiring" WarmPool bullet: the runner container must provide `python3`, GNU coreutils, **and `tar`**.

- [ ] **Step 3: CHANGELOG entry** (top of file, matching existing entry style)

```markdown
## Unreleased

- feat: workspace mirroring (OpenShell-style). Host workspace is synced into the
  sandbox Pod before each exec and written back after (rw only), with
  `syncExcludeDirs`/`maxSyncBytes` guards, a local-first fs bridge, and git-hook/
  symlink writeback protections. New config: `agentWorkdir`, `syncExcludeDirs`,
  `maxSyncBytes`. The runner image and host now require `tar`.
```

- [ ] **Step 4: Verify and commit**

Run: `npx vitest run && npm run build`
Expected: PASS.

```bash
git add README.md CHANGELOG.md
git commit -m "docs: document workspace mirroring, new config keys, and tar requirement"
```

---

## Post-plan checks (executor)

- `npm test` green, `npm run build` clean at HEAD.
- Use superpowers:requesting-code-review before opening the PR (base: `main`, branch: `feat/workspace-mirror`).
- Known accepted limitations (documented, not bugs): no delta sync; concurrent execs on one handle are not serialized (OpenShell parity — the host serializes per session); agent workspace is push-only.
