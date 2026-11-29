/**
 * #256: a reused parent pid, as a tree kill's process snapshot would show it. Windows cannot be made to hand a freed pid
 * to a chosen process, so the tests amend the real snapshot instead (exec.ts `setTreeKillSnapshotForTests`): `child`, a
 * real process the test started BEFORE `parent`, is listed as `parent`'s child with its real creation time. That is
 * what the snapshot shows when `child`'s real parent died and `parent` later got its pid. `taskkill /T` follows that
 * parent pid; the tree kill admits a child only when it was created after its parent, so `child` must survive.
 *
 * Cmdlet-free (the tree kill calls no cmdlet: a cmdlet here would make its PowerShell discover modules, ~16 s).
 */
export function claimAsChild(child: number, parent: number): string {
  if (![child, parent].every((pid) => Number.isSafeInteger(pid) && pid > 0)) throw new Error(`claimAsChild: bad pid ${child} or ${parent}`);
  return [
    `if (-not $byParent.ContainsKey(${parent})) { $byParent[${parent}] = [Collections.ArrayList]::new() }`,
    `$null = $byParent[${parent}].Add([pscustomobject]@{ ProcessId = ${child}; ParentProcessId = ${parent}; CreationDate = ([Diagnostics.Process]::GetProcessById(${child})).StartTime })`,
  ].join("; ");
}
