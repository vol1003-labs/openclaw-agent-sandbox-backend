import { spawn } from "node:child_process";
import type {
  SandboxBackendCommandParams,
  SandboxBackendCommandResult,
  SandboxBackendExecSpec,
  SandboxBackendHandle,
} from "openclaw/plugin-sdk/sandbox";
import { sanitizeEnvVars } from "openclaw/plugin-sdk/sandbox";
import { BACKEND_ID } from "./constants.js";
import type { BuildHandleArgs } from "./factory.js";
import { createMirrorFsBridge, type RunInPod } from "./fs-bridge.js";
import { execLock, syncLock, withKeyedLock } from "./sandbox-locks.js";
import { createWorkspaceSync } from "./sync.js";
import { buildWrapperArgv, EXEC_ENV_VAR } from "./wrapper-protocol.js";

/** Host-side env for the spawned wrapper: sanitized host env + the in-pod env payload. */
function buildWrapperEnv(execEnv: Record<string, string>) {
  return {
    ...sanitizeEnvVars(process.env).allowed,
    [EXEC_ENV_VAR]: JSON.stringify(execEnv),
  };
}

export function buildRunShellInPodCommand(p: { script: string; args?: string[] }): string[] {
  return ["/bin/sh", "-c", p.script, "agent-sandbox", ...(p.args ?? [])];
}

