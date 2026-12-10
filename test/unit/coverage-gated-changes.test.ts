// scripts/coverage-gated-changes.ts: which pull requests run the CI Windows test + coverage job, so that their coverage
// gate merges Windows and Linux coverage and blocks before the merge (the gap of PR #289: a pull request changed
// gated code, its Linux-only gate passed warn-only, and master's merged gate then failed; a test-only or other code
// change outside the gated paths could do the same, so every code change runs it). The opt-in smoke files are not
// code here: the Windows job never runs them.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  CODE_FILES, CODE_PREFIXES, GATE_DEFINITION_FILES, gatedChanges, isOptInSmoke, MERGED_GATE_PATHS, OPT_IN_SMOKE_GLOB,
  parseNameList, SMOKE_HELPERS_PREFIX,
} from "../../scripts/coverage-gated-changes.ts";
import config, { MERGED_PER_FILE_GATED, MERGED_PREFIX_GATED } from "../../vitest.config.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");

/** Every path whose change runs the Windows job, as the docs and the workflow must list it (a file under a listed prefix is covered by it). */
const LISTED_TRIGGERS = [
  ...CODE_PREFIXES,
  ...CODE_FILES,
  ...GATE_DEFINITION_FILES.filter((rel) => !CODE_PREFIXES.some((prefix) => rel.startsWith(prefix))),
];
/** The exception to CODE_PREFIXES the docs and the workflow must name: the opt-in smoke files, less the helpers. */
const LISTED_EXCEPTION = [OPT_IN_SMOKE_GLOB, SMOKE_HELPERS_PREFIX];

