# Design: Workspace management via mirror sync (OpenShell-style)

Date: 2026-07-02
Base branch: `main`

## Problem

The backend ignores OpenClaw's workspace model entirely: `createParams.workspaceDir`,
`agentWorkspaceDir`, `skillsWorkspaceDir`, and `cfg.workspaceAccess` are all unused.
The Pod's `/workspace` is whatever empty directory the WarmPool template provides, so
agents run against a blank filesystem, and anything they write lives only in the Pod.

That last part is structural, not cosmetic. Comparing the built-in backends:

|               | can mount host dirs? | runtime-side FS durable?                      |
| ------------- | -------------------- | --------------------------------------------- |
| docker        | yes (bind-mount)     | irrelevant — data stays on host               |
| ssh           | no                   | yes — a persistent remote host                |
| agent-sandbox | no                   | **no — emptyDir; claim TTL defaults to 24 h** |

The ssh backend's one-time-seed model implicitly assumes the remote filesystem
outlives sessions. That assumption fails here: a seed-only port would silently lose
all sandbox writes — including long-term memory (`MEMORY.md`, `memory/*.md`, written
through the fs bridge in rw mode) — whenever the claim is reaped.

## Decision (user-approved): mirror mode only, modeled on `@openclaw/openshell-sandbox`

The OpenShell plugin (read from the published npm dist, 2026.6.11) supports two
workspace modes: `mirror` (local canonical; sync both ways around each exec) and
`remote` (remote canonical; seed once). We adopt **mirror only**:

- The host workspace is always canonical. The Pod is disposable at any moment —
  claim TTL, prune, or crash loses nothing. This matches the ephemeral-Pod reality.
- `remote` mode is not implemented: with no durable Pod filesystem, "remote
  canonical" would mean "canonical copy evaporates in 24 h" — a contradiction. No
  `mode` config key is introduced until a second mode exists.

Alternatives considered and rejected:

