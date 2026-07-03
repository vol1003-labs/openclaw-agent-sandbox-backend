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

/**
 * Resolve a bridge filePath to a host path within a mount. Both views are
 * accepted: container-view paths (/workspace/...) and host-view paths — the
 * gateway resolves fs tool paths against the HOST workspace dir before they
 * reach the bridge, so an absolute path under a mount's hostRoot must map too.
 */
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
  const within = (root: string): string | null => {
    const rel = path.posix.relative(root, abs);
    return rel === "" || (!rel.startsWith("..") && !path.posix.isAbsolute(rel)) ? rel : null;
  };
  const byLongestRoot = (key: (m: MirrorMount) => string) =>
    [...p.mounts].sort((a, b) => key(b).length - key(a).length);
  for (const mount of byLongestRoot((m) => m.containerRoot)) {
    const rel = within(mount.containerRoot);
    if (rel !== null) {
      return {
        hostPath: path.join(mount.hostRoot, rel),
        containerPath: abs,
        relativePath: rel,
        mount,
      };
    }
  }
  for (const mount of byLongestRoot((m) => m.hostRoot)) {
    const rel = within(mount.hostRoot);
    if (rel !== null) {
      return {
        hostPath: path.join(mount.hostRoot, rel),
        containerPath: path.posix.join(mount.containerRoot, rel),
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
