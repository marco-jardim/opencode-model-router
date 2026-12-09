/**
 * `router_run` in a sibling worktree (OpenCode v2 roles mode): the sibling must be a directory a dispatch could have been bound to. The
 * check reuses the code of a role dispatch's `root=` admission and is STRICTER than `root=` in one respect:
 * - `routing.workRoots` (when set) must hold it, by the rule the plugin's location follows (`locationOutsideWorkRoots`, DF-1-1). A
 *   dispatch's `root=` does not apply this rule: a worktree listed when the plugin started is a valid `root=` outside
 *   `routing.workRoots`, but is not a sibling `router_run` runs in;
 * - `resolveRoleWorkRoot` must bind it, as for `root=`: the session directory's `git worktree list --porcelain` lists it, and with
 *   cross-repo configured (`routing.repoParents`) admission admits it too (`routing.repoExclude`, parents, approvals). It is asked with
 *   git's recorded spelling of the sibling first (what the listing prints, L-B), then with its real path, and the root it binds must be
 *   the sibling's real path, not another directory that spelling now resolves to.
 */
import { locationOutsideWorkRoots } from "../../router/work-roots";
import { normalizeRootText, resolveRoleWorkRoot, type WorkRootAdmissionInput, type WorkRootDeps } from "../wire/dispatch";

export interface SiblingAdmissionInput {
  /** The sibling worktree's top level, canonical (from `authorizeRunCwd`). */
  readonly sibling: string;
  /** Its top level as git recorded it (the admin entry's `gitdir`, what `git worktree list` prints); may differ from `sibling`. */
  readonly listed?: string;
  /** The session directory a dispatch's `root=` is resolved against: the plugin's location. */
  readonly sessionDirectory: string;
  /** `routing.workRoots`. */
  readonly workRoots: readonly string[];
  /** Cross-repo admission, as a dispatch without `repo=` / `branch=` gets it; absent: the text match alone (I9). */
  readonly cross?: WorkRootAdmissionInput;
}

/** Why `sibling` is not an admissible work root, or undefined when a dispatch's `root=` would bind it. Git runs (bounded) here. */
export async function siblingWorkRootRefusal(input: SiblingAdmissionInput, deps: WorkRootDeps): Promise<string | undefined> {
  if (locationOutsideWorkRoots(input.sibling, input.workRoots, deps.platform, deps.realpath)) {
    return "it lies outside routing.workRoots";
  }
  const spellings = [...new Set([input.listed ?? input.sibling, input.sibling])];
  let refusal: string | undefined;
  for (const root of spellings) {
    const resolution = await resolveRoleWorkRoot({ root, sessionDirectory: input.sessionDirectory }, deps, input.cross);
    if (resolution.workRoot !== null && normalizeRootText(resolution.workRoot, deps.platform) === normalizeRootText(input.sibling, deps.platform)) {
      return undefined;
    }
    refusal ??= resolution.workRoot === null
      ? resolution.note ?? `root=${root} is not admitted: no work root`
      : `root=${root} binds ${resolution.workRoot} instead`;
  }
  return refusal;
}
