# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.4.0] - 2026-07-03

### Added

- `execLockStealSeconds` config key (default 900): how long a queued exec
  waits on the per-sandbox exec lock before force-releasing a presumed-leaked
  holder.

### Fixed

- Concurrent execs on the same sandbox no longer race the workspace sync:
  a per-sandbox exec mutex (keyed by claim name) serializes
  `buildExecSpec` → exec → `finalizeExec`, and a short sync-window lock keeps
  fs-bridge single-path pushes from racing a mid-clear/replace. File tools and
  memory search stay outside the exec mutex, so conversations remain
  responsive during long execs. A waiter blocked longer than
  `execLockStealSeconds` (new config key, default 900) force-releases the
  presumed-leaked exec lock with a loud stderr warning, so a core-side
  `finalizeExec` gap cannot wedge a sandbox until gateway restart. (#24)

## [0.3.3] - 2026-07-03

### Fixed

- Mirror fs bridge rejected every file tool call with `Sandbox path escapes
  the mirrored workspace roots`: the gateway resolves fs tool paths against
  the HOST workspace dir before they reach the bridge, but
  `resolveMirrorTarget` only accepted container-view paths.
  Host-view absolute paths within a mount's hostRoot now map to the same
  target (containment and symlink checks unchanged).

## [0.3.2] - 2026-07-03

### Fixed

- v0.3.1 was insufficient: GNU tar 1.35 still restores the archived `.`
  entry's mode onto a pre-existing pod workdir even with
  `--no-overwrite-dir` (reproduced in-pod on the runner image). The upload
  archive now enumerates top-level entries explicitly and never contains a
  `.` member; an empty source dir skips the transfer (the remote dir has
  already been cleared).

## [0.3.1] - 2026-07-03

### Fixed

- Workspace upload sync failed with `in-pod tar (extract) exited 2: Cannot
  utime / Cannot change mode` when the pod workdir is a pre-existing mount
  (e.g. an emptyDir) not owned by the runner user: the archive's `.` entry
  carries the host directory's mode/mtime and GNU tar tried to restore it.
  The in-pod extract now passes `--no-overwrite-dir` so metadata of
  pre-existing directories is left untouched. (Found live on k3s during the
  v1b memory-persistence rollout.)

## [0.3.0] - 2026-07-02

### Added

- Workspace mirroring (OpenShell-style). The host workspace is synced into the
  sandbox Pod before each exec and written back after (rw only), with
  `syncExcludeDirs`/`maxSyncBytes` guards, a local-first fs bridge, and git-hook/
  symlink writeback protections. New config: `agentWorkdir`, `syncExcludeDirs`,
  `maxSyncBytes`. The runner image and host now require `tar` (#22).

### Fixed

- Dead sandbox claims — deleted mid-wait, a broken `Sandbox` binding, or a stale
  Pod name after the claim was rebound — are now detected during the ready wait
  and fail fast with a removal remedy in the error message, instead of polling a
  Pod that will never become Ready until timeout (#17, #20).
- `readyTimeoutSeconds` now bounds the TOTAL ready wait. Previously each internal
  wait phase computed its own deadline, so the overall wait could stretch to a
  multiple of the configured timeout.
- Unknown plugin-config keys are rejected at config validation instead of being
  silently dropped, so a typo no longer falls back to defaults unnoticed (#16).
- A malformed `ExitCode` cause from the exec wrapper no longer makes the exec
  report success (exit 0); it is now treated as a wrapper failure (#15).

### Changed

- The factory no longer deletes ("rolls back") a claim it created when the ready
  wait fails, and never self-heals dead claims by delete+recreate. Orphaned claims
  are reaped by the controller's `shutdownTime` TTL; dead claims fail fast (#20).
  This removes a race where concurrent callers could delete each other's claim
  behind the shared deterministic claim name, and matches the responsibility
  model of OpenClaw's built-in backends.

## [0.2.1] - 2026-07-01

### Fixed

- `exec-wrapper` no longer masks the real failure as `"[object Object]"` for non-`Error`
  throwables. The `ws` `ErrorEvent` that `k8s.Exec.exec()` emits on a websocket handshake
  failure (e.g. an HTTP 403 on `pods/exec`) keeps its real message on non-enumerable
  `.error` / `.message`; a new `describeError()` helper unwraps those, so the fatal line now
  reads e.g. `Unexpected server response: 403` instead of `[object Object]` (#11).

### Changed

- README: the Role now grants `get` (in addition to `create`) on `pods/exec`, since the
  `@kubernetes/client-node` Exec transport is a WebSocket (an HTTP `GET` upgrade) authorized
  as `get pods/exec` — a ServiceAccount with only `create` gets a 403 on the exec handshake.

## [0.2.0]

### Added

- `createFsBridge` on the sandbox backend handle: file tools (read/write/edit/apply_patch)
  now operate inside the sandbox Pod via `pods/exec`, by reusing OpenClaw's own
  `createRemoteShellSandboxFsBridge` (the same hardened remote-shell bridge the SSH
  backend uses — mount-boundary enforcement, read-only protected skill dirs, symlink
  canonicalization, hardlink rejection). Enables `sandbox.mode:"all"` to cover both exec
  and file tools coherently. Requires `python3` + GNU coreutils in the sandbox runner.

### Changed

- Release workflow now attaches the built `.tgz` as a downloadable GitHub Release asset
  (supports `openclaw plugins install <path-to.tgz>` for npm-free/offline install).

## [0.1.0] - 2026-06-30

### Added

- Initial release of the OpenClaw `agent-sandbox` backend plugin.
- Registers as the `agent-sandbox` backend id.
- Sandbox allocation via `SandboxClaim` bound to a `WarmPool`; delete-driven,
  NotFound-idempotent cleanup with a `shutdownAfterSeconds` dead-man's-switch.
- Terminal/exec streamed over the Kubernetes `pods/exec` subresource via a
  bundled in-cluster Node wrapper (no fork, no kubectl).
- Configuration keys: `namespace`, `warmPool`, `container`, `workdir`,
  `shutdownAfterSeconds`, `readyTimeoutSeconds`.

[Unreleased]: https://github.com/vol1003-labs/openclaw-agent-sandbox-backend/compare/v0.4.0...HEAD
[0.4.0]: https://github.com/vol1003-labs/openclaw-agent-sandbox-backend/compare/v0.3.3...v0.4.0
[0.3.3]: https://github.com/vol1003-labs/openclaw-agent-sandbox-backend/compare/v0.3.2...v0.3.3
[0.3.2]: https://github.com/vol1003-labs/openclaw-agent-sandbox-backend/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/vol1003-labs/openclaw-agent-sandbox-backend/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/vol1003-labs/openclaw-agent-sandbox-backend/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/vol1003-labs/openclaw-agent-sandbox-backend/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/vol1003-labs/openclaw-agent-sandbox-backend/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/vol1003-labs/openclaw-agent-sandbox-backend/releases/tag/v0.1.0
