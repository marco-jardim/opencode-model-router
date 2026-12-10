import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { planIdOf } from "../../src/executor/compile/index";
import {
  STRUCTURED_TASKS_MAX,
  STRUCTURED_TITLE_MAX,
  structuredPlan,
  type StructuredTask,
} from "../../src/executor/compile/structured";
import { ExecutorError, PLAN_ID_PATTERN, type LedgerV1 } from "../../src/executor/types";
import { compileOpts, edgeKeys, makeHarness, planPathOf, type Harness } from "../fixtures/cpx/plans/harness";

// P1b track B1: the plan compiler takes a structured task list in place of the markdown parse.

async function rejection(p: Promise<unknown>): Promise<ExecutorError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ExecutorError) return e;
    throw e;
  }
  throw new Error("expected the promise to reject");
}

function thrown(f: () => unknown): ExecutorError {
  try {
    f();
  } catch (e) {
    if (e instanceof ExecutorError) return e;
    throw e;
  }
  throw new Error("expected a throw");
}

function compileStructured(
  h: Harness,
  name: string,
  tasks: readonly StructuredTask[],
  extra: { phases?: string[]; doneBefore?: string } = {},
): ReturnType<Harness["compiler"]["compile"]> {
  return h.compiler.compile(planPathOf(name), { ...compileOpts(h, extra), structured: tasks });
}

/** Task nodes without `text` (the markdown keeps the whole item there, a structured task its title). */
function taskView(l: LedgerV1): unknown[] {
  return Object.values(l.tasks).map((t) => ({ ...t, text: "" }));
}

function edgeView(l: LedgerV1): Array<{ from: string; to: string; kind: string; confidence: string }> {
  return l.edges.map((e) => ({ from: e.from, to: e.to, kind: e.kind, confidence: e.confidence }));
}

const ACCEPTANCE = ["[acceptance]", "check: testsPass", "[/acceptance]"].join("\n");

/** Two plain `## Phase N` headings, `Writes:` lines (backticked, as `parse.ts` reads them) and graph blocks. */
const MD_GRAPH = [
  "# Plan",
  "",
  "## Phase 1",
  "",
  "```mermaid",
  "graph TD",
  "  1.1 --> 1.2",
  "```",
  "",
  "- **1.1** Add the widget",
  "  Writes: `src/widget.ts`",
  "  [acceptance]",
  "  check: testsPass",
  "  [/acceptance]",
  "- **1.2** Use the widget",
  "  Writes: `src/use.ts`, `docs/widget.md`",
  "",
  "## Phase 2",
  "",
  "```mermaid",
  "graph TD",
  "  1.2 --> 2.1",
  "```",
  "",
  "- **2.1** Ship the widget",
  "  Writes: `src/ship.ts`",
  "",
].join("\n");

/** The same plan with `Depends on:` lines in place of the graph blocks. */
const MD_DEPENDS = [
  "# Plan",
  "",
  "## Phase 1",
  "",
  "- **1.1** Add the widget",
  "  Writes: `src/widget.ts`",
  "  [acceptance]",
  "  check: testsPass",
  "  [/acceptance]",
  "- **1.2** Use the widget",
  "  Writes: `src/use.ts`, `docs/widget.md`",
  "  Depends on: 1.1",
  "",
  "## Phase 2",
  "",
  "- **2.1** Ship the widget",
  "  Writes: `src/ship.ts`",
  "  Depends on: 1.2",
  "",
].join("\n");

const TASKS: StructuredTask[] = [
  { id: "1.1", title: "Add the widget", files: ["src/widget.ts"], phase: "1", acceptance: ACCEPTANCE },
  { id: "1.2", title: "Use the widget", files: ["src/use.ts", "docs/widget.md"], phase: "1", dependsOn: ["1.1"] },
  { id: "2.1", title: "Ship the widget", files: ["src/ship.ts"], phase: "2", dependsOn: ["1.2"] },
];

describe("structured compile: equivalence with the markdown plan", () => {
  it("tasks, edges and phases match the markdown plan with Writes: lines and graph blocks", async () => {
    const h = makeHarness({ inline: { "equiv.md": MD_GRAPH } });
    const md = await h.compiler.compile(planPathOf("equiv.md"), compileOpts(h));
    const st = await compileStructured(h, "equiv.md", TASKS);
    expect(Object.keys(st.draft.tasks)).toEqual(["1.1", "1.2", "2.1"]);
    expect(taskView(st.draft)).toEqual(taskView(md.draft));
    expect(edgeView(st.draft)).toEqual(edgeView(md.draft));
    expect(edgeView(st.draft)).toEqual([
      { from: "gate:1", to: "2.1", kind: "structural", confidence: "high" },
      { from: "1.1", to: "1.2", kind: "graph", confidence: "high" },
      { from: "1.2", to: "2.1", kind: "graph", confidence: "high" },
    ]);
    expect(st.draft.phases).toEqual(md.draft.phases);
    expect(st.draft.phases.map((p) => [p.id, p.title, p.wave, p.dependsOn])).toEqual([
      ["1", "Phase 1", "1", []],
      ["2", "Phase 2", "2", ["1"]],
    ]);
    expect(st.draft.waves).toEqual(md.draft.waves);
    expect(st.draft.tasks["1.1"]?.acceptance).toBe(ACCEPTANCE);
    expect(st.draft.tasks["1.1"]?.verify).toBe("required");
    expect(st.draft.tasks["1.2"]?.footprint.writes).toEqual(["src/use.ts", "docs/widget.md"]);
    expect(st.draft.tasks["1.2"]?.footprint.confidence).toBe("explicit");
  });

  it("a markdown Depends on: line orders the same pairs, as explicit edges", async () => {
    const h = makeHarness({ inline: { "dep.md": MD_DEPENDS } });
    const md = await h.compiler.compile(planPathOf("dep.md"), compileOpts(h));
    const st = await compileStructured(h, "dep.md", TASKS);
    expect(taskView(st.draft)).toEqual(taskView(md.draft));
    expect(st.draft.phases).toEqual(md.draft.phases);
    expect(edgeKeys(st.draft)).toEqual(edgeKeys(md.draft));
    expect(md.draft.edges.filter((e) => !e.from.startsWith("gate:")).map((e) => e.kind)).toEqual(["explicit", "explicit"]);
    expect(st.draft.edges.filter((e) => !e.from.startsWith("gate:")).map((e) => e.kind)).toEqual(["graph", "graph"]);
  });

  it("classifies kinds with the parser's rule (test-only writes are tests, Orchestrator titles are manual)", async () => {
    const h = makeHarness({ inline: { "kinds.md": "# kinds\n" } });
    const r = await compileStructured(h, "kinds.md", [
      { id: "1.1", title: "Add widget checks", files: ["test/unit/widget.test.ts"] },
      { id: "1.2", title: "Tests for the widget", files: ["src/widget.ts"] },
      { id: "1.3", title: "Orchestrator: merge the release branch", files: [] },
      { id: "1.4", title: "Add the widget", files: ["src/widget2.ts"] },
    ]);
    expect(Object.values(r.draft.tasks).map((t) => [t.id, t.kind])).toEqual([
      ["1.1", "tests"],
      ["1.2", "tests"],
      ["1.3", "manual"],
      ["1.4", "task"],
    ]);
  });
});

