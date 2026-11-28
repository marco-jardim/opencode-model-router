/**
 * #108 slice 4 wiring, through the REAL plugin behind the REAL v2 adapter: roles mode at start declares `force` on the five
 * deduplicating tools only; after the compaction hook, a compaction or revert event, `session.deleted`, or 20 completed tool
 * calls of the session (the host's `execute.after`), a real identical router_git call answers in full again; a host whose
 * compaction hook cannot be registered turns dedup off (logged once).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ANSWER_WINDOW_CALLS, disableAnswerDedup, FORCE_ARG_DESCRIPTION, forgetAnswers, gitUnchangedStub, resetAnswerDedupForTests, storedAnswerCount,
} from "../../src/router/answer-dedup";
import { gitEnvironment, gitExecutable, gitTools } from "../../src/router/git-tools";
import { bootBgHost, restoreEnv, type BgHost, type ToolEvent } from "../helpers/v2-bg-host";

const FORCED = ["router_git_diff", "router_git_status", "router_git_show", "router_git_log", "router_run"];
const SESSION = "dedup-life";
const OTHER = "dedup-life-other";
type Tools = Record<string, { description: string; args?: Record<string, { description?: string }> }>;
type Execute = (args: unknown, context: unknown) => Promise<string>;

let host: BgHost | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await host?.dispose();
  host = undefined;
  restoreEnv();
  for (const sessionID of [SESSION, OTHER]) forgetAnswers(sessionID);
  resetAnswerDedupForTests();
});

const roles = (extra: Parameters<typeof bootBgHost>[0] = {}) =>
  bootBgHost({ overrides: { routing: { delegation: "roles" } }, sessions: { [SESSION]: {}, [OTHER]: {} }, ...extra });

/** A repository in the host's project directory with 25 untracked files (a status listing well above 512 bytes). */
function repository(h: BgHost): void {
  execFileSync(gitExecutable(), ["-c", "gc.auto=0", "init", "-q", "-b", "main"], { cwd: h.project, env: gitEnvironment(), encoding: "utf8" });
  for (let i = 0; i < 25; i++) writeFileSync(join(h.project, `untracked-file-${String(i).padStart(2, "0")}-with-a-long-name.txt`), "u\n");
}
/** router_git_status of a role session bound to the project, in roles mode (real git). */
function status(h: BgHost, sessionID = SESSION): Promise<string> {
  const tools = gitTools({ resolveWorkRoot: () => ({ role: true, root: h.project }), summarizeDiffs: true, dedupe: true });
  return (tools.router_git_status!.execute as unknown as Execute)({}, {
    sessionID, messageID: "m", agent: "explorer", directory: h.project, worktree: h.project, abort: new AbortController().signal,
    metadata: () => undefined, ask: async () => undefined,
  });
}
let seq = 0;
/** One completed `read` of the session through the host's tool hooks (`execute.before`, then `execute.after`). */
async function completedRead(h: BgHost, sessionID = SESSION): Promise<void> {
  seq += 1;
  const path = join(h.project, "untracked-file-00-with-a-long-name.txt");
  const event: ToolEvent = { sessionID, agent: "build", messageID: `m${seq}`, id: `dedup-call-${seq}`, tool: "read", input: { filePath: path, path } };
  await h.before(event);
  await h.after({ ...event, status: "completed", result: { content: [{ type: "text", text: "u" }] } });
}
/** A full answer, then the stub for it. */
async function fullThenStub(h: BgHost, sessionID = SESSION): Promise<string> {
  const full = await status(h, sessionID);
  expect(full).toContain("untracked-file-00");
  expect(await status(h, sessionID)).toBe(gitUnchangedStub("router_git_status", Buffer.byteLength(full)));
  return full;
}

