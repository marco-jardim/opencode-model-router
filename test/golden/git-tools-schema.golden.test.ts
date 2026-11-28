/**
 * Golden (3b.3, SD-3b-1, SD-3b-10): the router_git_* tool schemas. Without a `root` resolver every tool's argument keys,
 * argument descriptions and description are today's, byte for byte (v1 freeze, I9); with one, `root` is declared (the host
 * strips undeclared keys) and the description gains one fixed sentence. With the roles options of OpenCode v2 (#108 slice 3:
 * `summarizeDiffs` and `handles`), router_git_show also declares `handle`, `lines` and `side`; no description changes. In roles
 * mode (#108 slice 4, `dedupe`) diff, status, show and log also declare `force`, last, and no description changes.
 */
import { describe, expect, it } from "vitest";
import { GIT_OPERATIONS, gitTools, type GitRootResolver } from "../../src/router/git-tools";

const DESCRIPTION = (operation: string) => `Read-only git ${operation} in the session repository. No shell, helpers, arbitrary options or writes. Output is bounded to 64 KiB and 15 seconds. Paths are literal and repository-relative.`;
const SUFFIX = " Role agents may set root to inspect another repository they may read (its absolute top-level path, or its name below routing.repoParents).";

const DESCRIPTIONS: Record<string, string> = {
  router_git_status: "Read-only git status in the session repository. No shell, helpers, arbitrary options or writes. Output is bounded to 64 KiB and 15 seconds. Paths are literal and repository-relative.",
  router_git_log: "Read-only git log in the session repository. No shell, helpers, arbitrary options or writes. Output is bounded to 64 KiB and 15 seconds. Paths are literal and repository-relative.",
  router_git_diff: "Read-only git diff in the session repository. No shell, helpers, arbitrary options or writes. Output is bounded to 64 KiB and 15 seconds. Paths are literal and repository-relative.",
  router_git_show: "Read-only git show in the session repository. No shell, helpers, arbitrary options or writes. Output is bounded to 64 KiB and 15 seconds. Paths are literal and repository-relative.",
  router_git_blame: "Read-only git blame in the session repository. No shell, helpers, arbitrary options or writes. Output is bounded to 64 KiB and 15 seconds. Paths are literal and repository-relative.",
  router_git_ls_files: "Read-only git ls-files in the session repository. No shell, helpers, arbitrary options or writes. Output is bounded to 64 KiB and 15 seconds. Paths are literal and repository-relative.",
};

const KEYS: Record<string, string[]> = {
  router_git_status: ["path"],
  router_git_log: ["path", "ref", "limit"],
  router_git_diff: ["path", "ref", "mode"],
  router_git_show: ["path", "ref"],
  router_git_blame: ["path", "ref"],
  router_git_ls_files: ["path"],
};

const PATH = "Literal repository-relative path; required for blame";
const REF = "Ref or diff range, at most 200 characters; never an option";
const SHOW_REF = "One commit or annotated tag pointing to a commit; ranges require log or diff";
const ROOT = "Another repository to inspect, read-only: its absolute top-level path, or its name below routing.repoParents; path is then relative to it";
const HANDLE = "A gd_ handle from a router_git_diff summary line (role agents): shows that file version's lines instead of a commit; never combined with path, ref or root";
const LINES = "With handle: \"a\" (from line a) or \"a-b\" (lines a to b), 1-based in that side's numbering; at most 400 lines or 16 KiB per call";
const SIDE = "With handle: the side of the diff to show, new (the default) or old (the default for a deleted file)";

type Args = Record<string, { description?: string; safeParse(value: unknown): { success: boolean } }>;
type Tools = Record<string, { description: string; args: Args }>;

/** Keys, argument descriptions and the description of every tool, as the host is given them. */
function shape(tools: Tools) {
  return Object.fromEntries(Object.entries(tools).map(([name, definition]) => [name, {
    description: definition.description,
    keys: Object.keys(definition.args),
    described: Object.fromEntries(Object.entries(definition.args).map(([key, schema]) => [key, schema.description ?? null])),
  }]));
}

/** #108 slice 4: the tools that declare `force` in roles mode, and its fixed argument description. */
const FORCED = ["router_git_diff", "router_git_status", "router_git_show", "router_git_log"];
const FORCE = "Return the full answer even when it is identical to your previous identical call";

function expected(configured: boolean, deduped = false) {
  return Object.fromEntries(GIT_OPERATIONS.map(operation => {
    const name = `router_git_${operation}`;
    const forced = deduped && FORCED.includes(name);
    const keys = [...KEYS[name]!, ...(configured ? ["root"] : []), ...(forced ? ["force"] : [])];
    const described: Record<string, string | null> = { path: PATH };
    if (keys.includes("ref")) described.ref = operation === "show" ? SHOW_REF : REF;
    if (keys.includes("limit")) described.limit = null;
    if (keys.includes("mode")) described.mode = null;
    if (configured) described.root = ROOT;
    if (forced) described.force = FORCE;
    return [name, { description: `${DESCRIPTIONS[name]!}${configured ? SUFFIX : ""}`, keys, described }];
  }));
}

const resolveRoot: GitRootResolver = async () => ({ ok: false, reason: "unused" });