describe("structured compile: no residue round", () => {
  const MD_UNKNOWN = [
    "# Plan", "", "## Phase 1", "",
    "- **1.1** Add the widget", "  Writes: `src/widget.ts`",
    "- **1.2** Wire the widget once 1.1 is reviewed",
    "- **1.3** Add the docs", "  Writes: `docs/widget.md`", "",
  ].join("\n");
  const UNKNOWN: StructuredTask[] = [
    { id: "1.1", title: "Add the widget", files: ["src/widget.ts"], phase: "1" },
    { id: "1.2", title: "Wire the widget once 1.1 is reviewed", phase: "1" },
    { id: "1.3", title: "Add the docs", files: ["docs/widget.md"], phase: "1" },
  ];

  it("never requests a residue, where the markdown compile of the same plan does", async () => {
    const h = makeHarness({ inline: { "unknown.md": MD_UNKNOWN } });
    const md = await h.compiler.compile(planPathOf("unknown.md"), compileOpts(h));
    expect(md.residueRequest).toBeDefined();
    expect(md.draft.status).toBe("awaiting-residue");
    const st = await compileStructured(h, "unknown.md", UNKNOWN);
    expect(st.residueRequest).toBeUndefined();
    expect("residueRequest" in st).toBe(false);
    expect(st.draft.status).toBe("awaiting-approval");
    expect(st.summary.warnings.some((w) => w.startsWith("residue-capped"))).toBe(false);
  });

  it("a task without files serializes against every editing task and is warned about", async () => {
    const h = makeHarness({ inline: { "unknown.md": MD_UNKNOWN } });
    const st = await compileStructured(h, "unknown.md", UNKNOWN);
    expect(st.draft.tasks["1.2"]?.footprint.confidence).toBe("unknown");
    expect(edgeView(st.draft)).toEqual([
      { from: "1.1", to: "1.2", kind: "conflict", confidence: "low" },
      { from: "1.2", to: "1.3", kind: "conflict", confidence: "low" },
    ]);
    expect(st.summary.warnings.filter((w) => w.includes("no files"))).toEqual([
      "structured-no-files: 1.2: no files: serialized against every editing task",
    ]);
  });

  it("files: [] declares no writes and is not serialized as unknown", async () => {
    const h = makeHarness({ inline: { "none.md": "# none\n" } });
    const st = await compileStructured(h, "none.md", [
      { id: "1.1", title: "Review the design", files: [] },
      { id: "1.2", title: "Add the widget", files: ["src/widget.ts"] },
    ]);
    expect(st.draft.tasks["1.1"]?.footprint).toMatchObject({ writes: [], confidence: "explicit" });
    expect(st.draft.edges).toEqual([]);
    expect(st.summary.warnings.some((w) => w.startsWith("structured-no-files"))).toBe(false);
  });

  it("a bare file name is repo-relative, not a basename search", async () => {
    const h = makeHarness({ inline: { "bare.md": "# bare\n" } });
    const st = await compileStructured(h, "bare.md", [{ id: "1.1", title: "Update the readme", files: ["README.md", "src\\win.ts"] }]);
    expect(st.draft.tasks["1.1"]?.footprint.writes).toEqual(["README.md", "src/win.ts"]);
    expect(st.draft.tasks["1.1"]?.footprint.confidence).toBe("explicit");
  });

  it("does not parse the plan file: an unparseable file compiles; planDigest is the file's sha256", async () => {
    const text = "# Notes\n\n```\nan unclosed fence the markdown parser refuses\n";
    const h = makeHarness({ inline: { "notes.md": text } });
    const md = await rejection(h.compiler.compile(planPathOf("notes.md"), compileOpts(h)));
    expect(md.code).toBe("E_COMPILE");
    const st = await compileStructured(h, "notes.md", [{ id: "1.1", title: "Add the widget", files: ["src/widget.ts"] }]);
    expect(st.draft.planPath).toBe(planPathOf("notes.md"));
    expect(st.draft.planDigest).toBe(createHash("sha256").update(text, "utf8").digest("hex"));
    expect(st.draft.sharedContext).toBe("");
    expect(st.draft.phases.map((p) => p.id)).toEqual(["main"]);
    expect(h.annotateCalls.at(-1)?.map((s) => s.text)).toEqual(["Add the widget"]);
  });

  it("a missing plan file is still an input error", async () => {
    const h = makeHarness();
    const e = await rejection(compileStructured(h, "no-such-plan.md", TASKS));
    expect(e.code).toBe("E_INVALID_INPUT");
    expect(e.message).toContain("plan file not found");
  });
});

