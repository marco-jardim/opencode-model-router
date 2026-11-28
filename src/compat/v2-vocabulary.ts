/**
 * The router's own v1 tool vocabulary, translated at the OpenCode v2 boundary (`Task(` -> `subagent(`, `subagent_type` ->
 * `agent`, `task_id` -> `sessionID`). Pure and dependency-free: the v2 adapter (src/compat/v2-hooks.ts, which re-exports it)
 * and the plugin's v2-only finish API (src/index.ts, the held verdict text, #191) apply the same translation.
 */
export function v2Instructions(text: string): string {
  return text
    .replace(/\bTask(?=\s*\()/g, "subagent")
    .replace(/\bTask (calls?|tool)\b/g, "subagent $1")
    .replace(/\btask tool\b/g, "subagent tool")
    .replace(/`task`/g, "`subagent`")
    .replace(/\bsubagent_type\b/g, "agent")
    .replace(/\btask_id\b/g, "sessionID");
}