/** Every file under test/smoke/ on disk, repo-relative and "/"-separated as git prints it. */
const SMOKE_FILES = readdirSync(join(ROOT, "test/smoke"), { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => relative(ROOT, join(entry.parentPath, entry.name)).replace(/\\/g, "/"));

describe("the paths that run the Windows job on a pull request", () => {
  it("are the merged gate of vitest.config.ts, read from it (the trigger cannot drift from the gate), and the code", () => {
    expect(MERGED_GATE_PATHS.exact).toEqual([...MERGED_PER_FILE_GATED, ...GATE_DEFINITION_FILES, ...CODE_FILES]);
    expect(MERGED_GATE_PATHS.prefixes).toEqual([...MERGED_PREFIX_GATED.map((entry) => entry.prefix), ...CODE_PREFIXES]);
    expect(MERGED_GATE_PATHS.excluded).toBe(isOptInSmoke);
    for (const rel of MERGED_PER_FILE_GATED) expect(gatedChanges([rel]), rel).toEqual([rel]);
    for (const { prefix } of MERGED_PREFIX_GATED) {
      expect(gatedChanges([`${prefix}a-new-module.ts`])).toEqual([`${prefix}a-new-module.ts`]);
      expect(gatedChanges([`${prefix}nested/dir/b.ts`])).toEqual([`${prefix}nested/dir/b.ts`]);
    }
  });

  it("include the files that define the gate, the Windows run and this decision, which all exist", () => {
    expect(GATE_DEFINITION_FILES).toEqual([
      "vitest.config.ts",
      "scripts/coverage-merge.mjs",
      "scripts/coverage-gate.ts",
      "scripts/coverage-gated-changes.ts",
      "package.json",
      "package-lock.json",
      ".github/workflows/test.yml",
    ]);
    for (const rel of GATE_DEFINITION_FILES) {
      expect(existsSync(join(ROOT, rel)), rel).toBe(true);
      expect(gatedChanges([rel]), rel).toEqual([rel]);
    }
    for (const rel of MERGED_PER_FILE_GATED) expect(existsSync(join(ROOT, rel)), rel).toBe(true);
  });

  it("include every file under src/, test/ and scripts/ but the opt-in smoke files, and the top-level code files, which all exist", () => {
    expect(CODE_PREFIXES).toEqual(["src/", "test/", "scripts/"]);
    expect(CODE_FILES).toEqual(["server.ts", "tui.ts", "tiers.json", "tsconfig.json", ".gitattributes"]);
    for (const prefix of CODE_PREFIXES) expect(statSync(join(ROOT, prefix)).isDirectory(), prefix).toBe(true);
    for (const rel of CODE_FILES) {
      expect(existsSync(join(ROOT, rel)), rel).toBe(true);
      expect(gatedChanges([rel]), rel).toEqual([rel]);
    }
    const code = [
      // src/: ungated modules, any extension, any depth, also a bare "src/executor" file and a non-gated sibling.
      "src/index.ts", "src/verify/wiring.ts", "src/verify/exec.tsx", "src/executor", "src/executor-notes.md", "src/executors/a.ts",
      "src/tui/opentui-solid.d.ts", "src/a/b/c/d.ts",
      // test/: a test-only pull request (#294), helpers, setup, smoke helpers the unit tests import, fixtures (.md and .json too).
      "test/unit/exec.test.ts", "test/unit/executor-runtime.test.ts", "test/helpers/owned-process.ts", "test/setup/home-guard.ts",
      "test/smoke/helpers/cpx-idle-oracle.ts", "test/fixtures/cpx/plans/critical-path-execution-plan.md",
      "test/unit/__fixtures__/ladder-v2.0.0-golden.json", "test/golden/__snapshots__/banners.golden.test.ts.snap",
      // test/smoke/: everything but an opt-in smoke file: helpers (a smoke-named one too), the Bun script, probes, and
      // near misses of the smoke glob (outside test/smoke/, another suffix, the bare suffix's directory).
      "test/smoke/helpers/scripted-provider.test.ts", "test/smoke/helpers/x.smoke.test.ts", "test/smoke/helpers/a/b.smoke.test.ts",
      "test/smoke/bun-runtime.smoke.ts", "test/smoke/probe/probe-plugin.js", "test/smoke/a.smoke.test.tsx",
      "test/smoke/a.smoke.test.ts.snap", "test/smoke/a.test.ts", "test/smoke/.smoke.test.ts/a.ts", "test/unit/a.smoke.test.ts",
      "test/smoke.smoke.test.ts", "test/smoke-helpers/a.smoke.test.ts",
      // scripts/: tools the suite imports or spawns, and any other file there.
      "scripts/soak-analyze.mjs", "scripts/routing-stats.ts", "scripts/coverage-merge.mjs.bak",
    ];
    expect(gatedChanges(code)).toEqual(code);
  });

  it("leave every non-code path out, also near misses of a code path", () => {
    const other = [
      // Docs, also with a code directory's name inside them.
      "README.md", "CHANGELOG.md", "AGENTS.md", "CONTRIBUTING.md", "SECURITY.md", "LICENSE", "docs/EXECUTOR.md", "docs/src/x.md",
      "docs/test/x.ts", "docs/scripts/x.mjs", "docs/qa/cost-aware-routing/clean-install.mjs", "docs/adr/0009-opencode-v1-sunset.md",
      // Near misses of a code directory: not at the root, another name, or the bare name.
      "lib/src/executor/a.ts", "examples/src/a.ts", "source/a.ts", "srcs/a.ts", "tests/a.test.ts", "testing/a.ts", "scripts-old/a.ts",
      "src", "test", "scripts",
      // Near misses of a code file.
      "docs/server.ts", "server.ts.bak", "tui.tsx", "tiers.example.json", "tsconfig.build.json", "docs/.gitattributes",
      // .github/ other than test.yml, other config.
      ".github/workflows/smoke-keyless.yml", ".github/workflows/smoke.yml", ".github/workflows/test.yml.bak", ".github/dependabot.yml",
      ".github/PULL_REQUEST_TEMPLATE.md", ".github/ISSUE_TEMPLATE/bug-report.yml", ".gitignore", "vitest.smoke.config.ts",
      // The opt-in smoke files, at any depth below test/smoke/ outside its helpers.
      "test/smoke/registration.smoke.test.ts", "test/smoke/cpx-e2e.smoke.test.ts", "test/smoke/probe/x.smoke.test.ts",
      "test/smoke/a/helpers/b.smoke.test.ts",
    ];
    expect(gatedChanges(other)).toEqual([]);
    expect(gatedChanges([...other, "test/unit/exec.test.ts", "package-lock.json"])).toEqual(["test/unit/exec.test.ts", "package-lock.json"]);
    expect(gatedChanges([])).toEqual([]);
  });

  it("leave out the opt-in smoke files on disk, which the Windows job's default suite excludes, and keep the rest of test/smoke/", () => {
    expect(OPT_IN_SMOKE_GLOB).toBe("test/smoke/**/*.smoke.test.ts");
    expect(SMOKE_HELPERS_PREFIX).toBe("test/smoke/helpers/");
    // The Windows job runs `npx vitest run` with vitest.config.ts: both of its projects exclude test/smoke/**.
    const projects = (config.test?.projects ?? []) as { test?: { name?: string; exclude?: string[] } }[];
    expect(projects.map((project) => project.test?.name)).toEqual(["default", "exec-serial"]);
    for (const project of projects) expect(project.test?.exclude, project.test?.name).toContain("test/smoke/**");
    const smokes = SMOKE_FILES.filter((rel) => rel.endsWith(".smoke.test.ts") && !rel.startsWith(SMOKE_HELPERS_PREFIX));
    const rest = SMOKE_FILES.filter((rel) => !smokes.includes(rel));
    expect(smokes.length).toBeGreaterThan(10);
    expect(rest).toEqual(expect.arrayContaining(["test/smoke/helpers/routing-host.ts", "test/smoke/bun-runtime.smoke.ts"]));
    for (const rel of smokes) expect(isOptInSmoke(rel), rel).toBe(true);
    for (const rel of rest) expect(isOptInSmoke(rel), rel).toBe(false);
    expect(gatedChanges(smokes)).toEqual([]);
    expect(gatedChanges(rest)).toEqual(rest);
    // An exact gated path always counts; an exclusion applies to the prefixes only.
    expect(gatedChanges(["test/smoke/x.smoke.test.ts"], { exact: ["test/smoke/x.smoke.test.ts"], prefixes: [], excluded: isOptInSmoke }))
      .toEqual(["test/smoke/x.smoke.test.ts"]);
    expect(gatedChanges(["test/smoke/x.smoke.test.ts"], { exact: [], prefixes: ["test/"] })).toEqual(["test/smoke/x.smoke.test.ts"]);
    // No other file under test/ imports an opt-in smoke file, so a change to one cannot reach the Windows run.
    const importers = readdirSync(join(ROOT, "test"), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.[cm]?[jt]sx?$/.test(entry.name))
      .map((entry) => relative(ROOT, join(entry.parentPath, entry.name)).replace(/\\/g, "/"))
      .filter((rel) => !rel.includes("/node_modules/") && !isOptInSmoke(rel) && /(?:from|import\()\s*["'][^"']*\.smoke\.test(?:\.[cm]?[jt]s)?["']/.test(read(rel)));
    expect(importers).toEqual([]);
  });

  it("are listed in CONTRIBUTING.md and docs/EXECUTOR.md points there", () => {
    const contributing = read("CONTRIBUTING.md").replace(/\s+/g, " ");
    for (const rel of [...LISTED_TRIGGERS, ...LISTED_EXCEPTION]) expect(contributing, rel).toContain(`\`${rel}\``);
    const executor = read("docs/EXECUTOR.md");
    expect(executor).toContain("[CONTRIBUTING.md](../CONTRIBUTING.md#setup)");
    expect(executor.replace(/\s+/g, " ")).toContain(`except the opt-in smoke files (\`${OPT_IN_SMOKE_GLOB}\`)`);
  });

  it("parse git's NUL-separated -z list (names unquoted) and a line list", () => {
    expect(parseNameList("src/executor/a b.ts\0README.md\0src/executor/ä.ts\0")).toEqual(["src/executor/a b.ts", "README.md", "src/executor/ä.ts"]);
    expect(parseNameList("README.md\r\nsrc/verify/exec.ts\n\n")).toEqual(["README.md", "src/verify/exec.ts"]);
    expect(parseNameList("")).toEqual([]);
  });
});

describe(".github/workflows/test.yml wiring", () => {
  const workflow = read(".github/workflows/test.yml");
  const jobs = workflow.slice(workflow.indexOf("\njobs:\n"));
  const jobIds = [...jobs.matchAll(/^ {2}([A-Za-z_][\w-]*):\s*$/gm)].map((m) => m[1]);

  it("names only jobs of the workflow in every needs", () => {
    expect(jobIds).toEqual(expect.arrayContaining(["changes", "windows", "coverage", "coverage-merge"]));
    const needs = [...jobs.matchAll(/^ {4}needs:\s*(.+)$/gm)].flatMap((m) => m[1]!.replace(/[[\]]/g, "").split(",").map((s) => s.trim()));
    expect(needs.length).toBeGreaterThan(0);
    for (const id of needs) expect(jobIds, id).toContain(id);
  });

  it("decides on pull requests with this script, runs Windows on its answer, and fails the gate without Windows input", () => {
    expect(workflow).toContain("node scripts/coverage-gated-changes.ts < ");
    expect(workflow).toContain("git diff --name-only --no-renames -z 'HEAD^1' HEAD");
    expect(workflow).toContain("gated: ${{ steps.gated.outputs.gated }}");
    expect(workflow).toContain("if: ${{ !cancelled() && (github.event_name != 'pull_request' || needs.changes.outputs.gated == 'true') }}");
    expect(workflow).toContain("needs: [changes, coverage, windows]");
    expect(workflow).toMatch(/elif \[ "\$GATED" = true \]; then\n\s+echo "::error::[^\n]+"\n\s+exit 1/);
    expect(workflow).not.toContain("if: github.event_name != 'pull_request'\n");
  });

  it("lists every trigger in the warning of a pull request without code changes", () => {
    const warning = workflow.split("\n").find((line) => line.includes("::warning::") && line.includes("changes no code"));
    expect(warning).toBeDefined();
    for (const rel of [...LISTED_TRIGGERS, ...LISTED_EXCEPTION]) expect(warning, rel).toContain(rel);
  });
});

// The script as CI runs it: plain node (types stripped), the changed paths on stdin, the answer in $GITHUB_OUTPUT.
const [nodeMajor = 0, nodeMinor = 0] = process.versions.node.split(".").map(Number);
// `--experimental-strip-types` exists from Node 22.6 (default-on from 22.18 / 23.6, where the flag is still accepted).
const canStrip = nodeMajor > 22 || (nodeMajor === 22 && nodeMinor >= 6);
const WORK = mkdtempSync(join(tmpdir(), "omr-gated-"));
afterAll(() => rmSync(WORK, { recursive: true, force: true }));

function runScript(name: string, stdin: string) {
  const output = join(WORK, `${name}.out`);
  const r = spawnSync(process.execPath, ["--experimental-strip-types", "scripts/coverage-gated-changes.ts"], {
    cwd: ROOT, encoding: "utf8", input: stdin, env: { ...process.env, GITHUB_OUTPUT: output },
  });
  return { status: r.status, out: `${r.stdout}\n${r.stderr}`, output: existsSync(output) ? readFileSync(output, "utf8") : "" };
}

describe.skipIf(!canStrip)("scripts/coverage-gated-changes.ts on stdin", () => {
  it("answers gated=true and lists the code paths of a pull request that changes the executor and a test", () => {
    const r = runScript("gated", "README.md\0src/executor/runtime.ts\0test/unit/x.test.ts\0");
    expect(r.status).toBe(0);
    expect(r.out).toContain("3 changed paths, 2 of them code that runs the Windows job and the merged coverage gate");
    expect(r.out).toContain("  src/executor/runtime.ts");
    expect(r.out).toContain("  test/unit/x.test.ts");
    expect(r.output).toBe("gated=true\n");
  });

  it("answers gated=true for a test-only pull request", () => {
    const r = runScript("tests", "test/unit/executor-runtime.test.ts\0");
    expect(r.status).toBe(0);
    expect(r.out).toContain("1 changed paths, 1 of them code");
    expect(r.output).toBe("gated=true\n");
  });

  it("answers gated=false for a pull request without code changes, and for an empty change list", () => {
    const docs = runScript("docs", "README.md\0docs/EXECUTOR.md\0docs/src/x.md\0.github/workflows/smoke.yml\0");
    expect(docs.status).toBe(0);
    expect(docs.out).toContain("4 changed paths, 0 of them code");
    expect(docs.out).toContain("gated=false: no code changed");
    expect(docs.output).toBe("gated=false\n");
    const empty = runScript("empty", "");
    expect(empty.status).toBe(0);
    expect(empty.output).toBe("gated=false\n");
  });

  it("answers gated=false for a pull request that changes only opt-in smoke files, and gated=true with a smoke helper", () => {
    const smokes = runScript("smokes", "test/smoke/roles.smoke.test.ts\0test/smoke/cpx-e2e.smoke.test.ts\0docs/ROLES.md\0");
    expect(smokes.status).toBe(0);
    expect(smokes.out).toContain("3 changed paths, 0 of them code");
    expect(smokes.output).toBe("gated=false\n");
    const helper = runScript("helper", "test/smoke/roles.smoke.test.ts\0test/smoke/helpers/routing-host.ts\0");
    expect(helper.status).toBe(0);
    expect(helper.out).toContain("2 changed paths, 1 of them code");
    expect(helper.out).toContain("  test/smoke/helpers/routing-host.ts");
    expect(helper.out).not.toContain("  test/smoke/roles.smoke.test.ts");
    expect(helper.output).toBe("gated=true\n");
  });
});
