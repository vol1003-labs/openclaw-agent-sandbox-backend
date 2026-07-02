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
      const type: SandboxFsStat["type"] = s.isFile()
        ? "file"
        : s.isDirectory()
          ? "directory"
          : "other";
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