describe("structured validation", () => {
  it("reports every problem in one E_COMPILE", () => {
    const raw: unknown = [
      { id: "1.1", title: "Fine", files: ["src/a.ts"] },
      { id: "bad id", title: "Whitespace in the id" },
      { id: "1.1", title: "Duplicate id" },
      { id: "1.3", title: "", dependsOn: ["1.9", "1.3"] },
      { id: "1.4", title: "two\nlines", files: ["/etc/passwd", "C:\\x\\y.ts", "../up.ts", "src/../../up.ts"] },
      { id: "1.5", title: "x".repeat(STRUCTURED_TITLE_MAX + 1), phase: "bad phase" },
      { id: "1.6", title: "Typo", depends_on: ["1.1"] },
      "not an object",
      { id: "1.QA2", title: "Reserved" },
      { id: 7, title: 8, dependsOn: "1.1", files: "src/a.ts", phase: 9, acceptance: 10 },
    ];
    const e = thrown(() => structuredPlan(raw, true));
    expect(e.code).toBe("E_COMPILE");
    const issues = (e.detail as { issues: string[] }).issues;
    expect(issues).toEqual(expect.arrayContaining([
      expect.stringMatching(/^tasks\[1\]\.id: /),
      expect.stringMatching(/^tasks\[2\]\.id: duplicate id "1\.1"/),
      expect.stringMatching(/^tasks\[3\]\.title: /),
      'tasks[3].dependsOn: unknown id "1.9"',
      expect.stringMatching(/^tasks\[3\]\.dependsOn: "1\.3" is the task itself/),
      expect.stringMatching(/^tasks\[4\]\.title: /),
      expect.stringMatching(/^tasks\[4\]\.files\[0\]: .*absolute/),
      expect.stringMatching(/^tasks\[4\]\.files\[1\]: .*drive/),
      expect.stringMatching(/^tasks\[4\]\.files\[2\]: .*\.\./),
      expect.stringMatching(/^tasks\[4\]\.files\[3\]: .*\.\./),
      expect.stringMatching(/^tasks\[5\]\.title: .*500/),
      expect.stringMatching(/^tasks\[5\]\.phase: /),
      expect.stringMatching(/^tasks\[6\]\.depends_on: unknown field/),
      expect.stringMatching(/^tasks\[7\]: must be an object/),
      expect.stringMatching(/^tasks\[8\]\.id: .*reserved/),
      expect.stringMatching(/^tasks\[9\]\.id: /),
      expect.stringMatching(/^tasks\[9\]\.title: /),
      expect.stringMatching(/^tasks\[9\]\.dependsOn: /),
      expect.stringMatching(/^tasks\[9\]\.files: /),
      expect.stringMatching(/^tasks\[9\]\.phase: /),
      expect.stringMatching(/^tasks\[9\]\.acceptance: /),
    ]));
    expect(issues.length).toBe(21);
    for (const m of issues) expect(e.message).toContain(m);
  });

  it("rejects a missing, empty or oversized list", () => {
    for (const raw of [undefined, null, {}, "tasks", []]) {
      const e = thrown(() => structuredPlan(raw, true));
      expect(e.code).toBe("E_COMPILE");
      expect(e.message).toContain("tasks: must be a non-empty array");
    }
    const many = Array.from({ length: STRUCTURED_TASKS_MAX + 1 }, (_, i) => ({ id: `1.${i + 1}`, title: `Task ${i + 1}`, files: [] }));
    expect(thrown(() => structuredPlan(many, true)).message).toContain(`at most ${STRUCTURED_TASKS_MAX}`);
    expect(() => structuredPlan(many.slice(0, STRUCTURED_TASKS_MAX), true)).not.toThrow();
  });

  it("names the dependency cycle", () => {
    const e = thrown(() => structuredPlan([
      { id: "1.1", title: "A", dependsOn: ["1.3"] },
      { id: "1.2", title: "B", dependsOn: ["1.1"] },
      { id: "1.3", title: "C", dependsOn: ["1.2"] },
      { id: "1.4", title: "D" },
    ], true));
    expect(e.code).toBe("E_COMPILE");
    expect((e.detail as { issues: string[] }).issues).toEqual(["tasks: dependency cycle 1.1 -> 1.2 -> 1.3 -> 1.1"]);
  });

  it("dedupes a repeated dependency with a warning", () => {
    const r = structuredPlan([
      { id: "1.1", title: "A" },
      { id: "1.2", title: "B", dependsOn: ["1.1", "1.1"] },
    ], true);
    expect(r.plan.graphs).toEqual([{ line: 0, edges: [{ from: "1.1", to: "1.2", line: 0, raw: "dependsOn: 1.1 -> 1.2" }] }]);
    expect(r.issues).toEqual([{ code: "structured-depends-duplicate", line: 0, message: 'tasks[1].dependsOn: "1.1" listed more than once' }]);
  });

  it("folds ids case-insensitively only when ci", () => {
    const tasks = [{ id: "A.b", title: "A" }, { id: "a.B", title: "B" }];
    expect((thrown(() => structuredPlan(tasks, true)).detail as { issues: string[] }).issues)
      .toEqual(['tasks[1].id: duplicate id "a.B" (also "A.b")']);
    expect(structuredPlan(tasks, false).plan.tasks.map((t) => t.id)).toEqual(["A.b", "a.B"]);
  });

  it("builds the parsed plan the pipeline expects", () => {
    const r = structuredPlan([
      { id: "2.1", title: "Later first", phase: "2", files: ["src\\a.ts"] },
      { id: "1.1", title: "Earlier second", phase: "1", files: [], acceptance: "check: testsPass" },
      { id: "9.1", title: "No phase" },
    ], true);
    expect(r.plan.phases.map((p) => [p.id, p.title, p.wave, p.synthetic, p.dogfood])).toEqual([
      ["2", "Phase 2", "2", false, false],
      ["1", "Phase 1", "1", false, false],
      ["main", "Phase main", "main", false, false],
    ]);
    expect(r.plan.waves.map((w) => [w.id, w.phases])).toEqual([["2", ["2"]], ["1", ["1"]], ["main", ["main"]]]);
    const [a, b, c] = r.plan.tasks;
    expect(a).toMatchObject({ id: "2.1", idSource: "explicit", phase: "2", kind: "task", text: "Later first", body: "Later first", route: null, span: { line: 0, endLine: 0 } });
    expect(a?.writesLine).toEqual({ line: 0, text: "`src/a.ts`", none: false });
    expect(b?.writesLine).toEqual({ line: 0, text: "", none: true });
    expect(b?.acceptance).toBe("[acceptance]\ncheck: testsPass\n[/acceptance]");
    expect(c?.writesLine).toBeNull();
    expect(c?.phase).toBe("main");
    expect(r.plan.ownership).toEqual([]);
    expect(r.plan.phrases).toEqual([]);
    expect(r.plan.sharedContextRaw).toBe("");
    expect(r.plan.graphs).toEqual([]);
  });

  it("compile throws the aggregated E_COMPILE before any draft", async () => {
    const h = makeHarness({ inline: { "bad.md": "# bad\n" } });
    const e = await rejection(compileStructured(h, "bad.md", [
      { id: "1.1", title: "A", dependsOn: ["1.9"] },
      { id: "1.2", title: "B", files: ["/abs.ts"] },
    ]));
    expect(e.code).toBe("E_COMPILE");
    expect(e.message).toContain('tasks[0].dependsOn: unknown id "1.9"');
    expect(e.message).toContain("tasks[1].files[0]");
    expect(h.annotateCalls).toEqual([]);
  });
});

