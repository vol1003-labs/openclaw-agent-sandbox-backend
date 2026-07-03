import { mkdtemp as fsMkdtemp, rm as fsRm, rmdir } from "node:fs/promises";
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

const CLEAR_DIR_SCRIPT =
  'mkdir -p -- "$1" && find "$1" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +';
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
      // --no-overwrite-dir: the archive's "." entry carries the host dir's
      // mode/mtime; the pod workdir is a pre-existing mount the runner user
      // does not own, so restoring that metadata makes GNU tar exit 2
      // (Cannot utime / Cannot change mode).
      wrapperArgv: deps.wrapperArgvFor(["tar", "-C", remoteDir, "--no-overwrite-dir", "-xf", "-"]),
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
        // Drop the skills parent if it is now empty so writeback does not
        // plant an empty ".openclaw" directory in the host workspace.
        await rmdir(path.join(tmp, SKILLS_REMOTE_PARTS[0] as string)).catch(() => {});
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
