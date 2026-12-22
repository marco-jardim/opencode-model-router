/**
 * #108 slice 4 (review F1 c): a deduplicated answer must be forgotten when the host takes it out of the model's context. This
 * pin reads the event names of the installed OpenCode v2 client (`@opencode/client`, generated types): every event that can
 * revert, remove, compact or prune a session's messages is either wired to `forgetAnswers` (`ANSWER_FORGET_EVENTS`, in the
 * v2 adapter's event loop) or listed below as handled elsewhere or not removing anything. A new such event fails the pin.
 */
import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ANSWER_FORGET_EVENTS } from "../../src/router/answer-dedup";

const CANDIDATES = [
  join(process.cwd(), "node_modules", "@opencode", "plugin", "node_modules", "@opencode", "client", "dist", "promise", "generated", "types.d.ts"),
  join(process.cwd(), "node_modules", "@opencode", "client", "dist", "promise", "generated", "types.d.ts"),
];
const TYPES = CANDIDATES.find(path => existsSync(path));
/** Events of that kind that need no `forgetAnswers` from the event loop, and why. */
const NOT_WIRED: Readonly<Record<string, string>> = {
  "session.deleted": "the legacy event hook (index.ts) forgets the session's answers",
  "session.compaction.started": "nothing is summarized yet (session.compaction.ended and the compaction hook forget)",
  "session.compaction.delta": "a summary in progress",
  "session.compaction.failed": "the context is unchanged",
  "session.forked": "a new session, with no answers of its own",
  "session.asset.removed": "a row of the session's file index (attachments, tool files); no message leaves the context",
};

describe("host events that take answers out of context (#108 slice 4)", () => {
  it.skipIf(TYPES === undefined)("every revert, removal or compaction event of the installed v2 client is wired or known", () => {
    const text = readFileSync(TYPES!, "utf8");
    const names = [...new Set([...text.matchAll(/\btype: "((?:session|message|part)\.[a-z0-9_.-]+)"/g)].map(match => match[1]!))].sort();
    expect(names).toContain("session.deleted");
    for (const name of ANSWER_FORGET_EVENTS) expect(names, name).toContain(name);
    const removing = names.filter(name => /revert|remov|delet|undo|rollback|prune|truncat|compact|fork|cleared/i.test(name));
    expect(removing.filter(name => !ANSWER_FORGET_EVENTS.has(name) && !Object.hasOwn(NOT_WIRED, name))).toEqual([]);
  });
});