describe("structured plan id", () => {
  it("is stable for the same input and differs from the markdown compile of the same file", async () => {
    const h = makeHarness({ inline: { "equiv.md": MD_GRAPH } });
    const md = await h.compiler.compile(planPathOf("equiv.md"), compileOpts(h));
    const a = await compileStructured(h, "equiv.md", TASKS);
    const b = await compileStructured(h, "equiv.md", TASKS.map((t) => ({ ...t })));
    const other = await compileStructured(h, "equiv.md", [...TASKS, { id: "2.2", title: "One more", files: [], phase: "2" }]);
    expect(md.draft.planId).toBe("equiv");
    expect(a.draft.planId).toBe(b.draft.planId);
    expect(a.draft.planId).not.toBe(md.draft.planId);
    expect(a.draft.planId).toMatch(/^equiv-s-[0-9a-f]{8}$/);
    expect(other.draft.planId).not.toBe(a.draft.planId);
    expect(PLAN_ID_PATTERN.test(a.draft.planId)).toBe(true);
    expect(a.draft.integration.branch).toBe(`omr/${a.draft.planId}/integration`);
  });

  it("the digest is canonical: key order and an explicit default phase do not change it", () => {
    const one = structuredPlan([{ id: "1.1", title: "A", files: ["src\\a.ts"] }], true).digest;
    const two = structuredPlan([{ files: ["src/a.ts"], title: "A", id: "1.1", phase: "main" }], true).digest;
    expect(one).toMatch(/^[0-9a-f]{64}$/);
    expect(two).toBe(one);
    expect(structuredPlan([{ id: "1.1", title: "A" }], true).digest).not.toBe(one);
  });

  it("planIdOf without a digest is unchanged; with one it stays a valid id", () => {
    const p = "D:\\fake\\plans\\twophase.md";
    expect(planIdOf(p, undefined)).toBe("twophase");
    expect(planIdOf(p, ["1.1", "1.2"], "1.2")).toBe("twophase-1-1--1-2-db-1-2");
    expect(planIdOf(p, ["1.1", "1.2"], "1.2", undefined)).toBe("twophase-1-1--1-2-db-1-2");
    const digest = "ab".repeat(32);
    expect(planIdOf(p, undefined, undefined, digest)).toBe("twophase-s-abababab");
    const long = planIdOf("D:\\x\\a-very-long-plan-file-name-for-the-cap.md", ["1.1", "1.2"], "1.2", digest);
    expect(PLAN_ID_PATTERN.test(long)).toBe(true);
    expect(long).not.toBe(planIdOf("D:\\x\\a-very-long-plan-file-name-for-the-cap.md", ["1.1", "1.2"], "1.2"));
  });
});