describe("router_git_* schema golden (3b.3)", () => {
  it("pins the tool names and today's descriptions", () => {
    expect(Object.keys(gitTools())).toEqual(Object.keys(DESCRIPTIONS));
    for (const operation of GIT_OPERATIONS) {
      expect(DESCRIPTIONS[`router_git_${operation}`]).toBe(DESCRIPTION(operation.replaceAll("_", "-")));
    }
  });

  it("without a root resolver, keys and descriptions are today's (I9, v1 freeze)", () => {
    expect(shape(gitTools() as unknown as Tools)).toEqual(expected(false));
    expect(shape(gitTools({ dispatchRepository: process.cwd() }) as unknown as Tools)).toEqual(expected(false));
    expect(shape(gitTools({ resolveWorkRoot: () => ({ role: false }) }) as unknown as Tools)).toEqual(expected(false));
    for (const definition of Object.values(gitTools() as unknown as Tools)) {
      expect(definition.args).not.toHaveProperty("root");
      expect(definition.description).not.toContain("root");
    }
  });

  it("with a root resolver, declares root last and appends the fixed sentence (SD-3b-1)", () => {
    const tools = gitTools({ resolveWorkRoot: () => ({ role: false }), resolveRoot }) as unknown as Tools;
    expect(shape(tools)).toEqual(expected(true));
    for (const definition of Object.values(tools)) {
      expect(definition.description.endsWith(SUFFIX)).toBe(true);
      expect(definition.args.root!.safeParse(undefined).success).toBe(true);
      expect(definition.args.root!.safeParse("D:\\git\\lib").success).toBe(true);
      expect(definition.args.root!.safeParse(1).success).toBe(false);
    }
  });

  it("#108 slice 3: the roles options declare handle, lines and side on router_git_show only, after root; descriptions unchanged", () => {
    const roles = gitTools({ resolveWorkRoot: () => ({ role: false }), resolveRoot, dispatchRepository: process.cwd(), summarizeDiffs: true, handles: true }) as unknown as Tools;
    const want = expected(true);
    want.router_git_show = { ...want.router_git_show!, keys: ["path", "ref", "root", "handle", "lines", "side"],
      described: { ...want.router_git_show!.described, handle: HANDLE, lines: LINES, side: SIDE } };
    expect(shape(roles)).toEqual(want);
    const args = roles.router_git_show!.args;
    expect(args.handle!.safeParse("gd_3f9a1c2b0e").success).toBe(true);
    expect(args.handle!.safeParse(undefined).success).toBe(true);
    expect(args.lines!.safeParse("10-40").success).toBe(true);
    for (const side of ["new", "old", undefined]) expect(args.side!.safeParse(side).success).toBe(true);
    expect(args.side!.safeParse("both").success).toBe(false);
    // Without a root resolver (cross-repo not configured): the same three after ref.
    const local = gitTools({ resolveWorkRoot: () => ({ role: false }), summarizeDiffs: true, handles: true }) as unknown as Tools;
    expect(Object.keys(local.router_git_show!.args)).toEqual(["path", "ref", "handle", "lines", "side"]);
    // summarizeDiffs alone (slice 1) changes no schema.
    expect(shape(gitTools({ resolveWorkRoot: () => ({ role: false }), summarizeDiffs: true }) as unknown as Tools)).toEqual(expected(false));
  });

  it("roles mode (#108 slice 4): force is declared last on diff, status, show and log only; descriptions are unchanged", () => {
    const roles = gitTools({ resolveWorkRoot: () => ({ role: false }), resolveRoot, summarizeDiffs: true, dedupe: true }) as unknown as Tools;
    expect(shape(roles)).toEqual(expected(true, true));
    // Without a root resolver (cross-repo off), force alone.
    expect(shape(gitTools({ resolveWorkRoot: () => ({ role: false }), summarizeDiffs: true, dedupe: true }) as unknown as Tools)).toEqual(expected(false, true));
    for (const [name, definition] of Object.entries(roles)) {
      if (!FORCED.includes(name)) { expect(definition.args).not.toHaveProperty("force"); continue; }
      for (const value of [undefined, true, false]) expect(definition.args.force!.safeParse(value).success).toBe(true);
      expect(definition.args.force!.safeParse("true").success).toBe(false);
    }
    // summarizeDiffs alone (slice 1) changes no schema.
    expect(shape(gitTools({ resolveWorkRoot: () => ({ role: false }), summarizeDiffs: true }) as unknown as Tools)).toEqual(expected(false));
  });

  it("#108 slices 3+4, the roles options of index.ts: router_git_show declares root, handle, lines, side and force, in that order", () => {
    const roles = gitTools({
      resolveWorkRoot: () => ({ role: false }), resolveRoot, dispatchRepository: process.cwd(), summarizeDiffs: true, handles: true, dedupe: true,
    }) as unknown as Tools;
    const want = expected(true, true);
    want.router_git_show = { ...want.router_git_show!, keys: ["path", "ref", "root", "handle", "lines", "side", "force"],
      described: { ...want.router_git_show!.described, handle: HANDLE, lines: LINES, side: SIDE } };
    expect(shape(roles)).toEqual(want);
    // Without a root resolver: the same after ref.
    const local = gitTools({ resolveWorkRoot: () => ({ role: false }), summarizeDiffs: true, handles: true, dedupe: true }) as unknown as Tools;
    expect(Object.keys(local.router_git_show!.args)).toEqual(["path", "ref", "handle", "lines", "side", "force"]);
    expect(Object.keys(local.router_git_blame!.args)).toEqual(["path", "ref"]);
  });
});
