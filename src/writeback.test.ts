import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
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