describe("structured selection", () => {
  it("phases selects one phase", async () => {
    const h = makeHarness({ inline: { "equiv.md": MD_GRAPH } });
    const r = await compileStructured(h, "equiv.md", TASKS, { phases: ["1"] });
    expect(r.draft.phases.map((p) => p.id)).toEqual(["1"]);
    expect(Object.keys(r.draft.tasks)).toEqual(["1.1", "1.2"]);
    expect(r.draft.planId).toMatch(/^equiv-1-s-[0-9a-f]{8}$/);
  });

  it("doneBefore marks earlier phases done and projects their edges to the gate", async () => {
    const h = makeHarness({ inline: { "equiv.md": MD_GRAPH } });
    const r = await compileStructured(h, "equiv.md", TASKS, { phases: ["2"], doneBefore: "2" });
    expect(r.draft.phases.map((p) => [p.id, p.gate])).toEqual([["1", "passed"], ["2", "pending"]]);
    expect(Object.keys(r.draft.tasks)).toEqual(["2.1"]);
    expect(edgeKeys(r.draft)).toEqual(["gate:1>2.1"]);
    expect(r.draft.planId).toMatch(/^equiv-2-db-2-s-[0-9a-f]{8}$/);
  });

  it("an edge from a phase that is neither selected nor earlier is refused", async () => {
    const h = makeHarness({ inline: { "equiv.md": MD_GRAPH } });
    const e = await rejection(compileStructured(h, "equiv.md", TASKS, { phases: ["2"] }));
    expect(e.code).toBe("E_INVALID_INPUT");
    expect(e.message).toContain("comes from phase 1");
  });

  it("an unknown phase is refused as before", async () => {
    const h = makeHarness({ inline: { "equiv.md": MD_GRAPH } });
    expect((await rejection(compileStructured(h, "equiv.md", TASKS, { phases: ["9"] }))).message).toContain("unknown phase 9");
  });
});

describe("structured compile: review findings (m6, nits)", () => {
  const mentions = (warnings: readonly string[]): string[] => warnings.filter((w) => w.startsWith("structured-unordered-mention"));

  it("m6a: a task that mentions a concurrent task of its phase without dependsOn is a warning, not a residue", async () => {
    const h = makeHarness({ inline: { "mention.md": "# mention\n" } });
    const st = await compileStructured(h, "mention.md", [
      { id: "1.1", title: "Add the widget", files: ["src/widget.ts"], phase: "1" },
      { id: "1.2", title: "update after 1.1", files: ["docs/widget.md"], phase: "1" },
    ]);
    expect(st.draft.edges).toEqual([]);
    expect(st.draft.status).toBe("awaiting-approval");
    expect("residueRequest" in st).toBe(false);
    expect(mentions(st.summary.warnings)).toEqual([
      "structured-unordered-mention: 1.2 mentions 1.1 but does not depend on it; add dependsOn if it must wait",
    ]);
  });

  it("m6a: no mention warning once dependsOn orders the pair, or across phases", async () => {
    const h = makeHarness({ inline: { "mention.md": "# mention\n" } });
    const ordered = await compileStructured(h, "mention.md", [
      { id: "1.1", title: "Add the widget", files: ["src/widget.ts"], phase: "1" },
      { id: "1.2", title: "update after 1.1", files: ["docs/widget.md"], phase: "1", dependsOn: ["1.1"] },
    ]);
    expect(mentions(ordered.summary.warnings)).toEqual([]);
    const phased = await compileStructured(h, "mention.md", [
      { id: "1.1", title: "Add the widget", files: ["src/widget.ts"], phase: "1" },
      { id: "2.1", title: "update after 1.1", files: ["docs/widget.md"], phase: "2" },
    ]);
    expect(mentions(phased.summary.warnings)).toEqual([]);
  });

  it("m6b: files: [] on a writing kind is warned about; on a manual kind it is not", async () => {
    const h = makeHarness({ inline: { "empty.md": "# empty\n" } });
    const st = await compileStructured(h, "empty.md", [
      { id: "1.1", title: "Add the widget", files: [] },
      { id: "1.2", title: "Tests for the widget", files: [] },
      { id: "1.3", title: "Orchestrator: merge the release branch", files: [] },
      { id: "1.4", title: "Planned human action: sign the release", files: [] },
      { id: "1.5", title: "Add the docs", files: ["docs/widget.md"] },
    ]);
    expect(Object.values(st.draft.tasks).map((t) => [t.id, t.kind])).toEqual([
      ["1.1", "task"], ["1.2", "tests"], ["1.3", "manual"], ["1.4", "manual"], ["1.5", "task"],
    ]);
    expect(st.summary.warnings.filter((w) => w.startsWith("structured-files-empty"))).toEqual([
      "structured-files-empty: 1.1 declares no files; if it edits anything it will surface as an integration conflict",
      "structured-files-empty: 1.2 declares no files; if it edits anything it will surface as an integration conflict",
    ]);
  });

  it("reserves a bare .QA suffix in any case", () => {
    const e = thrown(() => structuredPlan([
      { id: "1.QA", title: "Upper" },
      { id: "1.qa", title: "Lower" },
      { id: "1.QAX", title: "Not reserved" },
    ], false));
    expect(e.code).toBe("E_COMPILE");
    expect((e.detail as { issues: string[] }).issues).toEqual([
      'tasks[0].id: "1.QA" is reserved for the QA loop',
      'tasks[1].id: "1.qa" is reserved for the QA loop',
    ]);
  });

  it("./ and \\ spell the same path: one plan id and one write set", async () => {
    const h = makeHarness({ inline: { "dot.md": "# dot\n" } });
    const forms = [
      ["src/a.ts", "README.md"],
      ["./src/a.ts", "./README.md"],
      [".\\src\\a.ts", ".\\README.md"],
      ["src\\a.ts", "././README.md"],
    ];
    const runs = [];
    for (const files of forms) runs.push(await compileStructured(h, "dot.md", [{ id: "1.1", title: "Edit a", files }]));
    expect(new Set(runs.map((r) => r.draft.planId)).size).toBe(1);
    for (const r of runs) expect(r.draft.tasks["1.1"]?.footprint.writes).toEqual(["src/a.ts", "README.md"]);
    const digests = forms.map((files) => structuredPlan([{ id: "1.1", title: "Edit a", files }], true).digest);
    expect(new Set(digests).size).toBe(1);
    const root = thrown(() => structuredPlan([{ id: "1.1", title: "Root", files: ["./", ".\\", "."] }], true));
    expect((root.detail as { issues: string[] }).issues).toEqual([
      'tasks[0].files[0]: "./" names the repository root',
      'tasks[0].files[1]: ".\\\\" names the repository root',
      'tasks[0].files[2]: "." names the repository root',
    ]);
  });

  it("caps acceptance, files, dependsOn and path length in the one aggregated E_COMPILE", () => {
    const ids = Array.from({ length: 201 }, (_, i) => `1.${i + 1}`);
    const base = ids.map((id) => ({ id, title: `Task ${id}`, files: [] }));
    const e = thrown(() => structuredPlan([
      ...base,
      { id: "2.1", title: "Long acceptance", acceptance: "x".repeat(8001) },
      { id: "2.2", title: "Many files", files: Array.from({ length: 201 }, (_, i) => `src/f${i}.ts`) },
      { id: "2.3", title: "Many deps", dependsOn: ids },
      { id: "2.4", title: "Long path", files: [`src/${"a".repeat(400)}.ts`] },
      { id: "2.5", title: "" },
    ], true));
    expect(e.code).toBe("E_COMPILE");
    expect((e.detail as { issues: string[] }).issues).toEqual([
      "tasks[201].acceptance: 8001 characters; at most 8000",
      "tasks[202].files: 201 entries; at most 200",
      "tasks[203].dependsOn: 201 entries; at most 200",
      "tasks[204].files[0]: 407 characters; at most 400",
      "tasks[205].title: must not be empty",
    ]);
    expect(e.message).toContain("structured plan rejected (5 problems)");

    // At each cap the input is accepted.
    expect(() => structuredPlan([
      ...base.slice(0, 200),
      { id: "2.1", title: "Long acceptance", acceptance: `check: testsPass\n${"x".repeat(8000 - "check: testsPass\n".length)}` },
      { id: "2.2", title: "Many files", files: Array.from({ length: 200 }, (_, i) => `src/f${i}.ts`) },
      { id: "2.3", title: "Many deps", dependsOn: ids.slice(0, 200) },
      { id: "2.4", title: "Long path", files: [`src/${"a".repeat(393)}.ts`] },
    ], true)).not.toThrow();
  });
});