export function createAgentSandboxBackend(
  args: BuildHandleArgs,
  syncOverride?: {
    syncToRemote(signal?: AbortSignal): Promise<void>;
    syncFromRemote(signal?: AbortSignal): Promise<void>;
  },
): SandboxBackendHandle {
  const { pluginConfig: cfg, claimName, podName, createParams, wrapperPath } = args;

  const wrapperArgvFor = (inPodCommand: string[], usePty: boolean, workdir?: string): string[] =>
    buildWrapperArgv({
      wrapperPath,
      namespace: cfg.namespace,
      pod: podName,
      container: cfg.container,
      usePty,
      ...(workdir ? { workdir } : {}),
      inPodCommand,
    });

  const dockerEnv = createParams.cfg.docker.env;

  const runShellCommand: RunInPod = async (
    params: SandboxBackendCommandParams,
  ): Promise<SandboxBackendCommandResult> => {
    const inPodCommand = buildRunShellInPodCommand({
      script: params.script,
      ...(params.args ? { args: params.args } : {}),
    });
    const argv = wrapperArgvFor(inPodCommand, false);
    return runBufferedWrapper(argv, params);
  };

  const sync =
    syncOverride ??
    createWorkspaceSync({
      cfg,
      createParams,
      run: runShellCommand,
      wrapperArgvFor: (inPodCommand) => wrapperArgvFor(inPodCommand, false),
      wrapperEnv: buildWrapperEnv({}),
    });

  // Sync window (issue #24): the clear/upload and download/replace phases and
  // single-path pushes never interleave on one sandbox. Pushes wait out a
  // sync window but NOT the exec body, so file tools stay responsive during
  // long execs. Always taken inside the exec mutex — fixed order, no deadlock.
  const syncToRemote = withKeyedLock(syncLock, claimName, (signal?: AbortSignal) =>
    sync.syncToRemote(signal),
  );
  const syncFromRemote = withKeyedLock(syncLock, claimName, (signal?: AbortSignal) =>
    sync.syncFromRemote(signal),
  );
  // createWorkspaceSync keeps the raw runShellCommand: its clear/du commands
  // run inside the already-held window and would self-deadlock if wrapped.
  const runShellCommandLocked = withKeyedLock(syncLock, claimName, runShellCommand);

  // Issue #24: execs on one sandbox run strictly one at a time — core's queue
  // serializes per session only, so concurrent sessions of the same agent
  // would otherwise interleave sync phases destructively. Acquired in
  // buildExecSpec, released in finalizeExec (core calls it on both completed
  // and failed paths — except the bash-tools runtime's spawn-throw and
  // wait-rejection gaps, which leak the hold; the steal below is the
  // backstop). FIFO pairing; the mutex itself keeps it length ≤ 1.
  const pendingExecReleases: Array<() => void> = [];

  const execAcquireOpts = {
    stealAfterMs: cfg.execLockStealSeconds * 1000,
    onSteal: () => {
      process.stderr.write(
        `agent-sandbox: exec lock for ${claimName} still held after ` +
          `${cfg.execLockStealSeconds}s — stealing it (presumed leaked finalizeExec; ` +
          `if that exec is in fact still running, it may now race the workspace sync)\n`,
      );
    },
  };

  return {
    id: BACKEND_ID,
    runtimeId: claimName,
    runtimeLabel: claimName,
    workdir: cfg.workdir,
    ...(dockerEnv !== undefined ? { env: dockerEnv } : {}),
    configLabel: cfg.warmPool,
    configLabelKind: "WarmPool",

    async buildExecSpec({ command, workdir, env, usePty }): Promise<SandboxBackendExecSpec> {
      const release = await execLock.acquire(claimName, execAcquireOpts);
      // Host stays canonical: the Pod copy is rebuilt before every exec, so a
      // failed sync must fail the exec rather than run against stale state.
      try {
        await syncToRemote();
      } catch (err) {
        release();
        throw err;
      }
      pendingExecReleases.push(release);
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
      try {
        await syncFromRemote();
      } catch (err) {
        // Design §6: a failed writeback must not flip a successful exec to
        // failed — surface it loudly and keep the exec status truthful.
        process.stderr.write(
          `agent-sandbox sync: writeback failed: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      } finally {
        pendingExecReleases.shift()?.();
      }
    },

    runShellCommand: runShellCommandLocked,
    createFsBridge: ({ sandbox }) =>
      createMirrorFsBridge({
        run: runShellCommandLocked,
        workdir: cfg.workdir,
        agentWorkdir: cfg.agentWorkdir,
        sandbox,
      }),
  };
}

/** Grace period after SIGTERM before escalating to SIGKILL on abort. */
const SIGKILL_GRACE_MS = 2000;

function runBufferedWrapper(
  argv: string[],
  params: SandboxBackendCommandParams,
): Promise<SandboxBackendCommandResult> {
  return new Promise((resolve, reject) => {
    const [cmd, ...rest] = argv;
    if (cmd === undefined) {
      reject(new Error("agent-sandbox runShellCommand: empty wrapper argv"));
      return;
    }
    const child = spawn(cmd, rest, {
      stdio: ["pipe", "pipe", "pipe"],
      env: buildWrapperEnv({}),
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => err.push(d));

    // Abort: SIGTERM, then escalate to SIGKILL if the process ignores it.
    const signal = params.signal;
    let killTimer: NodeJS.Timeout | undefined;
    const onAbort = () => {
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), SIGKILL_GRACE_MS);
      killTimer.unref();
    };
    const cleanup = () => {
      if (killTimer) clearTimeout(killTimer);
      signal?.removeEventListener("abort", onAbort);
    };
    if (signal?.aborted) {
      onAbort();
    } else {
      signal?.addEventListener("abort", onAbort, { once: true });
    }

    // Ignore stdin write errors (EPIPE) when the command exits without reading stdin.
    child.stdin.on("error", () => {});
    if (params.stdin !== undefined) {
      child.stdin.end(typeof params.stdin === "string" ? Buffer.from(params.stdin) : params.stdin);
    } else {
      child.stdin.end();
    }

    child.on("error", (e) => {
      cleanup();
      reject(e);
    });
    child.on("close", (code) => {
      cleanup();
      const result = { stdout: Buffer.concat(out), stderr: Buffer.concat(err), code: code ?? -1 };
      if (result.code !== 0 && !params.allowFailure) {
        reject(
          new Error(
            `agent-sandbox runShellCommand exited ${result.code}: ${result.stderr.toString().slice(0, 500)}`,
          ),
        );
        return;
      }
      resolve(result);
    });
  });
}
