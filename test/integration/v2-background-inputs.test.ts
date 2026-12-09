/**
 * A resumed background role dispatch (same child `sessionID`, a follow-up after a first verdict) is verified with its own inputs:
 * never `UNVERIFIABLE — dispatch inputs were lost`. Driven through the real plugin behind the real v2 adapter.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { resetBindingRegistryForTests } from "../../src/routing/roles/binding";
import { bootBgHost, restoreEnv, type BgHost } from "../helpers/v2-bg-host";

let host: BgHost | undefined;

beforeEach(() => resetBindingRegistryForTests());
afterEach(async () => {
  await host?.dispose();
  host = undefined;
  restoreEnv();
  resetBindingRegistryForTests();
});

const ORCH = "orch";
const CHILD = "child-1";
const PROMPT = "[route class=implement risk=low scope=single]\nCreate the file.\n[acceptance]\ncheck: fileExists path=present-file.txt\n[/acceptance]";

describe("a resumed background role dispatch keeps its inputs until its verdict", () => {
  it("the follow-up's verdict, like the first one's, is never \"dispatch inputs were lost\"", async () => {
    host = await bootBgHost({
      overrides: { routing: { delegation: "roles", background: { mode: "auto" }, leases: { mode: "off" } } },
      sessions: { [ORCH]: { agent: "build" }, [CHILD]: { parentID: ORCH, agent: "implementer" } },
    });
    const h = host;
    writeFileSync(join(h.project, "present-file.txt"), "ok");
    const verdicts = (): string[] => h.synthetic.filter((s) => s.text.startsWith("<router-verdict ")).map((s) => s.text);
    for (const [turn, extra] of [[1, {}], [2, { sessionID: CHILD, description: "follow-up" }]] as const) {
      const call = await h.before({
        sessionID: ORCH, agent: "build", messageID: `m-resume-${turn}`, id: `call-resume-${turn}`, tool: "subagent",
        input: { agent: "implementer", description: "write the file", background: true, prompt: PROMPT, ...extra },
      });
      if (turn === 1) {
        h.emit({ type: "session.created", id: "ev-created-resume", created: 1, data: { sessionID: CHILD, parentID: ORCH, agent: "implementer" } });
        await h.drain();
      }
      const running = { output: { sessionID: CHILD, status: "running", output: "bg" }, content: "bg", metadata: { sessionID: CHILD } };
      await h.after({ ...call, status: "completed", result: running });
      h.childContext.set(CHILD, [{ role: "assistant", content: [{ type: "text", text: `DONE: turn ${turn}` }], finish: "stop", time: { created: 1, completed: 2 } }]);
      h.emit({ type: "session.execution.succeeded", id: `ev-end-resume-${turn}`, created: 2, data: { sessionID: CHILD } });
      await h.settled();
      await vi.waitFor(() => expect(verdicts()).toHaveLength(turn), { timeout: 20_000, interval: 50 });
    }
    expect(verdicts().join("\n")).not.toContain("dispatch inputs were lost");
  }, 60_000);
});