describe("structured compile: second review (bounded output, path normalization)", () => {
  const NOT_TASK_ID = "is not a task id (up to 64 letters, digits, '.', '_' or '-'; not only digits)";
  const issuesOf = (e: ExecutorError): string[] => (e.detail as { issues: string[] }).issues;

  it("a huge invalid input gives a bounded E_COMPILE: 50 problems, then the exact remainder", () => {
    const files = Array.from({ length: 200 }, () => `/${"a".repeat(399)}`);
    const tasks = Array.from({ length: STRUCTURED_TASKS_MAX }, (_, i) => ({ id: `1.${i + 1}`, title: `Task ${i + 1}`, files }));
    const e = thrown(() => structuredPlan(tasks, true));
    expect(e.code).toBe("E_COMPILE");
    const issues = issuesOf(e);
    expect(issues).toHaveLength(51);
    const shown = `"/${"a".repeat(78)}…"`;
    expect(issues[0]).toBe(`tasks[0].files[0]: ${shown} is absolute; use a repo-relative path`);
    expect(issues[49]).toBe(`tasks[0].files[49]: ${shown} is absolute; use a repo-relative path`);
    expect(issues[50]).toBe("… and 99950 more problems");
    expect(e.message.startsWith("structured plan rejected (100000 problems): ")).toBe(true);
    expect(e.message.endsWith("; … and 99950 more problems")).toBe(true);
    expect(e.message.length).toBeLessThan(10_000);
  });

  it("lists exactly 50 problems without a remainder, and 51 with a singular one", () => {
    const bad = (n: number): unknown => [{ id: "1.1", title: "A", files: Array.from({ length: n }, (_, i) => `/f${i}`) }];
    const fifty = thrown(() => structuredPlan(bad(50), true));
    expect(issuesOf(fifty)).toHaveLength(50);
    expect(fifty.message).not.toContain("more problem");
    const fiftyOne = thrown(() => structuredPlan(bad(51), true));
    expect(issuesOf(fiftyOne)).toHaveLength(51);
    expect(issuesOf(fiftyOne)[50]).toBe("… and 1 more problem");
    expect(fiftyOne.message).toContain("structured plan rejected (51 problems): ");
  });

  it("caps the warnings the same way", () => {
    const r = structuredPlan([
      { id: "1.1", title: "A", files: ["src/a.ts"] },
      { id: "1.2", title: "B", files: ["src/b.ts"], dependsOn: Array.from({ length: 200 }, () => "1.1") },
    ], true);
    expect(r.issues).toHaveLength(51);
    expect(r.issues[0]).toEqual({ code: "structured-depends-duplicate", line: 0, message: 'tasks[1].dependsOn: "1.1" listed more than once' });
    expect(r.issues[50]).toEqual({ code: "structured-warnings-capped", line: 0, message: "… and 149 more warnings" });
    expect(r.plan.graphs).toEqual([{ line: 0, edges: [{ from: "1.1", to: "1.2", line: 0, raw: "dependsOn: 1.1 -> 1.2" }] }]);
  });

  it("a malformed dependsOn entry is one problem, its value truncated", () => {
    const e = thrown(() => structuredPlan([
      { id: "1.1", title: "A" },
      { id: "1.2", title: "B", dependsOn: ["x".repeat(1000), "bad id", "1.1"] },
    ], true));
    expect(issuesOf(e)).toEqual([
      `tasks[1].dependsOn[0]: "${"x".repeat(79)}…" ${NOT_TASK_ID}`,
      `tasks[1].dependsOn[1]: "bad id" ${NOT_TASK_ID}`,
    ]);
    // A reference to a malformed id that a task defines is reported once, at the id.
    const ref = thrown(() => structuredPlan([
      { id: "bad id", title: "A" },
      { id: "1.2", title: "B", dependsOn: ["bad id"] },
    ], true));
    expect(issuesOf(ref)).toEqual([
      'tasks[0].id: "bad id" must be 1-200 characters without whitespace, path separators or wildcards',
    ]);
  });

  it("truncates every echoed value to 80 characters, never inside a surrogate pair", () => {
    const e = thrown(() => structuredPlan([
      { id: "y".repeat(1000), title: "A", phase: "p".repeat(1000), ["k".repeat(1000)]: 1 },
      { id: "\u{1F600}".repeat(100), title: "B" },
    ], true));
    expect(issuesOf(e)).toEqual([
      `tasks[0].${"k".repeat(79)}…: unknown field (known: id, title, dependsOn, files, phase, acceptance)`,
      `tasks[0].id: "${"y".repeat(79)}…" must be 1-200 characters without whitespace, path separators or wildcards`,
      `tasks[0].phase: "${"p".repeat(79)}…" is not a phase id (up to 40 letters, digits, '.', '_' or '-')`,
      `tasks[1].id: "${"\u{1F600}".repeat(39)}…" ${NOT_TASK_ID}`,
    ]);
  });

  it("every spelling of a path gives one plan id and one write set", async () => {
    const h = makeHarness({ inline: { "spell.md": "# spell\n" } });
    const forms = ["src/a.ts", "./src/a.ts", "src//a.ts", "src/./a.ts", "src\\a.ts", ".//src/.//a.ts", "src\\\\.\\a.ts"];
    const runs = [];
    for (const f of forms) runs.push(await compileStructured(h, "spell.md", [{ id: "1.1", title: "Edit a", files: [f] }]));
    expect(new Set(runs.map((r) => r.draft.planId)).size).toBe(1);
    for (const r of runs) {
      expect(r.draft.tasks["1.1"]?.footprint.writes).toEqual(["src/a.ts"]);
      expect(r.draft.tasks["1.1"]?.footprint.confidence).toBe("explicit");
    }
    const all = structuredPlan([{ id: "1.1", title: "Edit a", files: forms }], true);
    expect(all.plan.tasks[0]?.writesLine?.text).toBe("`src/a.ts`");
    // An already-normalized path keeps its canonical JSON, so its digest and plan id do not move.
    const canonical = JSON.stringify([{ acceptance: null, dependsOn: [], files: ["src/a.ts"], id: "1.1", phase: "main", title: "Edit a" }]);
    expect(all.digest).toBe(createHash("sha256").update(canonical, "utf8").digest("hex"));
  });

  it("a trailing / is dropped: a tracked directory expands like a markdown Writes: directory", async () => {
    const md = ["# Plan", "", "## Phase 1", "", "- **1.1** Edit the dir", "  Writes: `src/dir/`", ""].join("\n");
    const h = makeHarness({ inline: { "dir.md": md }, view: { files: ["src/dir/one.ts", "src/dir/two.ts", "README.md"] } });
    const mdRun = await h.compiler.compile(planPathOf("dir.md"), compileOpts(h));
    const mdWrites = mdRun.draft.tasks["1.1"]?.footprint.writes;
    expect(mdWrites).toEqual(expect.arrayContaining(["src/dir/one.ts", "src/dir/two.ts"]));
    const runs = [];
    for (const f of ["src/dir/", "src/dir", "src/dir//", "./src/dir/.", "src\\dir\\"]) {
      runs.push(await compileStructured(h, "dir.md", [{ id: "1.1", title: "Edit the dir", files: [f], phase: "1" }]));
    }
    expect(new Set(runs.map((r) => r.draft.planId)).size).toBe(1);
    for (const r of runs) {
      expect(r.draft.tasks["1.1"]?.footprint.writes).toEqual(mdWrites);
      expect(r.draft.tasks["1.1"]?.footprint.confidence).toBe(mdRun.draft.tasks["1.1"]?.footprint.confidence);
    }
    // An untracked directory: the path itself is the write, and it overlaps every path below it.
    const fresh = await compileStructured(h, "dir.md", [
      { id: "1.1", title: "Create the new dir", files: ["src/newdir/"], phase: "1" },
      { id: "1.2", title: "Add a file below it", files: ["src/newdir/x.ts"], phase: "1" },
    ]);
    expect(fresh.draft.tasks["1.1"]?.footprint.writes).toEqual(["src/newdir"]);
    expect(edgeView(fresh.draft)).toEqual([{ from: "1.1", to: "1.2", kind: "conflict", confidence: expect.any(String) }]);
  });

  it("keeps refusing .., an absolute path and the repository root after normalization", () => {
    const e = thrown(() => structuredPlan([{ id: "1.1", title: "A", files: ["src//../a.ts", "//src/a.ts", ".//", "src/./.."] }], true));
    expect(issuesOf(e)).toEqual([
      'tasks[0].files[0]: "src//../a.ts" contains a ".." segment',
      'tasks[0].files[1]: "//src/a.ts" is absolute; use a repo-relative path',
      'tasks[0].files[2]: ".//" names the repository root',
      'tasks[0].files[3]: "src/./.." contains a ".." segment',
    ]);
  });
});

