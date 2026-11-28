/**
 * #192: the default root of the executor's slot worktrees (`routing.executor.slotsDir: null`). One rule serves every
 * caller: the pool's per-plan default and its gc trusted list (`defaultSlotsDir`), create.ts (`slotsDirOf`) and the
 * role-agent slots grant.
 *
 * - win32: `<repository drive>:\.omr-slots` (D18). A repository without a drive letter has no default.
 * - POSIX: `<realpathSync.native(os.homedir())>/.omr-slots`. The home is canonical, so the pool's "slotsDir is its own
 *   real path" check holds under a linked home (a symlinked `$HOME`, macOS `/var`). A repository that is the home
 *   directory, or holds it, would contain that root: refused, set `executor.slotsDir`; so is an unknown toplevel.
 *
 * Without `platform`, a drive-letter toplevel selects the Windows rule and any other the host's (a toplevel is a native
 * real path, so on a real host this is the host's rule).
 */
import { realpathSync } from "node:fs";
import { homedir as osHomedir } from "node:os";
import { posix } from "node:path";
import { ExecutorError, type FileSystem } from "../types";

/** The default root's directory name, under the repository drive (win32) or the home directory (POSIX). */
export const SLOTS_ROOT_DIRNAME = ".omr-slots";

export interface SlotsRootInput {
  readonly platform?: NodeJS.Platform;
  /** POSIX: the home directory, already canonical (default: `realpathSync.native(os.homedir())`). */
  readonly homedir?: string;
  /** The repository's top-level directory; absent when unknown, and then there is no default (either platform). */
  readonly toplevel?: string;
}

function canonicalHome(): string {
  const home = osHomedir();
  try {
    return realpathSync.native(home);
  } catch {
    // Without a real home directory there is nowhere to put the default root.
    throw new ExecutorError("E_INVALID_INPUT", `the home directory ${JSON.stringify(home)} does not resolve; set executor.slotsDir`, { home: home.slice(0, 200) });
  }
}

/** The default slots root for `x.toplevel` (see the module comment). Throws E_INVALID_INPUT when there is none. */
export function defaultSlotsRoot(x: SlotsRootInput): string {
  const toplevel = x.toplevel ?? "";
  const drive = /^([A-Za-z]):[\\/]/.exec(toplevel);
  const platform = x.platform ?? (drive !== null ? "win32" : process.platform);
  if (platform === "win32") {
    if (drive === null) {
      throw new ExecutorError("E_INVALID_INPUT", "the repository is not on a drive-letter path; set executor.slotsDir", { toplevel: toplevel.slice(0, 200) });
    }
    return `${drive[1]}:\\${SLOTS_ROOT_DIRNAME}`;
  }
  // As on win32: a repository whose toplevel is unknown cannot be checked against the home, so it has no default.
  if (toplevel === "") throw new ExecutorError("E_INVALID_INPUT", "the repository toplevel is unknown; set executor.slotsDir", { toplevel: "" });
  const home = x.homedir ?? canonicalHome();
  const top = posix.resolve(toplevel);
  if (home === top || home.startsWith(top.endsWith("/") ? top : `${top}/`)) {
    throw new ExecutorError("E_INVALID_INPUT",
      `the repository ${top} is or contains the home directory ${home}, which holds the default slots root; set executor.slotsDir`,
      { toplevel: toplevel.slice(0, 200) });
  }
  return posix.join(home, SLOTS_ROOT_DIRNAME);
}

/**
 * #192 (POSIX): why `dir` (a slots directory, its slots root, or the manager lock directory) may not be used, or undefined.
 * It must belong to `uid`; one of ours that the group or others may access is made private (0700) when `makePrivate`
 * (a gc-only handle writes nothing, so it only checks the owner). A missing directory, an unknown uid, a port that
 * reports no owner or mode, or anything but a real directory (a link: the callers' link checks refuse it, and chmod
 * would follow it) is not checked here.
 */
export async function privateDirProblem(
  fs: Pick<FileSystem, "lstat" | "chmod">, dir: string, o: { readonly uid: number | undefined; readonly makePrivate: boolean },
): Promise<string | undefined> {
  if (o.uid === undefined) return undefined;
  const st = await fs.lstat(dir);
  if (st === null || st.kind !== "dir" || st.uid === undefined || st.mode === undefined) return undefined;
  if (st.uid !== o.uid) return `is owned by another user (uid ${st.uid}, not ${o.uid}); use a directory you own`;
  if ((st.mode & 0o077) === 0 || !o.makePrivate) return undefined;
  if (fs.chmod === undefined) return `is accessible to the group or others (mode ${(st.mode & 0o777).toString(8)}) and cannot be made private`;
  await fs.chmod(dir, 0o700);
  return undefined;
}
