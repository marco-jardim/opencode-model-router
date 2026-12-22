// 3.2.5: landing and phase tags. `createLander` returns a structural `Lander` (queue.ts): this module imports types only
// from checks.ts and queue.ts and receives the instances by injection. Everything here is bounded to the owner checkout
// (`repo.toplevel`): every probe runs with `-C <toplevel>`, never against another worktree of the same repository.
// Never forces and never creates a non-fast-forward.

import { lstat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { hardeningArgs } from "../../router/git-tools";
import { phaseTagName as gitPhaseTagName } from "../git";
import type { GitOps } from "../git";
import type { GitRunner, PhaseId, PlanId } from "../types";
import type { IntegrateGit, WriteGuard } from "./checks";
import type { LandInspection, LandOutcome, LandRefusal, LandRequest, TagOutcome } from "./queue";

const READ_TIMEOUT_MS = 60_000;

/** `omr/<planId>/phase/<encoded phaseId>` (3.2.5.a): the encoded, case-fold-safe name of git.ts. */
export function phaseTagName(planId: PlanId, phaseId: PhaseId): string {
  return gitPhaseTagName(planId, phaseId);
}

export interface LanderDeps {
  git: GitOps; igit: IntegrateGit; guard: WriteGuard;
  /** Hardened runner for the read-only owner-checkout probes (toplevel, HEAD, status); each call uses `-C <toplevel>`. */
  run: GitRunner;
  realpath: (p: string) => Promise<string>; platform: NodeJS.Platform;
  /** Whether a path exists (a populated submodule's `.git`). Default: `lstat` succeeds. */
  exists?: (p: string) => Promise<boolean>;
}

export interface LanderApi {
  tagName(planId: PlanId, phaseId: PhaseId): string;
  tag(req: { cwd: string; name: string; commit: string }): Promise<TagOutcome>;
  inspect(req: LandRequest): Promise<LandInspection>;
  fastForward(req: LandRequest): Promise<LandOutcome>;
  commands(req: LandRequest, refusal: LandRefusal): string[];
}

/** Path equality for the toplevel re-validation: separators folded, trailing separators dropped, case-folded on win32. */
export function samePath(a: string, b: string, platform: NodeJS.Platform): boolean {
  const norm = (p: string): string => {
    const s = p.replace(/\\/g, "/");
    const trimmed = s.length > 1 && !/^[A-Za-z]:\/$/.test(s) ? s.replace(/\/+$/, "") : s;
    return platform === "win32" ? trimmed.toLowerCase() : trimmed;
  };
  return norm(a) === norm(b);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Paths of `status --porcelain=v1 -z`; a rename or copy entry carries its origin as the next NUL field. */
function parseStatusPaths(stdout: string): string[] {
  const fields = stdout.split("\0");
  const paths: string[] = [];
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i] ?? "";
    if (field.length < 4) continue;
    const xy = field.slice(0, 2);
    paths.push(field.slice(3));
    if (/[RC]/.test(xy)) i += 1;
  }
  return paths;
}