- **Shared RWX PVC between gateway and sandbox Pods** (docker-parity live sharing).
  Rejected for multi-agent deployments: WarmPool Pods are created from one template
  *before* claim binding, so per-session `subPath` mounts are impossible — every
  sandbox would see every session's workspace, and `workspaceAccess: ro` cannot be
  enforced per-Pod. Also adds an RWX StorageClass requirement and puts a network FS
  (plus gVisor's gofer) on the hot path of every file op.
- **Seed + selective writeback of memory paths only.** Subsumed by mirror, which is
  the same download machinery generalized, with official-plugin precedent.

### Reference mechanics (verified against OpenShell sources)

The OpenShell CLI transfers via **streamed tar over SSH** (`tar -cf -` piped into a
remote `tar -xf -` and vice versa; no compression, no delta, no buffering to disk).
The plugin layer does, per exec:

- **Before exec**: clear the remote workspace root, full upload of the local
  workspace; agent workspace likewise when `workspaceAccess !== "none"`; skills
  workspace when `rw`.
- **After exec**: full download to a temp dir, then replace local contents,
  **excluding `.git`, `hooks`, `git-hooks`** (blocks git-hook injection from the
  sandbox); symlinks are never dereferenced; writeback never copies symlinks and
  never overwrites a local symlink (uploads carry symlink entries).
- **File tools (mirror fs bridge)**: operate on the *local* workspace directly;
  each write/mkdir/remove/rename additionally pushes that single path to the remote.

Our port keeps this shape, replacing the SSH channel with the existing
`pods/exec` wrapper.

## Design

### 1. Sync engine (`src/sync.ts`, new)

Tar-over-`pods/exec`, structurally identical to OpenShell:

- `syncWorkspaceToRemote()` — before each exec: clear the Pod workspace dir
  (`find "$1" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +` via `runShellCommand`),
  then stream host-side `tar -cf -` into an exec'd `tar -xf -` (wrapper stdin).
  Repeat for the agent workspace (`workspaceAccess !== "none"` and distinct from the
  workspace) and the skills workspace (`rw` only), mirroring OpenShell's dir layout:
  the agent workspace lands at a new `agentWorkdir` config key (default
  `/agent-workspace`, validated non-overlapping with `workdir`), skills under
  `<workdir>/.openclaw/sandbox-skills`.
- `syncWorkspaceFromRemote()` — after each exec (`rw` only): exec `tar -cf -` in the
  Pod, stream stdout to a host temp dir, then replace the local workspace contents.
- Writeback protections (ported from OpenShell verbatim in behavior):
  - never write back `.git`, `hooks`, `git-hooks`;
  - symlinks are never dereferenced; writeback never copies symlinks and never
    overwrites a local symlink (uploads carry symlink entries);
  - path-containment checks on every extracted entry (reject `..` and absolute
    paths in tar entries).
- `workspaceAccess` semantics (matching docker/ssh/openshell, where the project
  workspace is always exposed and `none` gates only the *agent* workspace and
  writes): `none` → workspace uploaded, no agent workspace, no writeback;
  `ro` → workspace + agent workspace uploaded, no writeback; `rw` → bidirectional
  + skills. Withholding writeback on `none`/`ro` *enforces* read-only, which
  mounts cannot do here — and is deliberately stricter than OpenShell, whose
  mirror writeback is not gated on `workspaceAccess`.

`tar` becomes a documented requirement of both the runner image and the host Pod
image (README "Host wiring").

### 2. Streaming exec path (`src/exec-wrapper.ts`, extended)

The existing `runBufferedWrapper` buffers stdin/stdout fully in memory — unusable
for workspace-sized tar streams (OpenShell streams end-to-end; matching it is a
parity requirement, not an optimization). Add a streaming variant that spawns the
wrapper with piped stdio and connects it to a host-side `tar` child process
(`tar -cf -` for upload, `tar -xf -` for download) without intermediate buffering.
The buffered path stays for small commands (clear scripts, `du` size probes,
single-path pushes from the fs bridge).

### 3. Bandwidth guards (config, `src/config.ts`)

The data path runs through the K8s API server (WebSocket via apiserver + kubelet),
which OpenShell's direct SSH does not. Two new config keys cap the blast radius:

- `syncExcludeDirs: string[]` (default `[]` — full-fidelity parity with OpenShell;
  operators can exclude `node_modules` etc.). Applied to upload staging and to
  writeback.
- `maxSyncBytes: number` (default `536870912` = 512 MiB). Estimated before transfer
  (host side: `du`-style walk honoring excludes; Pod side: `du` via exec). On
  breach, fail the exec with a message naming the limit and both remedies
  (`syncExcludeDirs`, raising `maxSyncBytes`). Never silently partial-sync.

No delta sync (OpenShell has none either); revisit only if real usage demands it.

### 4. Mirror fs bridge (`src/fs-bridge.ts`, replaced)

Local-first, like OpenShell's mirror bridge: file tools read and write the host
workspace directly; every mutation (write/mkdir/remove/rename) additionally pushes
that single path to the Pod so exec sees it without waiting for the next full sync.
This keeps host canonical between execs — file-tool writes (including `MEMORY.md`)
survive claim loss with no writeback pending.

The current `createRemoteShellSandboxFsBridge` adapter is dropped from the handle.
Risk to resolve at planning time: whether the SDK exports OpenShell's local
path-safety helpers (`assertLocalPathSafety`, rooted opens). If not, implement the
equivalent checks locally (containment + symlink rejection on every resolved path).

### 5. Handle wiring (`src/backend.ts`)

- `buildExecSpec` grows a prepare step (ensure claim/Pod ready → `syncWorkspaceToRemote`)
  and returns a `finalizeToken`; `finalizeExec` runs `syncWorkspaceFromRemote` (rw)
  and always disposes per-exec resources. This mirrors OpenShell's
  `prepareExec`/`finalizeExec` split and requires no SDK changes
  (`SandboxBackendExecSpec.finalizeToken` already exists).
- `runShellCommand` (fs-bridge/utility path) does not trigger full syncs; the
  local-first bridge makes per-command sync unnecessary.

### 6. Error handling

- Upload failure → fail the exec (never run against a stale/empty workspace).
- Writeback failure → return the exec result but surface the error prominently
  (results were produced; losing them silently is worse than a noisy warning).
  Extraction goes to a temp dir first; the local replace happens only after a
  successful, size-checked, containment-checked extraction.
- Size breach → actionable error (see §3).

### 7. Testing

Existing style: vitest, fakes at process boundaries. Sync engine tested against a
fake exec runner and a real temp filesystem: clear-then-upload ordering, per-access
branching (none/ro/rw), exclude and size-limit behavior, writeback exclusions
(`.git`, `hooks`, `git-hooks`), symlink rejection both ways, tar-entry containment.
Wrapper streaming gets a small real-process integration test (round-trip a tree
through `tar` and the wrapper against a fake exec endpoint). fs bridge tested for
local mutation + single-path push pairing and ro enforcement.

## Non-goals

- `remote` (seed-once) mode, `mode` config key.
- Delta/incremental sync, compression.
- Shared-volume mode (may return as a separate mode if a single-tenant use case
  materializes).
- Prune/lifecycle changes — claim TTL and `removeRuntime` are unchanged; mirror
  makes Pod loss harmless rather than preventing it.
