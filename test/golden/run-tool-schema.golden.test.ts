/**
 * Golden (#108 slice 4): the router_run tool schema. Without `dedupe` its argument keys, argument descriptions and description
 * are today's, byte for byte; with it (roles mode at start) `force` is declared last and the description does not change.
 */
import { describe, expect, it } from "vitest";
import type { RunConfig } from "../../src/router/roles";
import { routerRunTool } from "../../src/router/run-tools";

const DESCRIPTION = "Run one allowlisted package.json script or configured command in this dispatch's work root and report its exit code. "
  + "No shell is spawned by the tool; arguments are accepted only when the entry declares them, each 1-200 characters of [A-Za-z0-9_./:=@+-], never a path outside the work root. "
  + "cwd must be the dispatch's work root. Output (stdout and stderr) is bounded to 64 KiB; URL credentials in it are redacted (best effort, not a secret scanner) "
  + "and credential-like environment variables are not passed to the run; agents and credential stores (ssh-agent, git credential helpers, "
  + "cloud CLI caches in the home directory) stay reachable to scripts. The run is time-limited."
  + " With summary \"failures\" (vitest npm scripts only) the answer is the test counts and the failing tests grouped by file, within 4 KiB.";
const DESCRIBED = {
  script: "Entry name: a script listed in routing.run.scripts (e.g. test, typecheck) or a routing.run.commands entry",
  args: "Arguments, only for command entries that declare them",
  cwd: "Absolute path of the dispatch's work root",
  summary: "failures: for an entry running a vitest npm script, return the counts and each failing test (first error block) instead of the raw output",
};
const FORCE = "Return the full answer even when it is identical to your previous identical call";

type Args = Record<string, { description?: string; safeParse(value: unknown): { success: boolean } }>;
type Tool = { description: string; args: Args };
const config = (): RunConfig => ({ scripts: ["test"], commands: {}, timeoutMs: 60_000 });
const runTool = (dedupe?: boolean) => routerRunTool({
  config, resolveWorkRoot: () => ({ role: false }), ...(dedupe === undefined ? {} : { dedupe }),
}) as unknown as Tool;
const shape = (definition: Tool) => ({
  description: definition.description,
  keys: Object.keys(definition.args),
  described: Object.fromEntries(Object.entries(definition.args).map(([key, schema]) => [key, schema.description ?? null])),
});

describe("router_run schema golden (#108 slice 4)", () => {
  it("without dedupe, keys and descriptions are today's", () => {
    for (const definition of [runTool(), runTool(false)]) {
      expect(shape(definition)).toEqual({ description: DESCRIPTION, keys: ["script", "args", "cwd", "summary"], described: DESCRIBED });
    }
  });

  it("with dedupe (roles mode), force is declared last with its fixed description; the description is unchanged", () => {
    const definition = runTool(true);
    expect(shape(definition)).toEqual({
      description: DESCRIPTION, keys: ["script", "args", "cwd", "summary", "force"], described: { ...DESCRIBED, force: FORCE },
    });
    for (const value of [undefined, true, false]) expect(definition.args.force!.safeParse(value).success).toBe(true);
    expect(definition.args.force!.safeParse(1).success).toBe(false);
  });
});
