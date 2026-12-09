/**
 * `router_run` in a sibling worktree (OpenCode v2 roles mode): the sibling must be a directory a dispatch could have been bound to.
 * This is the same work-root admission a role dispatch's `root=` passes, reused as is:
 * - `routing.workRoots` (when set) must hold it, by the rule the plugin's location follows (`locationOutsideWorkRoots`, DF-1-1);
 * - `resolveRoleWorkRoot` must bind it: the session directory's `git worktree list --porcelain` lists it, and with cross-repo
 *   configured (`routing.repoParents`) admission admits it too (`routing.repoExclude`, parents, approvals); the bound root must be
 *   the sibling itself, not another spelling of a directory that now resolves elsewhere.
 */
import { locationOutsideWorkRoots } from "../../router/work-roots";
import { normalizeRootText, resolveRoleWorkRoot, type WorkRootAdmissionInput, type WorkRootDeps } from "../wire/dispatch";

export interface SiblingAdmissionInput {
  /** The sibling worktree's top level, canonical (from `authorizeRunCwd`). */
  readonly sibling: string;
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
  const resolution = await resolveRoleWorkRoot({ root: input.sibling, sessionDirectory: input.sessionDirectory }, deps, input.cross);
  if (resolution.workRoot === null) return resolution.note ?? `root=${input.sibling} is not admitted: no work root`;
  if (normalizeRootText(resolution.workRoot, deps.platform) !== normalizeRootText(input.sibling, deps.platform)) {
    return `root=${input.sibling} binds ${resolution.workRoot} instead`;
  }
  return undefined;
}
