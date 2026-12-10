import { describe, expect, it } from "vitest";
import { executorGitArgs, lineEndingArgs, readCommitIdentity, sharedRunnerPrefix, slotExcludesPath, slotViewArgs } from "../../src/executor/git";
import { hardeningArgs } from "../../src/router/git-tools";
import type { GitRunner, ProcessResult } from "../../src/executor/types";

/** A user-mode runner that answers `config --includes --get <key>` from `values` (absent: exit 1) and counts its calls. */
function configRunner(values: Record<string, string>, o: { failFirst?: boolean } = {}): GitRunner & { calls: string[][] } {
  const calls: string[][] = [];
  let failed = false;
  const result = (code: number, stdout: string): ProcessResult => ({ code, signal: null, stdout, stderr: code === 0 || code === 1 ? "" : "fatal: bad config", truncated: false, durationMs: 0 });
  return {
    calls,
    async run(args) {
      calls.push([...args]);
      if (o.failFirst === true && !failed) { failed = true; return result(128, ""); }
      const value = values[args.at(-1) ?? ""];
      return value === undefined ? result(1, "") : result(0, `${value}\n`);
    },
  };
}

describe("lineEndingArgs: the user's line-ending conversion for the runner of the runtime's slot work", () => {
  it("is the -c pair of each of core.autocrlf and core.eol the user has set, in that order", async () => {
    expect(await lineEndingArgs(configRunner({ "core.autocrlf": "true", "core.eol": "lf" }), "/repo")())
      .toEqual(["-c", "core.autocrlf=true", "-c", "core.eol=lf"]);
    expect(await lineEndingArgs(configRunner({ "core.autocrlf": "input" }), "/repo")()).toEqual(["-c", "core.autocrlf=input"]);
    expect(await lineEndingArgs(configRunner({ "core.eol": "crlf" }), "/repo")()).toEqual(["-c", "core.eol=crlf"]);
  });

  it("is empty when neither is set or the value is blank", async () => {
    expect(await lineEndingArgs(configRunner({}), "/repo")()).toEqual([]);
    expect(await lineEndingArgs(configRunner({ "core.autocrlf": "  " }), "/repo")()).toEqual([]);
  });

  it("fails for a value GitOps refuses (not a plain word), for every call, and reads again on the next one", async () => {
    const git = configRunner({ "core.autocrlf": "true; rm -rf" });
    const args = lineEndingArgs(git, "/repo");
    await expect(args()).rejects.toMatchObject({ code: "E_GIT" });
    await expect(args()).rejects.toMatchObject({ code: "E_GIT" });
    expect(git.calls).toHaveLength(4);
  });

  it("reads the configuration once per runner and toplevel", async () => {
    const git = configRunner({ "core.autocrlf": "true" });
    const args = lineEndingArgs(git, "/repo");
    await args();
    await args();
    await lineEndingArgs(git, "/repo")();
    expect(git.calls.map(call => call.at(-1))).toEqual(["core.autocrlf", "core.eol"]);
  });

  it("fails closed: a failed read rejects the first caller and a caller that arrives while it is in flight, and is not kept", async () => {
    const flaky = configRunner({ "core.autocrlf": "true" }, { failFirst: true });
    const args = lineEndingArgs(flaky, "/repo");
    const [first, second] = await Promise.allSettled([args(), args()]);
    expect(first).toMatchObject({ status: "rejected", reason: { code: "E_GIT" } });
    expect(second).toMatchObject({ status: "rejected", reason: { code: "E_GIT" } });
    expect(flaky.calls).toHaveLength(2);
    expect(await args()).toEqual(["-c", "core.autocrlf=true"]);
    expect(flaky.calls).toHaveLength(4);
    expect(await args()).toEqual(["-c", "core.autocrlf=true"]);
    expect(flaky.calls).toHaveLength(4);
  });

  it("the shared runner's prefix is the hardening, what GitOps sees of a slot, then the conversion; each pair is also GitOps'", async () => {
    const git = configRunner({ "core.autocrlf": "true" });
    const prefix = await sharedRunnerPrefix(git, "/repo", "/home")();
    const view = slotViewArgs(slotExcludesPath("/home"));
    expect(prefix).toEqual([...hardeningArgs(), ...view, "-c", "core.autocrlf=true"]);
    expect(view).toEqual(["-c", "core.longpaths=true", "-c", `core.excludesFile=${slotExcludesPath("/home")}`, "-c", "submodule.recurse=false"]);
    const gitops = executorGitArgs({ hooksPath: "h", excludesFile: slotExcludesPath("/home"), conversion: { autocrlf: "true", eol: null } });
    for (let n = 0; n < view.length; n += 2) expect(gitops.join("\0")).toContain(view.slice(n, n + 2).join("\0"));
  });

  it("rejects when the conversion cannot be read, as every caller of the shared runner then fails", async () => {
    const flaky = configRunner({}, { failFirst: true });
    const prefix = sharedRunnerPrefix(flaky, "/repo", "/home");
    await expect(prefix()).rejects.toMatchObject({ code: "E_GIT" });
    expect(await prefix()).toEqual([...hardeningArgs(), ...slotViewArgs(slotExcludesPath("/home"))]);
  });

  // One snapshot for GitOps (readCommitIdentity) and the shared runner (lineEndingArgs), whichever reads first.
  it.each(["identity first", "shared runner first"] as const)("GitOps and the shared runner share one read of the configuration (%s)", async (order) => {
    const git = configRunner({ "user.name": "A", "user.email": "a@example.test", "core.autocrlf": "true", "core.eol": "lf" });
    const shared = lineEndingArgs(git, "/repo");
    const read = order === "identity first" ? await readCommitIdentity(git, "/repo") : (await shared(), await readCommitIdentity(git, "/repo"));
    const prefix = await shared();
    expect(git.calls.map(call => call.at(-1)).sort()).toEqual(["core.autocrlf", "core.eol", "user.email", "user.name"]);
    expect(prefix).toEqual(["-c", "core.autocrlf=true", "-c", "core.eol=lf"]);
    expect(executorGitArgs({ hooksPath: "h", excludesFile: "e", conversion: read.conversion }).slice(-4)).toEqual(prefix);
  });
});