describe("compile warnings that grow with the task count are capped per kind", () => {
  const ofKind = (warnings: readonly string[], code: string): string[] => warnings.filter((w) => w.startsWith(`${code}:`) || w.startsWith(`${code} L`));
  const mdTasks = (n: number, body: (i: number) => string[]): string => {
    const lines = ["# Plan", "", "## Phase 1", ""];
    for (let i = 1; i <= n; i++) lines.push(`- **1.${i}** Edit item ${i}`, ...body(i));
    return `${lines.join("\n")}\n`;
  };

  it("unverified-task: 50 kept, then one exact remainder entry (markdown and structured)", async () => {
    const h = makeHarness({ inline: { "cap.md": mdTasks(60, (i) => [`  Writes: \`src/f${i}.ts\``]) } });
    const md = await h.compiler.compile(planPathOf("cap.md"), compileOpts(h));
    const shown = ofKind(md.summary.warnings, "unverified-task");
    expect(shown).toHaveLength(51);
    expect(shown[0]).toBe("unverified-task L5: task 1.1 has no acceptance block or detection; it will not be verified");
    expect(shown.slice(0, 50).every((w) => w.includes("has no acceptance block"))).toBe(true);
    expect(shown[50]).toBe("unverified-task: … and 10 more");

    const st = await compileStructured(h, "cap.md", Array.from({ length: 51 }, (_, i) => ({ id: `s${i + 1}`, title: `Edit item ${i + 1}`, files: [`src/s${i + 1}.ts`] })));
    const one = ofKind(st.summary.warnings, "unverified-task");
    expect(one).toHaveLength(51);
    expect(one[50]).toBe("unverified-task: … and 1 more");
  });

  it("exactly 50 of a kind get no remainder entry", async () => {
    const h = makeHarness({ inline: { "cap.md": mdTasks(50, (i) => [`  Writes: \`src/f${i}.ts\``]) } });
    const md = await h.compiler.compile(planPathOf("cap.md"), compileOpts(h));
    const shown = ofKind(md.summary.warnings, "unverified-task");
    expect(shown).toHaveLength(50);
    expect(shown.some((w) => w.includes("more"))).toBe(false);
  });

  it("path-ignored: 50 kept, then one exact remainder entry; other warnings stay as they were", async () => {
    const h = makeHarness({ inline: { "cap.md": mdTasks(60, (i) => [`  Writes: \`src/f${i}.ts\`, \`../outside/o${i}.ts\``, "  [acceptance]", "  check: testsPass", "  [/acceptance]"]) } });
    const md = await h.compiler.compile(planPathOf("cap.md"), compileOpts(h));
    const shown = ofKind(md.summary.warnings, "path-ignored");
    expect(shown).toHaveLength(51);
    expect(shown[50]).toBe("path-ignored: … and 10 more");
    expect(ofKind(md.summary.warnings, "unverified-task")).toEqual([]);
    const rest = md.summary.warnings.filter((w) => !w.startsWith("path-ignored"));
    const uncapped = makeHarness({ inline: { "cap.md": mdTasks(3, (i) => [`  Writes: \`src/f${i}.ts\`, \`../outside/o${i}.ts\``, "  [acceptance]", "  check: testsPass", "  [/acceptance]"]) } });
    const small = await uncapped.compiler.compile(planPathOf("cap.md"), compileOpts(uncapped));
    expect(ofKind(small.summary.warnings, "path-ignored")).toHaveLength(3);
    expect(rest.every((w) => !w.includes("… and"))).toBe(true);
  });
});

