import { copyFile, lstat, mkdir, readdir, readlink, rm } from "node:fs/promises";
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

  // Collect names that are symlinks or are targets of symlinks (preserve them)
  const preserve = new Set<string>();
  for (const name of existing) {
    const targetPath = path.join(p.targetDir, name);
    const stats = await lstat(targetPath).catch(() => null);
    if (stats?.isSymbolicLink()) {
      preserve.add(name); // Preserve the symlink itself
      try {
        const linkTarget = await readlink(targetPath);
        const resolved = path.resolve(path.dirname(targetPath), linkTarget);
        const relativeTarget = path.relative(p.targetDir, resolved);
        // Get the first component of the relative path (top-level target)
        const topLevelTarget = relativeTarget.split(path.sep)[0];
        preserve.add(topLevelTarget);
      } catch {
        // Ignore errors resolving symlinks
      }
    }
  }

  await Promise.all(
    existing
      .filter((name) => !excluded.has(name) && !preserve.has(name))
      .map(async (name) => {
        const targetPath = path.join(p.targetDir, name);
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
