import { describe, expect, it } from "vitest";
import { buildWrapperArgv, EXEC_ENV_VAR, parseWrapperArgs } from "./wrapper-protocol.js";

describe("buildWrapperArgv", () => {
  const common = {
    wrapperPath: "/p/dist/exec-wrapper.js",
    namespace: "openclaw",
    pod: "sb-1",
    container: "runner",
  };
  it("emits node + wrapper + flags + -- + inPodCommand (no-pty, no workdir)", () => {
    expect(
      buildWrapperArgv({ ...common, usePty: false, inPodCommand: ["/bin/sh", "-c", "ls"] }),
    ).toEqual([
      process.execPath,
      "/p/dist/exec-wrapper.js",
      "--ns",
      "openclaw",
      "--pod",
      "sb-1",
      "--container",
      "runner",
      "--no-tty",
      "--",
      "/bin/sh",
      "-c",
      "ls",
    ]);
  });
  it("uses --tty and includes --workdir when set", () => {
    const a = buildWrapperArgv({
      ...common,
      usePty: true,
      workdir: "/workspace",
      inPodCommand: ["echo", "hi"],
    });
    expect(a).toContain("--tty");
    expect(a.slice(a.indexOf("--workdir"), a.indexOf("--workdir") + 2)).toEqual([
      "--workdir",
      "/workspace",
    ]);
    expect(a.slice(a.indexOf("--") + 1)).toEqual(["echo", "hi"]);
  });
});

describe("EXEC_ENV_VAR", () => {
  it("is the documented passthrough var", () => {
    expect(EXEC_ENV_VAR).toBe("AGENT_SANDBOX_EXEC_ENV");
  });
});

const base = ["--ns", "openclaw", "--pod", "sb-1", "--container", "runner"];

describe("parseWrapperArgs", () => {
  it("parses flags + inPodCommand after --, defaults no-tty", () => {
    expect(parseWrapperArgs([...base, "--no-tty", "--", "/bin/sh", "-c", "ls"])).toEqual({
      ns: "openclaw",
      pod: "sb-1",
      container: "runner",
      usePty: false,
      inPodCommand: ["/bin/sh", "-c", "ls"],
    });
  });
  it("parses --tty and --workdir", () => {
    expect(parseWrapperArgs([...base, "--tty", "--workdir", "/w", "--", "bash"])).toEqual({
      ns: "openclaw",
      pod: "sb-1",
      container: "runner",
      usePty: true,
      workdir: "/w",
      inPodCommand: ["bash"],
    });
  });
  it("throws when -- is missing", () => {
    expect(() => parseWrapperArgs([...base, "--no-tty"])).toThrow(/--/);
  });
  it("throws when a required flag is missing", () => {
    expect(() => parseWrapperArgs(["--pod", "p", "--", "ls"])).toThrow(/ns|container/);
  });
});

describe("round-trip", () => {
  it("parseWrapperArgs inverts buildWrapperArgv (tty + workdir)", () => {
    const argv = buildWrapperArgv({
      wrapperPath: "/w.js",
      namespace: "ns1",
      pod: "pod1",
      container: "c1",
      usePty: true,
      workdir: "/work dir",
      inPodCommand: ["/bin/sh", "-c", "echo hi"],
    });
    // argv[0] is process.execPath, argv[1] the wrapper path; the wrapper sees the rest.
    expect(parseWrapperArgs(argv.slice(2))).toEqual({
      ns: "ns1",
      pod: "pod1",
      container: "c1",
      usePty: true,
      workdir: "/work dir",
      inPodCommand: ["/bin/sh", "-c", "echo hi"],
    });
  });

  it("parseWrapperArgs inverts buildWrapperArgv (no-tty, no workdir)", () => {
    const argv = buildWrapperArgv({
      wrapperPath: "/w.js",
      namespace: "ns1",
      pod: "pod1",
      container: "c1",
      usePty: false,
      inPodCommand: ["ls"],
    });
    expect(parseWrapperArgs(argv.slice(2))).toEqual({
      ns: "ns1",
      pod: "pod1",
      container: "c1",
      usePty: false,
      inPodCommand: ["ls"],
    });
  });
});
