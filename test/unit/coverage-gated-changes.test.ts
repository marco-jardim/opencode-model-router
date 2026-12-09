// scripts/coverage-gated-changes.ts: which pull requests run the CI Windows test + coverage job, so that their coverage
// gate merges Windows and Linux coverage and blocks before the merge (the gap of PR #289: a pull request changed
// gated code, its Linux-only gate passed warn-only, and master's merged gate then failed).
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { GATE_DEFINITION_FILES, gatedChanges, MERGED_GATE_PATHS, parseNameList } from "../../scripts/coverage-gated-changes.ts";
import { MERGED_PER_FILE_GATED, MERGED_PREFIX_GATED } from "../../vitest.config.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");

describe("the paths that run the Windows job on a pull request", () => {
  it("are the merged gate of vitest.config.ts, read from it (the trigger cannot drift from the gate)", () => {
    expect(MERGED_GATE_PATHS.exact).toEqual([...MERGED_PER_FILE_GATED, ...GATE_DEFINITION_FILES]);
    expect(MERGED_GATE_PATHS.prefixes).toEqual(MERGED_PREFIX_GATED.map((entry) => entry.prefix));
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

  it("leave every other path out, also near misses of a gated path", () => {
    const other = [
      "README.md", "CHANGELOG.md", "docs/EXECUTOR.md", "src/index.ts", "src/verify/wiring.ts", "src/verify/exec.tsx",
      "src/executor", "src/executor-notes.md", "src/executors/a.ts", "test/unit/exec.test.ts", "test/unit/executor-lfs.test.ts",
      "lib/src/executor/a.ts", "scripts/coverage-merge.mjs.bak", ".github/workflows/smoke-keyless.yml", "vitest.smoke.config.ts",
    ];
    expect(gatedChanges(other)).toEqual([]);
    expect(gatedChanges([...other, "src/executor/runtime.ts", "package-lock.json"])).toEqual(["src/executor/runtime.ts", "package-lock.json"]);
    expect(gatedChanges([])).toEqual([]);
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
  it("answers gated=true and lists the gated paths of a pull request that changes the executor", () => {
    const r = runScript("gated", "README.md\0src/executor/runtime.ts\0test/unit/x.test.ts\0");
    expect(r.status).toBe(0);
    expect(r.out).toContain("3 changed paths, 1 of them in the merged Windows + Linux coverage gate");
    expect(r.out).toContain("  src/executor/runtime.ts");
    expect(r.output).toBe("gated=true\n");
  });

  it("answers gated=false for a pull request outside the gate, and for an empty change list", () => {
    const docs = runScript("docs", "README.md\0docs/EXECUTOR.md\0");
    expect(docs.status).toBe(0);
    expect(docs.out).toContain("gated=false");
    expect(docs.output).toBe("gated=false\n");
    const empty = runScript("empty", "");
    expect(empty.status).toBe(0);
    expect(empty.output).toBe("gated=false\n");
  });
});
