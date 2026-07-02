# Architecture — module relationships

This plugin has **two entry points that run in two separate processes**, sharing a
small set of pure leaf modules. Understanding that split is the key to the codebase.

| Process | Root | Role |
| --- | --- | --- |
| **HOST** (OpenClaw's own process) | `index.ts` | Plugin entry; registers the backend; the backend handle builds the argv/env for an exec, mirrors the workspace around it, and serves file tools |
| **in-cluster WRAPPER** (a child process OpenClaw spawns) | `src/exec-wrapper.ts` | Opens the websocket `pods/exec` into the target Pod and bridges stdio/PTY |

The HOST never talks to the Pod directly. Its `buildExecSpec` returns an argv like
`node dist/src/exec-wrapper.js --ns … -- <in-pod cmd>`; OpenClaw `spawn`s that argv,
and the spawned WRAPPER does the actual `pods/exec`. The workspace mirror rides the
same seam: `tar-transfer` spawns the WRAPPER itself with an in-pod `tar` command and
pipes the tar stream through its stdio.

## Module dependency graph

Solid arrow = runtime `import`. Dotted arrow = type-only import **or** a cross-process
runtime contract (not an import — they communicate via argv/env across the process boundary).

```mermaid
graph TD
  subgraph host["HOST process (OpenClaw)"]
    index["index.ts<br/><i>plugin entry</i>"]
    registration["registration.ts<br/><i>DI wiring</i>"]
    factory["factory.ts<br/><i>get-or-create orchestrator</i>"]
    manager["manager.ts<br/><i>describe / remove</i>"]
    backend["backend.ts<br/><i>handle: buildExecSpec · finalizeExec</i>"]
    k8s["k8s-client.ts<br/><i>SandboxK8sApi</i>"]
    lifecycle["lifecycle.ts<br/><i>claim manifest/patch</i>"]
    names["names.ts<br/><i>claim name</i>"]
    config["config.ts"]
    constants["constants.ts"]

    subgraph mirror["workspace mirror"]
      sync["sync.ts<br/><i>per-exec upload / writeback</i>"]
      fsbridge["fs-bridge.ts<br/><i>local-first mirror bridge</i>"]
      tartransfer["tar-transfer.ts<br/><i>streamed tar + size estimate</i>"]
      writeback["writeback.ts<br/><i>guarded tree replace</i>"]
      localpaths["local-paths.ts<br/><i>mounts · containment · symlink safety</i>"]
    end
  end

  subgraph wrapper["in-cluster WRAPPER process (spawned child)"]
    execwrapper["exec-wrapper.ts<br/><i>pods/exec + stdio bridge</i>"]
    inpod["inpod.ts<br/><i>compose in-pod argv</i>"]
  end

  wrapperproto["wrapper-protocol.ts<br/><i>shared bridge: EXEC_ENV_VAR · buildWrapperArgv · parseWrapperArgs</i>"]

  %% host import edges
  index --> constants
  index --> config
  index --> k8s
  index --> registration
  registration --> factory
  registration --> manager
  registration -. type .-> config
  registration -. type .-> k8s
  factory --> names
  factory --> lifecycle
  factory --> k8s
  factory --> backend
  factory -. type .-> config
  manager -. type .-> k8s
  manager -. type .-> config
  backend --> constants
  backend --> wrapperproto
  backend --> fsbridge
  backend --> sync
  backend -. "type (BuildHandleArgs)" .-> factory
  k8s --> constants
  k8s -. type .-> lifecycle
  lifecycle --> constants

  %% mirror import edges
  sync --> tartransfer
  sync --> writeback
  sync -. "type (RunInPod)" .-> fsbridge
  sync -. type .-> config
  fsbridge --> localpaths

  %% wrapper import edges
  execwrapper --> wrapperproto
  execwrapper --> inpod

  %% cross-process runtime contracts (NOT imports)
  backend -. "spawn argv + env[EXEC_ENV_VAR]" .-> execwrapper
  tartransfer -. "spawn wrapper argv; tar stream over stdio" .-> execwrapper

  classDef leaf fill:#eef,stroke:#88a;
  class config,constants,names,wrapperproto,inpod,localpaths,writeback,tartransfer leaf;
```

## Cross-process contracts (not type-checked)

The HOST produces the things the WRAPPER consumes across the process boundary.
The env-var name and the CLI flag format are both shared via a single module
(`wrapper-protocol`); the round-trip tests in `src/wrapper-protocol.test.ts` pin
that `parseWrapperArgs` is the exact inverse of `buildWrapperArgv`.

| Producer (HOST) | Medium | Consumer (WRAPPER) | Agreed shape |
| --- | --- | --- | --- |
| `backend.buildWrapperArgv` (via `wrapper-protocol`) | spawn argv | `wrapper-protocol.parseWrapperArgs` | `--ns/--pod/--container/--tty\|--no-tty/--workdir/--` |
| `backend` sets `env[EXEC_ENV_VAR]=JSON` | environment | `exec-wrapper` reads `env[EXEC_ENV_VAR]` | `EXEC_ENV_VAR` (single source in `wrapper-protocol`) ✓ |
| `backend` in-pod base argv (after `--`) | argv tail | `inpod.composeInPodArgv` | env/workdir wrapping (injection-safe) |
| `tar-transfer` spawns the wrapper with an in-pod `tar -xf -`/`tar -cf -` | spawn argv + **stdio pipes** | `exec-wrapper` bridges stdio into `pods/exec` | streamed tar payload; both processes must exit 0 |

## Module roles

| Module | Layer | Role | Internal deps | Imported by |
| --- | --- | --- | --- | --- |
| `constants` | leaf | IDs, CRD coordinates, annotations, labels | — | lifecycle, k8s-client, backend, index |
| `config` | leaf | config type + validation/defaults (incl. `agentWorkdir`, `syncExcludeDirs`, `maxSyncBytes`) | — | registration, factory, manager, sync (type), index |
| `names` | leaf | scopeKey → RFC1123-safe claim name | — | factory |
| `wrapper-protocol` | leaf (bridge) | `EXEC_ENV_VAR` + wrapper argv builder (`buildWrapperArgv`) + parser (`parseWrapperArgs`) + `WrapperArgs` type | — | backend, **exec-wrapper** |
| `inpod` | leaf (wrapper) | compose in-pod argv (env/workdir, injection-safe) | — | exec-wrapper |
| `local-paths` | leaf (mirror) | mount table, container→host path resolution (containment), symlink-traversal rejection | — | fs-bridge |
| `writeback` | leaf (mirror) | guarded tree replace: excluded top-level names untouched, symlinks never copied or overwritten | — | sync |
| `tar-transfer` | leaf (mirror) | streamed tar upload/download through a spawned process; directory size estimation | — | sync |
| `lifecycle` | mid | claim manifest/patch builders, shutdownTime, annotation read | constants | factory, k8s-client (type) |
| `k8s-client` | mid | `SandboxK8sApi` iface + in-cluster impl + error classify | constants, lifecycle (type), `@kubernetes/client-node` | index, registration, factory, manager |
| `fs-bridge` | mid (mirror) | local-first `SandboxFsBridge`: host reads/writes + per-mutation Pod push; exports `RunInPod` | local-paths, sandbox SDK (type) | backend, sync (type) |
| `sync` | mid (mirror) | per-exec workspace sync engine: size-guarded clear+upload, rw-gated staged writeback | config (type), fs-bridge (type), tar-transfer, writeback, sandbox SDK (type) | backend |
| `backend` | mid | handle: `buildExecSpec` (sync-before-exec) + `finalizeExec` (writeback) + `runShellCommand` + `createFsBridge` | constants, wrapper-protocol, fs-bridge, sync, factory (type), `node:child_process` | factory |
| `factory` | orchestrator | get-or-create / adopt / ready-wait → handle | config (type), names, lifecycle, k8s-client, backend, sandbox SDK | registration, backend (type) |
| `manager` | orchestrator | describeRuntime + removeRuntime | config (type), k8s-client (type), sandbox SDK | registration |
| `registration` | wiring | assemble `{factory, manager, resolveWorkdir}` | config (type), k8s-client (type), factory, manager, sandbox SDK | index |
| `index` | entry (host) | plugin entry, `register`, resolve wrapperPath | constants, config, k8s-client, registration, plugin-sdk, `node:url` | OpenClaw loader |
| `exec-wrapper` | entry (wrapper) | in-cluster pods/exec + stdio bridge | wrapper-protocol, inpod, `@kubernetes/client-node` | spawned by OpenClaw via backend argv, and by tar-transfer for tar streams |

## Notes

- **`factory` ↔ `backend` is a type-only cycle**: `factory` imports `backend`
  (`createAgentSandboxBackend`, runtime), `backend` imports `factory`
  (`type BuildHandleArgs`, erased at compile time). Harmless under TS/ESM.
  `sync` → `fs-bridge` (`type RunInPod`) is likewise type-only and acyclic.
- **`wrapper-protocol` is the only module spanning both process trees** — the one
  type-checked seam across the process boundary. Its round-trip tests in
  `src/wrapper-protocol.test.ts` pin that `buildWrapperArgv` and `parseWrapperArgs`
  are exact inverses (the CLI flag format contract).
- **The WRAPPER is spawned from two host paths**: by OpenClaw (exec sessions, via
  the argv `buildExecSpec` returns) and by `tar-transfer` (workspace mirror, with
  an in-pod `tar` command and the payload streamed through stdio). Both go through
  the same `buildWrapperArgv` format.
- **`@kubernetes/client-node` is imported in exactly two places** (`k8s-client`,
  `exec-wrapper`), keeping the k8s I/O surface minimal.
- Leaf modules split into two kinds: **pure** leaves (`config`, `constants`,
  `names`, `wrapper-protocol`, `inpod`, and `local-paths` up to a read-only
  `lstat`) and **I/O leaves** of the mirror layer (`tar-transfer` spawns
  processes, `writeback` mutates the filesystem) — the latter are leaves in the
  import graph but are dependency-injected via `sync`'s `io` bundle so the sync
  engine itself tests against fakes.
- The workspace directory model (host/Pod layout, scratch seeding, per-access
  flows) is documented separately in [workspace-model.md](./workspace-model.md).
