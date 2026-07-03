import { type ChildProcess, spawn } from "node:child_process";
import { lstat, readdir } from "node:fs/promises";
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

/**
 * Stream `tar -cf -` of localDir into the wrapper's stdin (in-pod `tar -xf -`).
 *
 * Top-level entries are enumerated explicitly instead of archiving "." — a "."
 * member makes the in-pod tar restore the host dir's mode/mtime onto the pod
 * workdir, a pre-existing mount the runner user does not own, and exit 2
 * (even with --no-overwrite-dir; observed with GNU tar 1.35). An empty source
 * dir is a no-op: the caller has already cleared the remote dir.
 */
export async function uploadTree(p: {
  localDir: string;
  excludeTopLevel: string[];
  wrapperArgv: string[];
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}): Promise<void> {
  const excluded = new Set(p.excludeTopLevel);
  const entries = (await readdir(p.localDir)).filter((name) => !excluded.has(name));
  if (entries.length === 0) return;
  const tarArgs = ["-C", p.localDir, "-cf", "-", "--", ...entries.map((name) => `./${name}`)];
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
