import { expect, it } from "vitest";
import { RoutingProvider, SMOKE_API_KEY, answeredWithoutAfter, newReportsIn, reportBlocksIn, reportsIn, scriptLine, type WireRequest } from "../smoke/helpers/routing-host";

const requestWith = (seq: number, texts: string[]): WireRequest => ({
  seq, protocol: "anthropic", stream: true, system: "", toolNames: [], toolDefs: [], payload: {}, inputTokens: 1, lastText: "", toolResult: false, reply: "text",
  messages: texts.map(text => ({ role: "user", content: [{ type: "text", text }] })),
});

it("answeredWithoutAfter: the root's model got the result of the call it emitted (the fail-fast signal of a call refused before it ran)", () => {
  const provider = new RoutingProvider();
  const emitted: WireRequest = { ...requestWith(7, ["SPIKE_CALL={}"]), reply: "tool" };
  const refused: WireRequest = {
    ...requestWith(8, []), toolResult: true,
    messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_smoke_7", is_error: true, content: "[router] Refused: session ses_c1 is held for verification (vrf_1)." }] }],
  };
  // Not answered yet: only the emitting request.
  expect(answeredWithoutAfter([emitted], provider)).toBeUndefined();
  expect(answeredWithoutAfter([emitted, refused], provider)).toEqual({ callID: "toolu_smoke_7", seq: 8, text: "[router] Refused: session ses_c1 is held for verification (vrf_1)." });
  // A tool result of an EARLIER call (not emitted in these requests) is not this call's answer.
  const older: WireRequest = { ...refused, messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_smoke_3", content: "old" }] }] };
  expect(answeredWithoutAfter([emitted, older], provider)).toBeUndefined();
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

it("newReportsIn: after a resume, the child's earlier report is not the report of its new run (a held resume is still waited for)", () => {
  const verdict1 = "<router-verdict handle=\"vrf_1\" sessionID=\"ses_c1\" verdict=\"PASS\">\nCHILD_OK\n</router-verdict>";
  const held2 = "<subagent sessionID=\"ses_c1\" state=\"held\">held — verdict pending (vrf_2)</subagent>";
  const verdict2 = "<router-verdict handle=\"vrf_2\" sessionID=\"ses_c1\" verdict=\"PASS\">\nCHILD_OK\n</router-verdict>";
  const beforeResume = [requestWith(3, [verdict1])];
  const known = reportBlocksIn(beforeResume, "ses_c1");
  expect(known).toEqual([verdict1]);
  // The resumed run is held: the root's newest request carries only the first run's verdict. Any report about the child (the
  // condition before this fix) is already there; no report of the new run is.
  const pending = [...beforeResume, requestWith(5, [verdict1, held2])];
  expect(reportsIn(pending, "ses_c1")).toEqual([verdict1]);
  expect(newReportsIn(pending, "ses_c1", known)).toEqual([]);
  const delivered = [...pending, requestWith(7, [verdict1, held2, verdict2])];
  expect(newReportsIn(delivered, "ses_c1", known)).toEqual([verdict2]);
  // A fresh child (nothing known) is waited for as before: any report about it.
  expect(newReportsIn(delivered, "ses_c1", [])).toEqual([verdict1, verdict2]);
  expect(newReportsIn(pending, "ses_c1", [])).toEqual([verdict1]);
  // Counted per text: an unheld run whose report repeats the earlier one word for word is new; a known report gone from the history is no new one.
  const result = "<background-result kind=\"subagent\" sessionID=\"ses_c1\">CHILD_OK</background-result>";
  expect(newReportsIn([requestWith(9, [result])], "ses_c1", [result])).toEqual([]);
  expect(newReportsIn([requestWith(9, [result, result])], "ses_c1", [result])).toEqual([result]);
  expect(newReportsIn([requestWith(9, [held2])], "ses_c1", [verdict1])).toEqual([]);
});

/** `ReplyOverride.usage`: a rule scripts the usage one reply reports (the goal smoke's token cap); every other reply keeps the default. */
it("a reply rule's usage is what the provider reports, on the JSON and the streamed reply; other replies keep body/4 input and 5 output", async () => {
  const provider = new RoutingProvider();
  provider.replyRules.push(request => (request.lastText.includes("SCRIPTED_USAGE") ? { text: "scripted", usage: { input: 790_123, output: 9_877 } } : undefined));
  const base = await provider.start();
  try {
    const post = (text: string, stream: boolean) => fetch(`${base}/messages`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", stream, messages: [{ role: "user", content: [{ type: "text", text }] }] }),
    });
    const scripted = await post("SCRIPTED_USAGE one", false);
    expect((await scripted.json() as { usage: unknown }).usage).toEqual({ input_tokens: 790_123, output_tokens: 9_877 });
    const streamed = await (await post("SCRIPTED_USAGE two", true)).text();
    expect(streamed).toContain(`"usage":{"input_tokens":790123,"output_tokens":9877}`);
    expect(provider.requests.map(r => r.reportedUsage)).toEqual([{ input: 790_123, output: 9_877 }, { input: 790_123, output: 9_877 }]);
    const plain = await post("an ordinary reply", false);
    const defaults = (await plain.json() as { usage: { input_tokens: number; output_tokens: number } }).usage;
    expect(defaults.output_tokens).toBe(5);
    expect(defaults.input_tokens).toBe(provider.requests[2]!.inputTokens);
    expect(provider.requests[2]!.reportedUsage).toBeUndefined();
    expect(provider.errors).toEqual([]);
  } finally {
    await provider.stop();
  }
});

it("GET /v1/models: 404 while no list is configured, the OpenAI-shaped list once one is; every request is recorded without the header's value", async () => {
  const provider = new RoutingProvider();
  const base = await provider.start();
  try {
    expect(base.endsWith("/v1")).toBe(true);
    // Default: the route answers as it always did (404) and the GET is recorded, header values never.
    const unlisted = await fetch(`${base}/models`, { headers: { authorization: `Bearer ${SMOKE_API_KEY}` } });
    expect(unlisted.status).toBe(404);
    expect(provider.modelListings).toEqual([
      { seq: 0, path: "/v1/models", answered: false, authorization: "bearer", configuredKey: true, hasXApiKey: false, hasAnthropicVersion: false },
    ]);

    provider.listedModelIds = ["claude-sonnet-5-5", "claude-opus-5-5"];
    const listed = await fetch(`${base}/models`, { headers: { authorization: `Bearer ${SMOKE_API_KEY}` } });
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual({ object: "list", data: [{ id: "claude-sonnet-5-5", object: "model" }, { id: "claude-opus-5-5", object: "model" }] });
    await fetch(`${base}/models`);
    await fetch(`${base}/models`, { headers: { authorization: "Bearer another-key", "x-api-key": "k", "anthropic-version": "2023-06-01" } });
    await fetch(`${base}/models`, { headers: { authorization: "Basic abc" } });
    expect(provider.modelListings.slice(1)).toEqual([
      { seq: 1, path: "/v1/models", answered: true, authorization: "bearer", configuredKey: true, hasXApiKey: false, hasAnthropicVersion: false },
      { seq: 2, path: "/v1/models", answered: true, authorization: "absent", configuredKey: false, hasXApiKey: false, hasAnthropicVersion: false },
      { seq: 3, path: "/v1/models", answered: true, authorization: "bearer", configuredKey: false, hasXApiKey: true, hasAnthropicVersion: true },
      { seq: 4, path: "/v1/models", answered: true, authorization: "other", configuredKey: false, hasXApiKey: false, hasAnthropicVersion: false },
    ]);
    // No header value is kept anywhere in the record.
    expect(JSON.stringify(provider.modelListings)).not.toContain(SMOKE_API_KEY);
    expect(JSON.stringify(provider.modelListings)).not.toContain("another-key");
    // Not a model request: nothing else is recorded, and any other GET stays a 404.
    expect(provider.requests).toEqual([]);
    expect((await fetch(`${base}/other`)).status).toBe(404);
    expect(provider.modelListings).toHaveLength(5);
  } finally {
    await provider.stop();
  }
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
