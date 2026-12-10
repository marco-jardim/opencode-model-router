import { describe, expect, it } from "vitest";
import { lineEndingArgs } from "../../src/executor/git";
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

  it("gives no conversion for a value that is not a plain word (GitOps refuses it), and reads again on the next call", async () => {
    const git = configRunner({ "core.autocrlf": "true; rm -rf" });
    const args = lineEndingArgs(git, "/repo");
    expect(await args()).toEqual([]);
    expect(await args()).toEqual([]);
    expect(git.calls).toHaveLength(4);
  });

  it("reads the configuration once per resolver, and does not keep a failed read", async () => {
    const git = configRunner({ "core.autocrlf": "true" });
    const args = lineEndingArgs(git, "/repo");
    await args();
    await args();
    expect(git.calls).toHaveLength(2); // core.autocrlf and core.eol, once

    const flaky = configRunner({ "core.autocrlf": "true" }, { failFirst: true });
    const again = lineEndingArgs(flaky, "/repo");
    expect(await again()).toEqual([]);
    expect(await again()).toEqual(["-c", "core.autocrlf=true"]);
  });
});
