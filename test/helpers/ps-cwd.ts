import { statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";

/** Windows PowerShell 5.1 by full path, as exec.ts's DEFAULT_POWERSHELL (the third candidate of {@link psCwd}). */
const POWERSHELL = process.env.SystemRoot ? join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "powershell.exe";

/**
 * The cwd of a PowerShell (`powershell.exe` or `pwsh`) a test or a test helper spawns: the one src/verify/exec.ts
 * `helperCwd` gives the product's helper PowerShells (#256 follow-up), mirrored here and pinned to it by
 * test/unit/ps-cwd.test.ts. Mirrored, not imported: the helpers that use it (owned-process, through remove-dir) load in
 * test files that mock src/verify/exec, and in the bun smoke.
 *
 * Under the home guard (test/setup/home-guard.ts redirects USERPROFILE), Windows PowerShell 5.1 resolves its module
 * analysis cache relative to its cwd. In a temp dir or the project it finds none, and its first cmdlet discovers every
 * module on its path (16-31 s per start on a host with a long module path); in LocalAppData it finds the real, warm
 * cache (~0.65 s). LocalAppData first, then the Windows directory, then Windows PowerShell's own directory; a candidate
 * counts only when it is an existing absolute directory outside the temp dir (a test's: a PowerShell still running
 * there keeps it busy, EBUSY). Only without any of them, the temp dir.
 */
export function psCwd(): string {
  const temp = tmpdir();
  const usable = (dir: string | undefined): dir is string => {
    if (dir === undefined || dir === "" || !isAbsolute(dir)) return false;
    const below = relative(temp, dir);
    if (below === "" || (!below.startsWith("..") && !isAbsolute(below))) return false;
    try {
      return statSync(dir).isDirectory();
    } catch {
      return false;
    }
  };
  const candidates = [process.env.LOCALAPPDATA, process.env.SystemRoot, isAbsolute(POWERSHELL) ? dirname(POWERSHELL) : undefined];
  return candidates.find(usable) ?? temp;
}