describe("answer dedup wiring (#108 slice 4)", () => {
  it("roles mode at start declares force on router_git_diff/status/show/log and router_run only, with the fixed description", async () => {
    host = await roles();
    const tools = host.hooks.tool as unknown as Tools;
    for (const name of FORCED) expect(tools[name]?.args?.force?.description, name).toBe(FORCE_ARG_DESCRIPTION);
    for (const [name, definition] of Object.entries(tools)) {
      if (!FORCED.includes(name)) expect(definition.args ?? {}, name).not.toHaveProperty("force");
      expect(definition.description, name).not.toContain("force");
    }
  });

  it("tiers mode: no tool declares force", async () => {
    host = await bootBgHost();
    const tools = host.hooks.tool as unknown as Tools;
    expect(tools.router_git_diff).toBeDefined();
    for (const [name, definition] of Object.entries(tools)) expect(definition.args ?? {}, name).not.toHaveProperty("force");
  });

  it("after the compaction hook, a real identical call answers in full; another session keeps its stub; idle/busy events keep them", async () => {
    host = await roles();
    repository(host);
    const full = await fullThenStub(host);
    const other = await fullThenStub(host, OTHER);
    const compaction = host.sessionHooks.compaction;
    if (compaction === undefined) throw new Error("no compaction hook");
    await compaction({ sessionID: SESSION, messages: [] } as never);
    expect(await status(host)).toBe(full);
    expect(await status(host, OTHER)).toBe(gitUnchangedStub("router_git_status", Buffer.byteLength(other)));
    // A resume keeps the window: the session going idle or busy again forgets nothing.
    await host.hooks.event?.({ event: { type: "session.idle", properties: { sessionID: SESSION } } } as never);
    await host.hooks.event?.({ event: { type: "session.status", properties: { sessionID: SESSION, status: { type: "busy" } } } } as never);
    expect(await status(host)).toBe(gitUnchangedStub("router_git_status", Buffer.byteLength(full)));
  }, 60_000);

  it.each(["session.revert.staged", "session.revert.committed", "session.revert.cleared", "session.compaction.ended"])(
    "F1: after a %s event, a real identical call answers in full", async (type) => {
      host = await roles();
      repository(host);
      const full = await fullThenStub(host);
      const other = await fullThenStub(host, OTHER);
      host.emit({ type, id: `ev-${type}`, created: 1, data: { sessionID: SESSION } });
      await host.drain();
      expect(await status(host)).toBe(full);
      expect(await status(host, OTHER)).toBe(gitUnchangedStub("router_git_status", Buffer.byteLength(other)));
    }, 60_000);

  it("session.deleted: a real identical call answers in full again", async () => {
    host = await roles();
    repository(host);
    const full = await fullThenStub(host);
    await host.hooks.event?.({ event: { type: "session.deleted", properties: { info: { id: SESSION } } } } as never);
    expect(storedAnswerCount(SESSION)).toBe(0);
    expect(await status(host)).toBe(full);
  }, 60_000);

  it("F1 window: 19 completed tool calls of the session keep the stub, the 20th brings the full answer back", async () => {
    host = await roles();
    repository(host);
    const full = await fullThenStub(host);
    for (let i = 0; i < 10; i++) await completedRead(host, OTHER); // another session's calls do not count
    for (let i = 0; i < ANSWER_WINDOW_CALLS - 1; i++) await completedRead(host);
    expect(await status(host)).toBe(gitUnchangedStub("router_git_status", Buffer.byteLength(full)));
    await completedRead(host);
    expect(await status(host)).toBe(full);
    expect(await status(host)).toBe(gitUnchangedStub("router_git_status", Buffer.byteLength(full))); // a new window
  }, 120_000);

  it("F2: a host whose compaction hook cannot be registered turns dedup off for the process, logged once", async () => {
    const warn = vi.spyOn(console, "warn");
    host = await roles({ omitCompaction: true });
    repository(host);
    const logged = warn.mock.calls.filter(call => String(call[0]).includes("answer dedup is off: the compaction hook could not be registered"));
    expect(logged).toHaveLength(1);
    expect(disableAnswerDedup()).toBe(false); // already off: a second failure logs nothing
    const full = await status(host);
    expect(await status(host)).toBe(full);
    expect(await status(host, SESSION)).toBe(full);
    expect(storedAnswerCount()).toBe(0);
  }, 60_000);
});
