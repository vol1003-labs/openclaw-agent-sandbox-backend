export type AgentSandboxPluginConfig = {
  namespace: string;
  warmPool: string;
  container: string;
  workdir: string;
  agentWorkdir: string;
  shutdownAfterSeconds: number;
  readyTimeoutSeconds: number;
  syncExcludeDirs: string[];
  maxSyncBytes: number;
  /** Waiting execs force-release a leaked per-sandbox exec lock after this long. */
  execLockStealSeconds: number;
};

const DEFAULTS: AgentSandboxPluginConfig = {
  namespace: "openclaw",
  warmPool: "openclaw-runner",
  container: "runner",
  workdir: "/workspace",
  agentWorkdir: "/agent-workspace",
  shutdownAfterSeconds: 86400,
  readyTimeoutSeconds: 120,
  syncExcludeDirs: [],
  maxSyncBytes: 536870912,
  execLockStealSeconds: 900,
};

const STRING_KEYS = ["namespace", "warmPool", "container", "workdir", "agentWorkdir"] as const;
const POSITIVE_INT_KEYS = [
  "shutdownAfterSeconds",
  "readyTimeoutSeconds",
  "maxSyncBytes",
  "execLockStealSeconds",
] as const;
const KNOWN_KEYS: ReadonlySet<string> = new Set<string>([
  ...STRING_KEYS,
  ...POSITIVE_INT_KEYS,
  "syncExcludeDirs",
]);

export function resolveAgentSandboxPluginConfig(raw: unknown): AgentSandboxPluginConfig {
  if (raw == null) return { ...DEFAULTS };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("agent-sandbox plugin config must be an object");
  }
  const input = raw as Record<string, unknown>;
  const unknown = Object.keys(input).filter((k) => !KNOWN_KEYS.has(k));
  if (unknown.length > 0) {
    // A typoed key silently falling back to the default surfaces much later as
    // confusing runtime behavior (wrong namespace / warm pool) — reject upfront.
    throw new Error(
      `agent-sandbox config: unknown key(s) ${unknown.map((k) => `"${k}"`).join(", ")}; ` +
        `valid keys: ${[...KNOWN_KEYS].join(", ")}`,
    );
  }
  const out: AgentSandboxPluginConfig = { ...DEFAULTS };

  for (const key of STRING_KEYS) {
    const v = input[key];
    if (v === undefined) continue;
    if (typeof v !== "string" || v.length === 0) {
      throw new Error(`agent-sandbox config: "${key}" must be a non-empty string`);
    }
    out[key] = v;
  }
  for (const key of POSITIVE_INT_KEYS) {
    const v = input[key];
    if (v === undefined) continue;
    if (typeof v !== "number" || !Number.isFinite(v) || v < 1) {
      throw new Error(`agent-sandbox config: "${key}" must be a number >= 1`);
    }
    out[key] = v;
  }

  const excl = input.syncExcludeDirs;
  if (excl !== undefined) {
    if (
      !Array.isArray(excl) ||
      excl.some((e) => typeof e !== "string" || e.length === 0 || e.includes("/"))
    ) {
      throw new Error(
        'agent-sandbox config: "syncExcludeDirs" must be an array of bare directory names (no "/")',
      );
    }
    out.syncExcludeDirs = [...(excl as string[])];
  }

  // Overlapping mount roots would make one workspace shadow the other in the Pod.
  // Trailing slashes are stripped with a scan, not `/\/+$/` — the end-anchored
  // repetition is ambiguous and quadratic on long slash runs (CodeQL ReDoS).
  const norm = (p: string) => {
    let end = p.length;
    while (end > 1 && p[end - 1] === "/") end--;
    return p.slice(0, end) || "/";
  };
  const wd = norm(out.workdir);
  const awd = norm(out.agentWorkdir);
  if (wd === awd || awd.startsWith(`${wd}/`) || wd.startsWith(`${awd}/`)) {
    throw new Error(
      `agent-sandbox config: "agentWorkdir" (${out.agentWorkdir}) must not equal or nest with "workdir" (${out.workdir})`,
    );
  }
  return out;
}
