#!/usr/bin/env node
// CI, pull requests only (job `changes` of .github/workflows/test.yml): does the pull request change code that the
// merged Windows + Linux coverage gate enforces? Then the Windows test + coverage job runs on the pull request too,
// and the coverage gate (scripts/coverage-merge.mjs) merges its input and blocks on every gate before the merge, as
// it does on master. Otherwise the Windows job is skipped, and only src/verify/exec.ts and src/executor/ are
// warn-only in that pull request's gate (the Linux-only report misses their win32 branches).
//
// Usage: git diff --name-only --no-renames -z <base> <head> | node scripts/coverage-gated-changes.ts
// Prints the gated paths among the changed ones and appends `gated=true|false` to $GITHUB_OUTPUT when it is set.
//
// The gated paths are read from vitest.config.ts (MERGED_PER_FILE_GATED, MERGED_PREFIX_GATED), the same lists
// scripts/coverage-merge.mjs enforces, so the trigger and the gate cannot drift apart. GATE_DEFINITION_FILES adds the
// files that define the gate, the Windows run or this decision. Like coverage-merge.mjs it needs Node's type
// stripping (Node 22.18 or newer by default) and an installed vitest (vitest.config.ts imports vitest/config).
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

/** Repo-relative paths as git prints them ("/"-separated): exact files and directory prefixes ending in "/". */
export interface GatedPaths {
  readonly exact: readonly string[];
  readonly prefixes: readonly string[];
}

/** What runs the Windows job on a pull request: the merged gate's exact files and prefixes, and GATE_DEFINITION_FILES. */
export const MERGED_GATE_PATHS: GatedPaths = {
  exact: [...MERGED_PER_FILE_GATED, ...GATE_DEFINITION_FILES],
  prefixes: MERGED_PREFIX_GATED.map((entry) => entry.prefix),
};

/** The changed paths that `gated` covers, in input order. */
export function gatedChanges(changed: readonly string[], gated: GatedPaths = MERGED_GATE_PATHS): string[] {
  const exact = new Set(gated.exact);
  return changed.filter((path) => exact.has(path) || gated.prefixes.some((prefix) => path.startsWith(prefix)));
}

/** `git diff --name-only` output as paths: NUL-separated with `-z` (unquoted, any name), else one path per line. */
export function parseNameList(text: string): string[] {
  return text.split(text.includes("\0") ? "\0" : /\r?\n/).filter((path) => path !== "");
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const changed = parseNameList(readFileSync(0, "utf8"));
  const hits = gatedChanges(changed);
  console.log(`${changed.length} changed paths, ${hits.length} of them in the merged Windows + Linux coverage gate`);
  for (const path of hits) console.log(`  ${path}`);
  const gated = hits.length > 0;
  console.log(
    gated
      ? "gated=true: the Windows job runs, and the coverage gate merges its input and blocks on every gate"
      : "gated=false: the Windows job is skipped; src/verify/exec.ts and src/executor/ are warn-only in the coverage gate",
  );
  const output = process.env.GITHUB_OUTPUT;
  if (output) appendFileSync(output, `gated=${gated}\n`);
}
