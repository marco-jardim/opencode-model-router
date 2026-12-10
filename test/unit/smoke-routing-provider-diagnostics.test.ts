import { expect, it } from "vitest";
import { RoutingProvider, reportsIn, scriptLine, type WireRequest } from "../smoke/helpers/routing-host";

const requestWith = (seq: number, texts: string[]): WireRequest => ({
  seq, protocol: "anthropic", stream: true, system: "", toolNames: [], toolDefs: [], payload: {}, inputTokens: 1, lastText: "", toolResult: false, reply: "text",
  messages: texts.map(text => ({ role: "user", content: [{ type: "text", text }] })),
});

it("reportsIn finds the report about a background child, never the running acknowledgement or the held placeholder", () => {
  const ack = "The subagent is working in the background (sessionID: ses_c1). You will receive a <background-result kind=\"subagent\"> message when it goes idle.";
  const held = "<subagent sessionID=\"ses_c1\" state=\"held\">held — verdict pending (vrf_1)</subagent>";
  const verdict = "<router-verdict handle=\"vrf_1\" sessionID=\"ses_c1\" verdict=\"PASS\">\nCHILD_OK\n</router-verdict>";
  const other = "<background-result kind=\"subagent\" sessionID=\"ses_c2\">other</background-result>";
  expect(reportsIn([requestWith(1, [ack, held])], "ses_c1")).toEqual([]);
  expect(reportsIn([requestWith(1, [ack, held]), requestWith(2, [ack, held, other, verdict])], "ses_c1")).toEqual([verdict]);
  expect(reportsIn([requestWith(2, [ack, held, other, verdict])], "ses_c2")).toEqual([other]);
});

/** The failure-diagnostics helpers of the smoke's scripted provider: the scripted child's position and the tool results a request carries. */
const script = scriptLine([{ tool: "edit", input: { path: "a" } }, { tool: "execute", input: { code: "1" } }, { tool: "read", input: { path: "b" } }], "DONE");

it("scriptPosition counts the tool results since the last script message", () => {
  const provider = new RoutingProvider();
  const user = { role: "user", content: [{ type: "text", text: `TASK\n${script}` }] };
  const result = (id: string) => ({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "refused" }] });
  expect(provider.scriptPosition([user])).toEqual({ index: 0, of: 3, hasStep: true });
  expect(provider.scriptPosition([user, result("a")])).toEqual({ index: 1, of: 3, hasStep: true });
  expect(provider.scriptPosition([user, result("a"), result("b"), result("c")])).toEqual({ index: 3, of: 3, hasStep: false });
  expect(provider.scriptPosition([{ role: "user", content: "no script here" }])).toBeUndefined();
});

it("scriptPosition never throws on a malformed script", () => {
  const provider = new RoutingProvider();
  expect(provider.scriptPosition([{ role: "user", content: "CHILD_SCRIPT64=bm90LWpzb24=" }])).toBeUndefined();
});

it("toolResultsOf reads Anthropic tool_result blocks and Responses function_call_output items, in order", () => {
  const provider = new RoutingProvider();
  expect(provider.toolResultsOf([
    { role: "user", content: [{ type: "text", text: "go" }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: [{ type: "text", text: "[router] Refused" }] }, { type: "tool_result", tool_use_id: "t2", content: "ok" }] },
    { type: "function_call_output", call_id: "c3", output: "done" },
  ])).toEqual([
    { id: "t1", isError: true, text: "[router] Refused" },
    { id: "t2", text: "ok" },
    { id: "c3", text: "done" },
  ]);
});