export function createLander(d: LanderDeps): LanderApi {
  const exists = d.exists ?? (async (p: string) => lstat(p).then(() => true, () => false));

  async function probe(toplevel: string, args: readonly string[]): Promise<{ code: number | null; stdout: string }> {
    // hardeningArgs() neutralises configured hooks/fsmonitor/pagers: `status` must not run a repo-configured program. The
    // production runner (executor/git.ts withRepositoryDrivers) also blanks the repository-only filter/merge drivers.
    const r = await d.run.run(["-C", toplevel, "--no-optional-locks", ...hardeningArgs(), ...args], { cwd: toplevel, timeoutMs: READ_TIMEOUT_MS });
    return { code: r.code, stdout: r.stdout };
  }

  /**
   * The populated submodules of the owner checkout (gitlinks whose directory holds a `.git`). `status --ignore-submodules=none`
   * runs `git status` inside each with that submodule's own configuration, whose filter/merge drivers the superproject's
   * listing never sees, so the cleanliness check refuses to run there (an unpopulated gitlink runs nothing).
   */
  async function populatedSubmodules(toplevel: string): Promise<string[]> {
    const listed = await probe(toplevel, ["ls-files", "--stage", "-z"]);
    if (listed.code !== 0) throw new Error(`git ls-files failed in the owner checkout (exit ${listed.code ?? "unknown"})`);
    const populated: string[] = [];
    for (const record of listed.stdout.split("\0")) {
      const tab = record.indexOf("\t");
      if (!record.startsWith("160000 ") || tab === -1) continue;
      const path = record.slice(tab + 1);
      if (await exists(join(toplevel, path, ".git"))) populated.push(path);
    }
    return populated;
  }

  /**
   * #321: the unconcluded operation in which git refuses a fast-forward: a merge (MERGE_HEAD) or a cherry-pick
   * (CHERRY_PICK_HEAD). A revert or a bisect does not stop it, so neither is looked for. `--git-path` resolves a linked
   * worktree's own git directory. A probe that fails decides nothing: the fast-forward then fails in git itself.
   */
  async function operationInProgress(toplevel: string): Promise<LandRefusal | null> {
    const paths = await probe(toplevel, ["rev-parse", "--git-path", "MERGE_HEAD", "--git-path", "CHERRY_PICK_HEAD"]);
    if (paths.code !== 0) return null;
    const [mergeHead, pickHead] = paths.stdout.split("\n").map(line => line.replace(/\r$/, ""));
    if (mergeHead && await exists(resolve(toplevel, mergeHead))) return { reason: "merge-in-progress" };
    if (!pickHead || !(await exists(resolve(toplevel, pickHead)))) return null;
    // `cherry-pick --continue` fails on a pick with nothing to commit (exit 0: the index equals HEAD).
    const staged = await probe(toplevel, ["diff", "--cached", "--quiet"]);
    return { reason: "cherry-pick-in-progress", continuable: staged.code !== 0 };
  }

  async function inspect(req: LandRequest): Promise<LandInspection> {
    const { toplevel, baseBranch, candidate } = req;

    // 1. The directory is still the owner checkout recorded at compile time.
    const top = await probe(toplevel, ["rev-parse", "--show-toplevel"]);
    const reported = top.code === 0 ? top.stdout.trim() : "";
    let actual = reported;
    if (reported !== "") {
      try { actual = await d.realpath(reported); } catch { actual = reported; }
    }
    let expected = toplevel;
    try { expected = await d.realpath(toplevel); } catch { expected = toplevel; }
    if (reported === "" || !samePath(actual, expected, d.platform)) {
      return { ok: false, refusal: { reason: "toplevel-mismatch", actual }, baseTip: null };
    }

    const baseTip = await d.igit.readRef(toplevel, `refs/heads/${baseBranch}`);
    if (baseTip === null) return { ok: false, refusal: { reason: "base-missing" }, baseTip: null };

    // QA-3.2-35: the base already contains the candidate (landed before, or the owner moved on after landing): a no-op that
    // touches nothing, so neither the checked-out branch nor the cleanliness of the owner checkout matters.
    if (baseTip === candidate || await d.igit.isAncestor(toplevel, candidate, baseTip)) return { ok: true, baseTip, noop: true };

    // #321: before the branch and cleanliness checks: `switch` refuses during these operations, and their changes would
    // otherwise be reported as `dirty` without naming the operation that holds them.
    const operation = await operationInProgress(toplevel);
    if (operation !== null) return { ok: false, refusal: operation, baseTip };

    // 2. The base branch is checked out in the owner checkout.
    const head = await probe(toplevel, ["symbolic-ref", "-q", "HEAD"]);
    const headRef = head.code === 0 ? head.stdout.trim() : null;
    if (headRef !== `refs/heads/${baseBranch}`) {
      return { ok: false, refusal: { reason: "not-checked-out", head: headRef === "" ? null : headRef }, baseTip };
    }

    // 3. The owner checkout is clean. A populated submodule fails closed first (see populatedSubmodules).
    const submodules = await populatedSubmodules(toplevel);
    if (submodules.length > 0) {
      throw new Error(`the owner checkout has populated submodules (${submodules.slice(0, 5).join(", ")}): the executor does not run git `
        + "inside them with their own configuration; land manually");
    }
    const status = await probe(toplevel, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"]);
    if (status.code !== 0) throw new Error(`git status failed in the owner checkout (exit ${status.code ?? "unknown"})`);
    const dirty = parseStatusPaths(status.stdout);
    if (dirty.length > 0) return { ok: false, refusal: { reason: "dirty", paths: dirty }, baseTip };

    // 4. The base head is an ancestor of the integration head (the base containing the candidate returned above).
    if (!(await d.igit.isAncestor(toplevel, baseTip, candidate))) {
      return { ok: false, refusal: { reason: "diverged", baseTip }, baseTip };
    }

    // 5. No ignored file sits where the fast-forward adds or changes a path (git overwrites ignored files silently).
    const changed = (await d.igit.diffNameStatus(toplevel, baseTip, candidate)).filter(e => e.status !== "D").map(e => e.path);
    if (changed.length > 0) {
      const ignored = await d.igit.ignoredAt(toplevel, changed);
      if (ignored.length > 0) return { ok: false, refusal: { reason: "ignored-overwrite", paths: ignored }, baseTip };
    }
    return { ok: true, baseTip, noop: false };
  }

  async function fastForward(req: LandRequest): Promise<LandOutcome> {
    try {
      await d.guard.assertWriteCwd(req.toplevel, "land");
      const i = await inspect(req);
      if (!i.ok) return { kind: "refused", refusal: i.refusal };
      // A no-op lands the empty range candidate..candidate: `to` is the candidate on every landed outcome, and `from` never
      // names a base tip that is a descendant of `to` (the owner moved on after landing).
      if (i.noop) return { kind: "landed", from: req.candidate, to: req.candidate };
      const merged = await d.git.mergeFfOnly(req.toplevel, req.candidate);
      if (!merged.ok) return { kind: "refused", refusal: { reason: "diverged", baseTip: merged.head } };
      if (merged.head !== req.candidate) {
        return { kind: "error", message: `fast-forward left HEAD at ${merged.head}, expected ${req.candidate}` };
      }
      // #227: the LFS files the local restore after the fast-forward left as pointer files go to the queue's inbox item.
      return merged.lfsLeft === undefined || merged.lfsLeft.length === 0
        ? { kind: "landed", from: i.baseTip, to: merged.head }
        : { kind: "landed", from: i.baseTip, to: merged.head, lfsLeft: merged.lfsLeft };
    } catch (error) {
      return { kind: "error", message: messageOf(error) };
    }
  }

  async function tag(req: { cwd: string; name: string; commit: string }): Promise<TagOutcome> {
    try {
      // createRef asserts the "tag" write cwd itself; the create is compare-and-swap against the zero id.
      return await d.igit.createRef(req.cwd, `refs/tags/${req.name}`, req.commit);
    } catch (error) {
      return { kind: "error", message: messageOf(error) };
    }
  }

  function commands(req: LandRequest, refusal: LandRefusal): string[] {
    const t = `git -C "${req.toplevel}"`;
    const merge = `${t} merge --ff-only ${req.candidate}`;
    // After a finished operation the base branch may have moved on; `--ff-only` then refuses and nothing changes.
    const then = ["# then:", `${t} switch ${req.baseBranch}`, merge];
    switch (refusal.reason) {
      case "merge-in-progress":
        return [
          "# a merge is in progress; finish it (resolve and `git add` any conflicts first):",
          `${t} merge --continue`,
          "# or abandon it:",
          `${t} merge --abort`,
          ...then,
        ];
      case "cherry-pick-in-progress":
        return [
          ...(refusal.continuable
            ? ["# a cherry-pick is in progress; finish it (resolve and `git add` any conflicts first):", `${t} cherry-pick --continue`,
              "# or drop this commit:"]
            : ["# a cherry-pick with nothing to commit is in progress; drop this commit:"]),
          `${t} cherry-pick --skip`,
          "# or abandon the whole cherry-pick:",
          `${t} cherry-pick --abort`,
          ...then,
        ];
      case "dirty":
        return [`${t} status --porcelain=v1 --untracked-files=all`, "# commit or stash the changes above, then:", merge];
      case "not-checked-out":
        return [`${t} switch ${req.baseBranch}`, merge];
      case "diverged":
        return [
          `${t} log --oneline ${req.candidate}..${req.baseBranch}`,
          "# the owner chooses; the executor never runs this:",
          `${t} merge refs/heads/${req.integrationBranch}`,
        ];
      case "ignored-overwrite":
        return [...refusal.paths.map(p => `# ignored file would be overwritten: ${p}`), "# move them, then:", merge];
      case "toplevel-mismatch":
      case "base-missing":
        return [];
    }
  }

  return {
    tagName: phaseTagName,
    tag,
    inspect,
    fastForward,
    commands,
  };
}
