# openclaw-agent-sandbox-backend

[![CI](https://github.com/vol1003-labs/openclaw-agent-sandbox-backend/actions/workflows/ci.yml/badge.svg)](https://github.com/vol1003-labs/openclaw-agent-sandbox-backend/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/openclaw-agent-sandbox-backend)](https://www.npmjs.com/package/openclaw-agent-sandbox-backend)
[![GitHub release](https://img.shields.io/github/v/release/vol1003-labs/openclaw-agent-sandbox-backend)](https://github.com/vol1003-labs/openclaw-agent-sandbox-backend/releases)
[![License: MIT](https://img.shields.io/github/license/vol1003-labs/openclaw-agent-sandbox-backend)](./LICENSE)

An OpenClaw sandbox backend plugin that runs agent terminal/exec sessions inside gVisor-isolated [Kubernetes-aigs/agent-sandbox](https://github.com/kubernetes-sigs/agent-sandbox) Pods on Kubernetes. It allocates sandboxes via `SandboxClaim` custom resources and streams terminal I/O through the Kubernetes `pods/exec` subresource — all from in-cluster, with no external tunnel required.

## Install

```bash
npm install openclaw-agent-sandbox-backend
```

The host loads the bundled plugin from `./dist/index.js` (see the `openclaw.extensions` field). Requires OpenClaw `>=2026.6.10`.

### Install without npm (GitHub Release tarball)

To install from a GitHub Release asset instead of npm, download the `.tgz` and hand it to OpenClaw:

```bash
# download the asset for the pinned tag, then hand the local tarball to OpenClaw:
openclaw plugins install ./openclaw-agent-sandbox-backend-0.2.0.tgz
```

`git:`/`github:` specs are NOT supported for this package — OpenClaw installs those with
`npm install --ignore-scripts`, and `dist/` is not committed, so the plugin would fail to
build.

## Develop

```bash
npm install && npm run build && npm test
```

## Registration

The plugin registers itself as backend id `agent-sandbox`. Configure the backend in your OpenClaw host config using that id.

## Configuration

All keys are optional; defaults are shown. Provide overrides via the plugin config in your OpenClaw host config.

| Key | Default | Description |
| --- | --- | --- |
| `namespace` | `openclaw` | Namespace the `SandboxClaim`/Pod live in. |
| `warmPool` | `openclaw-runner` | `WarmPool` the claim binds from (`spec.warmPoolRef.name`). |
| `container` | `runner` | Container to exec into within the sandbox Pod. |
| `workdir` | `/workspace` | Working directory for exec sessions. |
| `shutdownAfterSeconds` | `86400` | Sandbox hard shutdown deadline (set to now+this at factory; a zombie-sandbox safeguard). |
| `readyTimeoutSeconds` | `120` | Max wait for the bound sandbox Pod to become Ready. |
| `agentWorkdir` | `/agent-workspace` | In-pod mount point for the agent workspace (`workspaceAccess` ≠ `none`). Must not nest with `workdir`. |
| `syncExcludeDirs` | `[]` | Top-level directory names excluded from workspace sync in both directions (e.g. `["node_modules"]`). |
| `maxSyncBytes` | `536870912` | Per-directory size cap for each sync transfer; breaching it fails the exec. |
| `execLockStealSeconds` | `900` | How long a queued exec waits on the per-sandbox exec lock before force-releasing a presumed-leaked holder (logged loudly to stderr). |

Per-exec env is passed to the in-pod command via `env KEY=value` (consistent with OpenClaw's other sandbox backends); truly sensitive secrets should be mounted as files via the host Pod spec rather than passed as exec env.

## Workspace mirroring

The host workspace is canonical; the Pod copy is disposable. Before every exec the
plugin clears the Pod workspace and re-uploads the host workspace (streamed tar over
`pods/exec`). With `workspaceAccess: "rw"`, the Pod workspace is downloaded back to
the host after each exec; `ro`/`none` never write back — which *enforces* read-only.
`none` still uploads the project workspace but exposes no agent workspace. File
tools operate on host paths directly and push each mutation into the Pod.

Writeback protections: `.git`, `hooks`, and `git-hooks` are never written back
(git-hook injection guard); symlinks are never dereferenced and never written back
to the host, and existing host symlinks are never overwritten; host→pod uploads
carry symlinks as plain link entries.

Requirements: `tar` must be available in the runner container **and** in the
OpenClaw host image (GNU tar or bsdtar; their secure-by-default extraction rejects
`..` and absolute tar members — busybox tar does not guarantee this). Transfers
stream through the Kubernetes API server; size the `maxSyncBytes` cap and
`syncExcludeDirs` accordingly for large workspaces.

"Host is canonical" means the **gateway Pod's filesystem** is canonical: back the
agent workspace and `sandbox.workspaceRoot` with a persistent volume (an ordinary
RWO PVC on the gateway Pod), or a gateway restart destroys the canonical copies.

See [docs/workspace-model.md](./docs/workspace-model.md) for the full directory
model: which host/Pod directories exist, the config key that owns each, the
gateway's scratch seeding, and the per-exec update flows per `workspaceAccess`
mode.

## Host wiring

This repo ships only the plugin. The plugin talks to Kubernetes **in-cluster only**
(`loadFromCluster()`, no kubeconfig), so the OpenClaw host must run as a Pod. You provide,
in the target `namespace`:

- **agent-sandbox controller + CRDs** — [kubernetes-sigs/agent-sandbox](https://github.com/kubernetes-sigs/agent-sandbox)
  installed (`SandboxClaim`, `Sandbox`, `WarmPool`).
- **A `WarmPool`** (default `openclaw-runner`) whose Pod template has the runner container
  (default `runner`) providing `python3`, GNU coreutils (for the file-tool bridge), and `tar`
  (for workspace mirroring), and the `workdir` (default `/workspace`).
- **RBAC** binding the host's ServiceAccount to the Role below.

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: openclaw-agent-sandbox
  namespace: openclaw # match the `namespace` config
rules:
  - apiGroups: [extensions.agents.x-k8s.io]
    resources: [sandboxclaims]
    verbs: [get, create, patch, delete]
  - apiGroups: [agents.x-k8s.io]
    resources: [sandboxes]
    verbs: [get]
  - apiGroups: [""]
    resources: [pods]
    verbs: [get]
  - apiGroups: [""]
    resources: [pods/exec]
    # `get` is required: @kubernetes/client-node's Exec uses a WebSocket (an HTTP GET upgrade),
    # authorized as `get pods/exec` — not the legacy SPDY/POST `create`. A ServiceAccount with
    # only `create` gets a 403 on the exec handshake.
    verbs: [get, create]
```

## Claim lifecycle & orphaned claims

The plugin creates and adopts `SandboxClaim`s but deliberately does minimal lifecycle
management, mirroring OpenClaw's built-in sandbox backends:

- **Reaping is the controller's job.** Every claim is created with
  `spec.lifecycle.shutdownTime` = now + `shutdownAfterSeconds` (`shutdownPolicy:
  Delete`), extended on each use. The plugin never deletes claims on its own — not
  even when sandbox setup fails partway.
- **Dead claims fail fast, not self-heal.** A claim whose Pod is gone and never comes
  back (the controller does not recreate sandbox Pods) makes the backend fail with an
  error naming the claim; it is not auto-replaced.
- **Config changes can orphan claims.** Changing `namespace` leaves old claims where
  the plugin no longer looks. Changing `warmPool` is only *reported* as a config
  mismatch (`describeRuntime`); existing claims keep the pool they were created with.

Orphaned or dead claims therefore linger until their `shutdownTime` TTL fires. To
clean up immediately, remove the sandbox via OpenClaw (drives `removeRuntime`, which
deletes the claim) or run `kubectl -n <namespace> delete sandboxclaim <claim-name>`.

NetworkPolicy, quotas, and other cluster hardening are the operator's choice and out of scope.