describe("structured compile: one warning cap for the whole structured list", () => {
  const structuredOnly = (warnings: readonly string[]): string[] => warnings.filter((w) => w.startsWith("structured-"));
  const ids = Array.from({ length: 60 }, (_, i) => `t${String(i + 1).padStart(2, "0")}`);

  it("60 tasks of one phase that mention each other without dependsOn: 50 warnings and the exact remainder", async () => {
    const h = makeHarness({ inline: { "cap.md": "# cap\n" } });
    // Every title names every id; t01-t05 declare `files: []` (structured.ts warns), the rest one new file each, so no
    // edge orders any pair: 5 structured-files-empty + 60*59/2 = 1770 structured-unordered-mention = 1775 warnings.
    const title = `Edit after ${ids.join(" ")}`;
    const st = await compileStructured(h, "cap.md", ids.map((id, i) => ({ id, title, files: i < 5 ? [] : [`src/${id}.ts`] })));
    expect(st.draft.edges).toEqual([]);
    const shown = structuredOnly(st.summary.warnings);
    expect(shown).toHaveLength(51);
    expect(shown.filter((w) => w.startsWith("structured-files-empty"))).toHaveLength(5);
    expect(shown.filter((w) => w.startsWith("structured-unordered-mention"))).toHaveLength(45);
    expect(shown[5]).toBe("structured-unordered-mention: t02 mentions t01 but does not depend on it; add dependsOn if it must wait");
    expect(shown[50]).toBe("structured-warnings-capped: … and 1725 more warnings");
    expect(shown.filter((w) => w.startsWith("structured-warnings-capped"))).toHaveLength(1);
  });

  it("structured-no-files goes through the same cap", async () => {
    const h = makeHarness({ inline: { "cap.md": "# cap\n" } });
    const st = await compileStructured(h, "cap.md", ids.map((id) => ({ id, title: "Edit the widget" })));
    const shown = structuredOnly(st.summary.warnings);
    expect(shown).toHaveLength(51);
    expect(shown.slice(0, 50).every((w) => w.startsWith("structured-no-files: "))).toBe(true);
    expect(shown[50]).toBe("structured-warnings-capped: … and 10 more warnings");
  });

  it("a markdown plan never gets a structured cap entry", async () => {
    const h = makeHarness({ inline: { "equiv.md": MD_GRAPH } });
    const md = await h.compiler.compile(planPathOf("equiv.md"), compileOpts(h));
    expect(structuredOnly(md.summary.warnings)).toEqual([]);
  });
});
