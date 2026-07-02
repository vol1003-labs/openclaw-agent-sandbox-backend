# Workspace model — directories, config, and lifecycle

How the host (gateway) side and the sandbox (Pod) side directories relate, which
config key owns each of them, and how data flows between them across an exec.
Companion to the mirror-sync design spec
(`superpowers/specs/2026-07-02-workspace-mirror-design.md`); the gateway-side
behavior described here was verified against the bundled OpenClaw dist
(2026.6.10, `ensureSandboxWorkspaceLayout` / `ensureSandboxWorkspace`).

## Directory inventory

### Host side (gateway Pod filesystem) — owned by OpenClaw core

| Directory | Owning config | Contents | Created by / when |
| --- | --- | --- | --- |
| **Agent home** (`agentWorkspaceDir`) | agent's `workspace` (agents config; falls back to the default agent workspace path) | `MEMORY.md`, `memory/`, skills, `AGENTS.md`, … | gateway, at agent initialization |
| **Scratch** (`sandboxWorkspaceDir`) | `sandbox.workspaceRoot` + `sandbox.scope` — the actual dir is `workspaceRoot/<scopeKey>`; `scope: "shared"` uses `workspaceRoot` itself | Bootstrap files + synced skills only — **not** a full copy of the agent home | gateway `ensureSandboxWorkspace`, on first use of the scope |
| Materialized skills workspace (rw only) | none (auto, under OpenClaw's state dir: `skills-workspaces/<scopeKey>`) | Skills selected for the sandbox | gateway, during exec preparation |
| Temp staging dir | none (`mkdtemp` `agent-sandbox-sync-*`) | Writeback download, inspected before it touches the workspace | this plugin, per writeback; always deleted in `finally` |

Scratch seeding detail: `ensureSandboxWorkspace` creates the directory and seeds
only the bootstrap file set (`AGENTS.md`, `SOUL.md`, `TOOLS.md`, `IDENTITY.md`,
`USER.md`, `BOOTSTRAP.md`, `HEARTBEAT.md`) from the agent home — each file only
if missing (`wx` open flag) — then syncs skills into it. The scratch persists
per scope across sessions and is reused.

**Which host dir becomes `createParams.workspaceDir` (the mirrored primary
workspace) is decided by `sandbox.workspaceAccess`:**

- `rw` → the **agent home itself** (`workspaceDir === agentWorkspaceDir`)
- `ro` / `none` → the **scratch**

### Sandbox side (Pod filesystem) — owned by this plugin's config

| In-pod path | Config key (default) | Receives |
| --- | --- | --- |
| `/workspace` | `workdir` | mirror of `workspaceDir`; exec cwd |
| `/agent-workspace` | `agentWorkdir` | mirror of the agent home — effectively **ro mode only**: under `rw` the two host dirs coincide so the mounts collapse into one, and under `none` the agent mount is gated off |
| `/workspace/.openclaw/sandbox-skills` | none (fixed under `workdir`) | skills upload (rw only) |

Everything on the Pod side lives on the WarmPool template's emptyDir and is
expected to vanish with the claim (TTL `shutdownAfterSeconds`, default 24 h).
Transfer safety valves: `syncExcludeDirs` (top-level names excluded both ways)
and `maxSyncBytes` (per-directory cap; breach fails the exec).

## Lifecycle and update flows

```
[Session start]
  gateway: ensureSandboxWorkspaceLayout
    ├─ create scratch if missing (bootstrap seed, only-if-missing) + sync skills
    └─ pick workspaceDir by access (rw = agent home / ro,none = scratch)
  plugin factory: ensure SandboxClaim → wait for Pod Ready (Pod FS starts empty)

[Every exec]
  1. upload (all access modes): size check → clear Pod dir → streamed tar
     workspaceDir → /workspace; (ro only) agent home → /agent-workspace;
     (rw only) skills → /workspace/.openclaw/sandbox-skills
  2. exec runs (cwd = /workspace)
  3. writeback (rw only): du size check → download to temp staging →
     strip skills (and a now-empty .openclaw) → guarded replace into the host
     workspaceDir (never .git/hooks/git-hooks; symlinks never copied back;
     host symlinks never overwritten) → staging deleted
     — ro/none: no writeback, so in-pod shell writes evaporate at the next
       exec's clear+upload (this is what *enforces* read-only)

[Between execs (file tools)]
  rw:      local-first — write the host file directly, then push that single
           path to the Pod (nothing is lost if the Pod dies)
  ro/none: writes are rejected with an error at the fs-bridge layer

[Memory (entirely host-side; never routed through the sandbox)]
  memory search → recall-store entries under the agent home →
  dreaming (gateway cron) reads memory/*.md + the recall store →
  promotes into the agent home's MEMORY.md →
  visible in the Pod at the next exec's upload (rw/ro)

[Teardown]
  Pod/claim death → nothing is lost (host is canonical — the point of mirror)
  scratch → persists per scope on the host, reused by later sessions
  temp staging → always deleted per writeback
```

## Access-mode summary

|  | `rw` | `ro` | `none` |
| --- | --- | --- | --- |
| `/workspace` contents | agent home itself | scratch (bootstrap + skills) | scratch |
| Agent home visibility | = workspace | read-only at `/agent-workspace` | invisible |
| Writeback | yes | no | no |
| File-tool writes | host write + Pod push | rejected | rejected |
| `MEMORY.md` | agent can update; persists via local-first writes + writeback | readable, not agent-writable (host-side recall promotion still runs) | invisible (host-side promotion still runs) |

## Deviation from OpenShell (deliberate)

OpenShell's mirror mode runs its writeback regardless of `workspaceAccess`, so
under ro/none an in-pod shell can still land writes on the host-side scratch
(read-only is enforced only at the fs-bridge layer). This plugin gates writeback
on `rw`, closing that gap — recorded in the design spec as "deliberately
stricter than OpenShell".

## Durability note

"Host is canonical" precisely means "the **gateway Pod's filesystem** is
canonical". The agent home and `sandbox.workspaceRoot` must be backed by a
persistent volume (an ordinary RWO PVC on the gateway Pod suffices — this is
unrelated to the rejected shared-RWX design), or a gateway Pod restart destroys
the canonical copies themselves.
