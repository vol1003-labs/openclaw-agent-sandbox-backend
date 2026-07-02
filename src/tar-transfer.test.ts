import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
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
