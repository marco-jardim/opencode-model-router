#!/usr/bin/env node
// CI, pull requests only (job `changes` of .github/workflows/test.yml): does the pull request change code? Then the
// Windows test + coverage job runs on the pull request too, and the coverage gate (scripts/coverage-merge.mjs) merges
// its input and blocks on every gate before the merge, as it does on master. Otherwise (docs and other non-code
// changes only) the Windows job is skipped, and only src/verify/exec.ts and src/executor/ are warn-only in that pull
// request's gate (the Linux-only report misses their win32 branches).
//
// Usage: git diff --name-only --no-renames -z <base> <head> | node scripts/coverage-gated-changes.ts
// Prints the code paths among the changed ones and appends `gated=true|false` to $GITHUB_OUTPUT when it is set.
//
// "Code" is any path that can turn the Windows run or the merged gate red: the gated paths read from vitest.config.ts
// (MERGED_PER_FILE_GATED, MERGED_PREFIX_GATED), the same lists scripts/coverage-merge.mjs enforces, so the trigger and
// the gate cannot drift apart; GATE_DEFINITION_FILES, the files that define the gate, the Windows run or this decision;
// and CODE_PREFIXES and CODE_FILES, the rest of the code the Windows job runs (a test-only pull request can break a
// win32 test or drop a Windows-only branch below the gate as well), except the opt-in smoke files (isOptInSmoke), which
// the Windows job never runs. Like coverage-merge.mjs it needs Node's type stripping (Node 22.18 or newer by default)
// and an installed vitest (vitest.config.ts imports vitest/config).
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { MERGED_PER_FILE_GATED, MERGED_PREFIX_GATED } from "../vitest.config.ts";

/** Files that define the merged gate, the Windows run or this decision: a change to one runs the Windows job too. */
export const GATE_DEFINITION_FILES = [
  "vitest.config.ts",
  "scripts/coverage-merge.mjs",
  "scripts/coverage-gate.ts",
  "scripts/coverage-gated-changes.ts",
  "package.json",
  "package-lock.json",
  ".github/workflows/test.yml",
] as const;

/**
 * Code directories: a change to any file under one runs the Windows job too.
 * - `src/`: the product and the coverage source (`coverage.include` of vitest.config.ts); it holds every gated path.
 * - `test/`: the suite the Windows job runs, with its helpers, setup files and fixtures (the unit tests also import
 *   `test/smoke/helpers/`, and parse the plan fixtures under `test/fixtures/`, `.md` files included), except the
 *   opt-in smoke files (OPT_IN_SMOKE_GLOB).
 * - `scripts/`: repository tools that the default suite imports or spawns (soak-analyze, routing-stats,
 *   smoke-v1-preflight, the coverage gate), so a change there can fail a test on Windows only.
 */
export const CODE_PREFIXES = ["src/", "test/", "scripts/"] as const;

/**
 * Top-level files the Windows job reads besides the gate's own: a change to one runs the Windows job too.
 * - `server.ts`, `tui.ts`: the published plugin entry points (package.json `files`), typechecked by the job and loaded
 *   by its suite (plugin-entrypoints.test.ts).
 * - `tiers.json`: the shipped configuration that src/router/config.ts loads and the config, golden and docs tests read.
 * - `tsconfig.json`: what the job's `npm run typecheck` checks, and how.
 * - `.gitattributes`: the line endings the Windows checkout gives the files it names (test/unit/__fixtures__ today),
 *   which differ from Linux's only there.
 */
export const CODE_FILES = ["server.ts", "tui.ts", "tiers.json", "tsconfig.json", ".gitattributes"] as const;

/** The opt-in real-OpenCode smoke files, as the docs and the workflow name them. */
export const OPT_IN_SMOKE_GLOB = "test/smoke/**/*.smoke.test.ts";
/** The smoke helpers: the unit tests import them, so every file under it stays code, `*.smoke.test.ts` included. */
export const SMOKE_HELPERS_PREFIX = "test/smoke/helpers/";

/**
 * Is `path` an opt-in smoke file (OPT_IN_SMOKE_GLOB outside SMOKE_HELPERS_PREFIX)? Its change does not run the Windows
 * job: the job runs only the default suite, which excludes `test/smoke/**` (vitest.config.ts), and no test it runs
 * imports one. The Linux `test` jobs still typecheck it. Every other file under `test/smoke/` (the helpers, the Bun smoke
 * script, the probes) stays code.
 */
export function isOptInSmoke(path: string): boolean {
  return path.startsWith("test/smoke/") && path.endsWith(".smoke.test.ts") && !path.startsWith(SMOKE_HELPERS_PREFIX);
}

/**
 * Repo-relative paths as git prints them ("/"-separated): exact files and directory prefixes ending in "/", and the
 * paths under a prefix that do not count after all (an exact file always counts).
 */
export interface GatedPaths {
  readonly exact: readonly string[];
  readonly prefixes: readonly string[];
  readonly excluded?: (path: string) => boolean;
}

/**
 * What runs the Windows job on a pull request and makes its merged gate block: the merged gate's exact files and
 * prefixes, GATE_DEFINITION_FILES, CODE_FILES and CODE_PREFIXES, less the opt-in smoke files. Everything else (docs/,
 * *.md outside the code directories, .github/ other than test.yml, vitest.smoke.config.ts, the opt-in smoke files, ...)
 * keeps the Linux-only run.
 */
export const MERGED_GATE_PATHS: GatedPaths = {
  exact: [...MERGED_PER_FILE_GATED, ...GATE_DEFINITION_FILES, ...CODE_FILES],
  prefixes: [...MERGED_PREFIX_GATED.map((entry) => entry.prefix), ...CODE_PREFIXES],
  excluded: isOptInSmoke,
};

/** The changed paths that `gated` covers, in input order. */
export function gatedChanges(changed: readonly string[], gated: GatedPaths = MERGED_GATE_PATHS): string[] {
  const exact = new Set(gated.exact);
  return changed.filter(
    (path) =>
      exact.has(path) ||
      (gated.prefixes.some((prefix) => path.startsWith(prefix)) && !(gated.excluded?.(path) ?? false)),
  );
}

/** `git diff --name-only` output as paths: NUL-separated with `-z` (unquoted, any name), else one path per line. */
export function parseNameList(text: string): string[] {
  return text.split(text.includes("\0") ? "\0" : /\r?\n/).filter((path) => path !== "");
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const changed = parseNameList(readFileSync(0, "utf8"));
  const hits = gatedChanges(changed);
  console.log(`${changed.length} changed paths, ${hits.length} of them code that runs the Windows job and the merged coverage gate`);
  for (const path of hits) console.log(`  ${path}`);
  const gated = hits.length > 0;
  console.log(
    gated
      ? "gated=true: the Windows job runs, and the coverage gate merges its input and blocks on every gate"
      : "gated=false: no code changed, the Windows job is skipped; src/verify/exec.ts and src/executor/ are warn-only in the coverage gate",
  );
  const output = process.env.GITHUB_OUTPUT;
  if (output) appendFileSync(output, `gated=${gated}\n`);
}
