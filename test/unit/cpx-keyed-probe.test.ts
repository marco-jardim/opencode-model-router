// #189 keyed (real-provider) lane of the cpx cache-prefix smoke: the pure helpers (test/smoke/helpers/cpx-keyed.ts), the in-host
// induction/recorder plugin (test/smoke/helpers/cpx-keyed-plugin.ts) and the CPX front's opt-in upstream pass-through, all without a
// host or a network beyond loopback: credentials pass through to the upstream and never reach a record.
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  REDACTED, SCRIPTED_SERVER_TOOL, blockKind, diffSnapshots, hasServerToolResult, hasServerToolUse, messageKinds, realDataHome, redactHeaders, scriptedServerToolAnswer, scrubDeep,
  secretHeaderNames, serverBlocks, snapshotTree, summarizeAnthropicAnswer, upstreamHeaders, upstreamUrl, withServerTool, writeKeyedPlugin,
} from "../smoke/helpers/cpx-keyed";
import { induce, isTail, keyedPlugin, shapeOf } from "../smoke/helpers/cpx-keyed-plugin";
import { CpxFront } from "../smoke/helpers/cpx-scripted-provider";

const SECRET = "sk-ant-oat01-THISISNOTAREALTOKEN_0123456789abcdef";
const scratch: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) { s.closeAllConnections(); await new Promise<void>(resolve => s.close(() => resolve())); }
  for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true });
});
const temp = async (): Promise<string> => { const dir = await mkdtemp(path.join(tmpdir(), "cpx-keyed-unit-")); scratch.push(dir); return dir; };

describe("header redaction and the upstream request", () => {
  const headers: IncomingHttpHeaders = {
    authorization: `Bearer ${SECRET}`, "x-api-key": SECRET, "proxy-authorization": "Basic abc", cookie: "a=b", "x-goog-api-key": "k", "x-refresh-token": "t",
    "anthropic-beta": "oauth-2025-04-20", "anthropic-version": "2023-06-01", "user-agent": "opencode", "x-proof-session": "ses_1", "x-proof-kind": "primary",
    host: "127.0.0.1:1234", connection: "keep-alive", "content-length": "10", "transfer-encoding": "chunked", "accept-encoding": "gzip, br", "content-type": "application/json",
  };
  it("keeps every credential-shaped header's name and replaces its value", () => {
    const out = redactHeaders(headers);
    for (const name of ["authorization", "x-api-key", "proxy-authorization", "cookie", "x-goog-api-key", "x-refresh-token"]) expect(out[name]).toBe(REDACTED);
    expect(out["anthropic-beta"]).toBe("oauth-2025-04-20");
    expect(out["x-proof-session"]).toBe("ses_1");
    expect(JSON.stringify(out)).not.toContain(SECRET);
    expect(secretHeaderNames(headers)).toEqual(["authorization", "cookie", "proxy-authorization", "x-api-key", "x-goog-api-key", "x-refresh-token"]);
  });
  it("forwards the host's own headers (its credential included) without hop-by-hop, x-proof-* or accept-encoding", () => {
    const out = upstreamHeaders(headers);
    expect(out.authorization).toBe(`Bearer ${SECRET}`);
    expect(out["x-api-key"]).toBe(SECRET);
    expect(out["anthropic-beta"]).toBe("oauth-2025-04-20");
    for (const name of ["host", "connection", "content-length", "transfer-encoding", "accept-encoding", "x-proof-session", "x-proof-kind"]) expect(out).not.toHaveProperty(name);
  });
  it("resolves the request path on a bare https origin only (http on loopback for tests); it never leaves the origin", () => {
    expect(upstreamUrl("https://api.anthropic.com", "/v1/messages?beta=true").href).toBe("https://api.anthropic.com/v1/messages?beta=true");
    expect(upstreamUrl("https://api.anthropic.com/", "v1/messages").href).toBe("https://api.anthropic.com/v1/messages");
    expect(upstreamUrl("http://127.0.0.1:9", "/v1/messages").href).toBe("http://127.0.0.1:9/v1/messages");
    expect(() => upstreamUrl("http://api.anthropic.com", "/v1/messages")).toThrow(/must be https/);
    expect(() => upstreamUrl("https://user:pw@api.anthropic.com", "/v1/messages")).toThrow(/credentials/);
    expect(() => upstreamUrl("https://api.anthropic.com/v1", "/messages")).toThrow(/bare origin/);
    expect(() => upstreamUrl("https://api.anthropic.com", "//evil.example/v1/messages")).toThrow(/leaves the upstream origin/);
    expect(() => upstreamUrl("https://api.anthropic.com", "/v1/files")).toThrow(/not a forwarded Anthropic API path/);
    expect(() => upstreamUrl("https://api.anthropic.com", "/v1/messages?x=1")).toThrow(/not a forwarded Anthropic API path/);
  });
});

describe("Anthropic block classification: server-tool blocks apart from the client's tool_use / tool_result", () => {
  it("classifies every block type", () => {
    const kinds = ["text", "tool_use", "tool_result", "server_tool_use", "mcp_tool_use", "web_search_tool_result", "web_fetch_tool_result", "code_execution_tool_result", "mcp_tool_result", "thinking", "redacted_thinking", "image", "document", "video", "citations_delta"]
      .map(type => blockKind({ type }));
    expect(kinds).toEqual(["text", "tool_use", "tool_result", "server_tool_use", "server_tool_use", "server_tool_result", "server_tool_result", "server_tool_result", "server_tool_result", "thinking", "thinking", "media", "media", "media", "other"]);
    expect(blockKind(null)).toBe("other");
    expect(blockKind({ type: 3 })).toBe("other");
  });
  it("reports server-tool messages and blocks, a client tool_result is not one", () => {
    const assistant = { role: "assistant", content: [{ type: "server_tool_use", id: "srvtoolu_1", name: "web_search" }, { type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: [], cache_control: { type: "ephemeral" } }, { type: "text", text: "ok" }] };
    const client = { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "x" }] };
    expect(messageKinds(assistant)).toEqual(["server_tool_use", "server_tool_result", "text"]);
    expect(messageKinds({ role: "user", content: "plain" })).toEqual(["text"]);
    expect(messageKinds({ role: "user", content: "" })).toEqual([]);
    expect(hasServerToolResult(assistant) && hasServerToolUse(assistant)).toBe(true);
    expect(hasServerToolResult(client) || hasServerToolUse(client)).toBe(false);
    expect(serverBlocks({ messages: [client, assistant] })).toEqual([
      { message: 1, part: 0, type: "server_tool_use", kind: "server_tool_use", marked: false },
      { message: 1, part: 1, type: "web_search_tool_result", kind: "server_tool_result", marked: true },
    ]);
    expect(serverBlocks("not a body")).toEqual([]);
  });
});

describe("withServerTool", () => {
  const tool = { type: "web_search_20250305", name: "web_search", max_uses: 1 };
  it("appends the tool, keeps the tools key in place and never mutates the host's body", () => {
    const body = { model: "m", tools: [{ name: "read" }], stream: true };
    const before = JSON.stringify(body);
    const out = withServerTool(body, tool)!;
    expect(JSON.stringify(out)).toBe(JSON.stringify({ model: "m", tools: [{ name: "read" }, tool], stream: true }));
    expect(JSON.stringify(body)).toBe(before);
  });
  it("creates tools when absent; leaves a body that already declares it, or a non-object, alone", () => {
    expect(withServerTool({ model: "m" }, tool)).toEqual({ model: "m", tools: [tool] });
    expect(withServerTool({ tools: [{ name: "web_search" }] }, tool)).toBeUndefined();
    expect(withServerTool("raw", tool)).toBeUndefined();
  });
});

describe("summarizeAnthropicAnswer", () => {
  const sse = [
    ["message_start", { message: { usage: { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 5 } } }],
    ["content_block_start", { index: 0, content_block: { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: {} } }],
    ["content_block_stop", { index: 0 }],
    ["content_block_start", { index: 1, content_block: { type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: [] } }],
    ["content_block_start", { index: 2, content_block: { type: "text", text: "" } }],
    ["content_block_delta", { index: 2, delta: { type: "text_delta", text: "Open" } }],
    ["content_block_delta", { index: 2, delta: { type: "text_delta", text: "Code." } }],
    ["message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 7, server_tool_use: { web_search_requests: 1 } } }],
    ["message_stop", {}],
  ].map(([type, data]) => `event: ${String(type)}\ndata: ${JSON.stringify({ type, ...(data as object) })}\n\n`).join("") + "data: not json\n\n";
  it("summarizes a stream: blocks in order (server blocks classified), merged usage, stop reason, text, request id", () => {
    expect(summarizeAnthropicAnswer(200, { "content-type": "text/event-stream", "request-id": "req_1" }, sse)).toEqual({
      status: 200, requestId: "req_1", stopReason: "end_turn", text: "OpenCode.",
      blocks: [{ index: 0, type: "server_tool_use", kind: "server_tool_use", name: "web_search" }, { index: 1, type: "web_search_tool_result", kind: "server_tool_result" }, { index: 2, type: "text", kind: "text" }],
      usage: { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 5, output_tokens: 7, server_tool_use: { web_search_requests: 1 } },
    });
  });
  it("summarizes a JSON message, an error envelope (stream or JSON), a non-JSON error, and flags a truncated capture", () => {
    expect(summarizeAnthropicAnswer(200, { "content-type": "application/json" }, JSON.stringify({ type: "message", content: [{ type: "text", text: "hi" }], stop_reason: "end_turn", usage: { input_tokens: 1 } })))
      .toEqual({ status: 200, blocks: [{ index: 0, type: "text", kind: "text" }], stopReason: "end_turn", usage: { input_tokens: 1 }, text: "hi" });
    expect(summarizeAnthropicAnswer(401, { "content-type": "application/json" }, JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } })).error)
      .toEqual({ type: "authentication_error", message: "invalid x-api-key" });
    expect(summarizeAnthropicAnswer(200, { "content-type": "text/event-stream" }, `event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } })}\n\n`).error)
      .toEqual({ type: "overloaded_error", message: "Overloaded" });
    expect(summarizeAnthropicAnswer(502, {}, "<html>bad gateway</html>").error).toEqual({ message: "<html>bad gateway</html>" });
    expect(summarizeAnthropicAnswer(200, { "content-type": "text/event-stream" }, "", true).truncated).toBe(true);
  });
});

describe("scriptedServerToolAnswer: the wire shape @opencode/ai 2.3.2 parses as a provider-executed call and result", () => {
  type Frame = { event: string; data: Record<string, any> };
  const frames = (body: string): Frame[] => body.split("\n\n").filter(Boolean).map(chunk => {
    const [event, data] = chunk.split("\n");
    expect(event).toMatch(/^event: /);
    expect(data).toMatch(/^data: /);
    return { event: event!.slice("event: ".length), data: JSON.parse(data!.slice("data: ".length)) as Record<string, any> };
  });
  it("streams server_tool_use (index + id at start, input as input_json_delta), the result whole at start, then text and end_turn", () => {
    const answer = scriptedServerToolAnswer({ index: 7, model: "claude-opus-4-7", stream: true, query: "q", text: "Done." });
    expect(answer.status).toBe(200);
    expect(answer.headers["content-type"]).toBe("text/event-stream");
    const f = frames(answer.body);
    expect(f.map(x => x.event)).toEqual([
      "message_start", "ping", "content_block_start", "content_block_delta", "content_block_stop", "content_block_start", "content_block_stop",
      "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop",
    ]);
    for (const x of f) expect(x.data.type).toBe(x.event);
    expect(f[0]!.data.message).toEqual({ id: "msg_cpx_server_7", type: "message", role: "assistant", model: "claude-opus-4-7", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } });
    // :1032-1058: a tool stream starts only with an index and an id; an empty input object waits for input_json_delta.
    expect(f[2]!.data).toEqual({ type: "content_block_start", index: 0, content_block: { type: "server_tool_use", id: "srvtoolu_cpx_7", name: "web_search", input: {} } });
    // scrubToolCallID (:459) keeps [a-zA-Z0-9_-]: the replayed server_tool_use id and the result's tool_use_id stay equal.
    expect(f[2]!.data.content_block.id).toMatch(/^[a-zA-Z0-9_-]+$/);
    expect(f[3]!.data).toEqual({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"query":"q"}' } });
    // :1102-1106 via :1010-1024: the result block arrives whole; a known result type (:153-157), not an error payload (:1013-1014).
    const result = f[5]!.data;
    expect(result.index).toBe(1);
    expect(result.content_block.type).toBe(SCRIPTED_SERVER_TOOL.resultType);
    expect(["web_search_tool_result", "code_execution_tool_result", "web_fetch_tool_result"]).toContain(result.content_block.type);
    expect(result.content_block.tool_use_id).toBe("srvtoolu_cpx_7");
    expect(Array.isArray(result.content_block.content)).toBe(true);
    expect(result.content_block.content[0]).toMatchObject({ type: "web_search_result", url: "https://example.com/cpx-scripted-result" });
    expect(f[7]!.data).toEqual({ type: "content_block_start", index: 2, content_block: { type: "text", text: "" } });
    expect(f[8]!.data).toEqual({ type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "Done." } });
    expect([f[4], f[6], f[9]].map(x => x!.data.index)).toEqual([0, 1, 2]);
    expect(f[10]!.data).toEqual({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5, server_tool_use: { web_search_requests: 1 } } });
    // The keyed lane's summary reads it as it reads a real answer.
    expect(summarizeAnthropicAnswer(answer.status, answer.headers, answer.body)).toEqual({
      status: 200, stopReason: "end_turn", text: "Done.",
      blocks: [{ index: 0, type: "server_tool_use", kind: "server_tool_use", name: "web_search" }, { index: 1, type: "web_search_tool_result", kind: "server_tool_result" }, { index: 2, type: "text", kind: "text" }],
      usage: { input_tokens: 10, output_tokens: 5, server_tool_use: { web_search_requests: 1 } },
    });
  });
  it("answers a non-streamed request with the same content as one JSON message; ids follow the index; defaults apply", () => {
    const answer = scriptedServerToolAnswer({ index: 2, stream: false });
    expect(answer.headers["content-type"]).toBe("application/json");
    const message = JSON.parse(answer.body) as Record<string, any>;
    expect(message.stop_reason).toBe("end_turn");
    expect(message.content.map((b: { type: string }) => b.type)).toEqual(["server_tool_use", "web_search_tool_result", "text"]);
    expect(message.content[0]).toEqual({ type: "server_tool_use", id: "srvtoolu_cpx_2", name: "web_search", input: { query: "OpenCode AI coding agent" } });
    expect(message.content[1].tool_use_id).toBe("srvtoolu_cpx_2");
    expect(message.usage).toEqual({ input_tokens: 10, output_tokens: 5, server_tool_use: { web_search_requests: 1 } });
    expect(summarizeAnthropicAnswer(200, answer.headers, answer.body).blocks.map(b => b.kind)).toEqual(["server_tool_use", "server_tool_result", "text"]);
  });
});

describe("records: scrubbing, data home, tree snapshots, plugin wrapper", () => {
  it("scrubDeep removes token shapes from every string and redacts credential-named keys", () => {
    const out = JSON.stringify(scrubDeep({ log: [`sent Bearer ${SECRET}`, { "x-api-key": SECRET, authorization: REDACTED, keep: "anthropic-beta" }], n: 3 }));
    expect(out).not.toContain(SECRET);
    expect(out).toContain('"x-api-key":"<redacted>"');
    expect(out).toContain('"keep":"anthropic-beta"');
    expect(out).toContain('"n":3');
  });
  it("realDataHome takes XDG_DATA_HOME, else <home>/.local/share", () => {
    expect(realDataHome({ XDG_DATA_HOME: path.join("x", "data") }, "h")).toBe(path.join("x", "data"));
    expect(realDataHome({ XDG_DATA_HOME: "" }, "h")).toBe(path.join("h", ".local", "share"));
    expect(realDataHome({}, "h")).toBe(path.join("h", ".local", "share"));
  });
  it("snapshots metadata only and diffs added / removed / changed files (a directory's own mtime is not a change)", async () => {
    const root = await temp();
    await mkdir(path.join(root, "log", "deep", "deeper"), { recursive: true });
    await writeFile(path.join(root, "auth.json"), "{}");
    await writeFile(path.join(root, "gone.txt"), "x");
    await writeFile(path.join(root, "log", "a.log"), "1");
    await writeFile(path.join(root, "log", "deep", "deeper", "too-deep.txt"), "1");
    const before = await snapshotTree(root, 3);
    expect([...before.entries.keys()]).toEqual(["auth.json", "gone.txt", "log", "log/a.log", "log/deep", "log/deep/deeper"]);
    await writeFile(path.join(root, "log", "a.log"), "12");
    await writeFile(path.join(root, "log", "b.log"), "new");
    await rm(path.join(root, "gone.txt"));
    await utimes(path.join(root, "log"), new Date(), new Date(Date.now() + 5000));
    const after = await snapshotTree(root, 3);
    expect(diffSnapshots(before.entries, after.entries)).toEqual({ added: ["log/b.log"], removed: ["gone.txt"], changed: ["log/a.log"] });
    expect((await snapshotTree(root, 3, 2)).truncated).toBe(true);
    expect((await snapshotTree(path.join(root, "missing"))).entries.size).toBe(0);
  });
  it("writes the plugin wrapper: package.json exports server.mjs, which imports cpx-keyed-plugin.ts by URL with the literal config", async () => {
    const dir = await temp();
    const config = { id: "cpx-keyed-pre", role: "pre" as const, out: path.join(dir, "pre.jsonl"), rules: [{ marker: "M", mode: "blank-assistant" as const }] };
    const plugin = await writeKeyedPlugin(dir, config);
    expect(plugin).toBe(path.join(dir, "cpx-keyed-pre"));
    expect(JSON.parse(await readFile(path.join(plugin, "package.json"), "utf8"))).toEqual({ name: "cpx-keyed-pre", type: "module", exports: { ".": "./server.mjs", "./server": "./server.mjs" } });
    const url = pathToFileURL(path.resolve(__dirname, "..", "smoke", "helpers", "cpx-keyed-plugin.ts")).href;
    expect(await readFile(path.join(plugin, "server.mjs"), "utf8")).toBe(`import { keyedPlugin } from ${JSON.stringify(url)};\nexport default keyedPlugin(${JSON.stringify(config)});\n`);
  });
});

describe("the in-host plugin: shapes and inductions", () => {
  class HostMessage { constructor(readonly role: string, readonly content: unknown[], readonly id: string) {} }
  const tail = { role: "user", content: [{ type: "text", text: "<router-state>\nRoute hint: x\n</router-state>" }] };
  it("shapes messages: tail, cache hints, provider-executed parts", () => {
    expect(isTail(tail)).toBe(true);
    expect(isTail({ role: "assistant", content: tail.content })).toBe(false);
    expect(shapeOf([new HostMessage("assistant", [{ type: "tool-call", name: "web_search", providerExecuted: true }, { type: "tool-result", name: "web_search", providerExecuted: true, cache: { type: "ephemeral" } }], "a"), tail, "junk"])).toEqual([
      { role: "assistant", tail: false, parts: [{ type: "tool-call", cache: false, providerExecuted: true, name: "web_search" }, { type: "tool-result", cache: true, providerExecuted: true, name: "web_search" }] },
      { role: "user", tail: true, parts: [{ type: "text", cache: false }] },
      { role: "?", tail: false, parts: [] },
    ]);
  });
  it("blank-assistant: appends a blank assistant message only when the last message is the marked user turn", () => {
    const messages = [new HostMessage("user", [{ type: "text", text: "ask\nMARK" }], "u1")];
    const done = induce(messages, "blank-assistant", "MARK");
    expect(done.record).toEqual({ applied: true, mode: "blank-assistant", appendedAt: 1 });
    expect(done.messages).toEqual([messages[0], { role: "assistant", content: [{ type: "text", text: " " }] }]);
    expect(done.messages![0]).toBe(messages[0]);
    expect(induce(messages, "blank-assistant", "OTHER")).toEqual({ messages: undefined, record: { applied: false, reason: "no-marker" } });
    expect(induce([...messages, new HostMessage("assistant", [{ type: "text", text: "MARK" }], "a1")], "blank-assistant", "MARK").messages).toBeUndefined();
    expect(induce([], "blank-assistant", "MARK").messages).toBeUndefined();
  });
  it("server-last: cuts after the last assistant message with a provider-executed result and drops its text; prototype kept, input untouched", () => {
    const server = new HostMessage("assistant", [{ type: "tool-call", providerExecuted: true }, { type: "tool-result", providerExecuted: true }, { type: "text", text: "answer" }], "a1");
    const messages = [new HostMessage("user", [{ type: "text", text: "search" }], "u1"), server, new HostMessage("user", [{ type: "text", text: "next" }], "u2"), new HostMessage("assistant", [{ type: "text", text: "ok" }], "a2"), new HostMessage("user", [{ type: "text", text: "go MARK" }], "u3")];
    const snapshot = JSON.stringify(messages);
    const done = induce(messages, "server-last", "MARK");
    expect(done.record).toEqual({ applied: true, mode: "server-last", assistantAt: 1, droppedAfter: 3, removedTextParts: 1 });
    expect(done.messages).toHaveLength(2);
    const cut = done.messages![1] as HostMessage;
    expect(cut).toBeInstanceOf(HostMessage);
    expect(cut.id).toBe("a1");
    expect(cut.content).toEqual([{ type: "tool-call", providerExecuted: true }, { type: "tool-result", providerExecuted: true }]);
    expect(JSON.stringify(messages)).toBe(snapshot);
    const client = [new HostMessage("assistant", [{ type: "tool-result" }], "a"), new HostMessage("user", [{ type: "text", text: "MARK" }], "u")];
    expect(induce(client, "server-last", "MARK")).toEqual({ messages: undefined, record: { applied: false, mode: "server-last", reason: "no assistant message with a provider-executed tool-result" } });
  });
  it("keyedPlugin: pre applies the first matching rule and logs it; post logs the router's output; a failing hook never throws", async () => {
    const dir = await temp();
    const hooks: Array<(e: { sessionID?: unknown; agent?: unknown; messages?: unknown }) => void | Promise<void>> = [];
    const ctx = { session: { hook: async (_name: "context", fn: (e: { sessionID?: unknown; agent?: unknown; messages?: unknown }) => void | Promise<void>) => { hooks.push(fn); } } };
    const pre = keyedPlugin({ id: "cpx-keyed-pre", role: "pre", out: path.join(dir, "pre.jsonl"), rules: [{ marker: "NOPE", mode: "server-last" }, { marker: "MARK", mode: "blank-assistant" }] });
    const post = keyedPlugin({ id: "cpx-keyed-post", role: "post", out: path.join(dir, "post.jsonl") });
    expect(pre.id).toBe("cpx-keyed-pre");
    await pre.setup(ctx);
    await post.setup(ctx);
    const event: { sessionID?: unknown; agent?: unknown; messages?: unknown } = { sessionID: "ses_1", agent: "build", messages: [{ role: "user", content: [{ type: "text", text: "MARK" }] }] };
    for (const hook of hooks) await hook(event);
    expect(event.messages).toHaveLength(2);
    await hooks[0]!({ sessionID: "ses_1", messages: [{ role: "user", content: [{ type: "text", text: "plain" }] }] });
    await hooks[0]!({ sessionID: "ses_2", get messages(): unknown { throw new Error("boom"); } });
    const lines = async (file: string) => (await readFile(file, "utf8")).trim().split("\n").map(l => JSON.parse(l) as Record<string, unknown>);
    const preLines = await lines(path.join(dir, "pre.jsonl"));
    expect(preLines.map(l => l.kind)).toEqual(["started", "induction", "plugin-error"]);
    expect(preLines[1]).toMatchObject({ sessionID: "ses_1", n: 1, agent: "build", marker: "MARK", applied: true, mode: "blank-assistant", appendedAt: 1 });
    const postLines = await lines(path.join(dir, "post.jsonl"));
    expect(postLines.map(l => l.kind)).toEqual(["started", "router-output"]);
    expect(postLines[1]).toMatchObject({ sessionID: "ses_1", n: 1, shape: [{ role: "user", tail: false }, { role: "assistant", tail: false }] });
  });
});

describe("CpxFront upstream pass-through (keyed lane)", () => {
  /** A loopback stand-in for the real provider: records what it received, answers an SSE stream. */
  async function upstream(): Promise<{ origin: string; got: Array<{ url?: string; headers: IncomingHttpHeaders; body: string }> }> {
    const got: Array<{ url?: string; headers: IncomingHttpHeaders; body: string }> = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", c => chunks.push(Buffer.from(c)));
      req.on("end", () => {
        got.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
        res.writeHead(200, { "content-type": "text/event-stream", "request-id": "req_up" });
        res.end(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 3 } } })}\n\nevent: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } })}\n\n`);
      });
    });
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
    return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, got };
  }
  it("forwards the host's credential upstream only, records it <redacted>, summarizes the answer and streams it back unchanged", async () => {
    const up = await upstream();
    const front = new CpxFront({ upstream: { origin: up.origin, rewriteBody: r => ({ ...(r.body as object), tools: [{ name: "web_search" }] }) } });
    const base = await front.start("http://127.0.0.1:1/v1");
    try {
      const host = { model: "claude-haiku-4-5", messages: [{ role: "user", content: "hi" }] };
      const answer = await fetch(`${base}/messages?beta=true`, {
        method: "POST", body: JSON.stringify(host),
        headers: { "content-type": "application/json", authorization: `Bearer ${SECRET}`, "x-api-key": SECRET, "anthropic-beta": "oauth-2025-04-20", "x-proof-session": "ses_1", "x-proof-kind": "primary", "accept-encoding": "gzip" },
      });
      const text = await answer.text();
      expect(answer.status).toBe(200);
      expect(text).toContain("message_delta");
      expect(up.got).toHaveLength(1);
      const sent = up.got[0]!;
      expect(sent.url).toBe("/v1/messages?beta=true");
      expect(sent.headers.authorization).toBe(`Bearer ${SECRET}`);
      expect(sent.headers["x-api-key"]).toBe(SECRET);
      expect(sent.headers["anthropic-beta"]).toBe("oauth-2025-04-20");
      expect(sent.headers["accept-encoding"]).toBe("identity");
      expect(Object.keys(sent.headers).filter(n => n.startsWith("x-proof-"))).toEqual([]);
      expect(JSON.parse(sent.body)).toEqual({ ...host, tools: [{ name: "web_search" }] });
      const recorded = front.requests[0]!;
      expect(recorded).toMatchObject({ served: "forwarded", rewritten: true, body: host });
      expect(recorded.headers.authorization).toBe(REDACTED);
      expect(recorded.headers["x-api-key"]).toBe(REDACTED);
      expect(recorded.headers["x-proof-session"]).toBe("ses_1");
      expect(recorded.upstream).toEqual({ status: 200, requestId: "req_up", stopReason: "end_turn", blocks: [], usage: { input_tokens: 3, output_tokens: 1 } });
      expect(JSON.stringify(front.requests)).not.toContain(SECRET);
    } finally { await front.stop(); }
  });
  it("answerNext (scripted lane): sends the raw answer once to the matching request, byte for byte (no cache-usage rewrite), then forwards", async () => {
    const inner = await upstream();
    const front = new CpxFront({ cacheUsage: { read: 1, creation: 2 } });
    const base = await front.start(`${inner.origin}/v1`);
    const sent: string[] = [];
    front.answerNext(r => { const a = scriptedServerToolAnswer({ index: r.index, stream: true }); sent.push(a.body); return a; }, { times: 1, when: r => r.headers["x-proof-kind"] === "primary" });
    const post = (kind: string) => fetch(`${base}/messages`, { method: "POST", body: JSON.stringify({ model: "m", stream: true }), headers: { "content-type": "application/json", "x-proof-kind": kind } });
    try {
      const title = await post("title");
      await title.text();
      const scripted = await post("primary");
      expect(scripted.headers.get("content-type")).toBe("text/event-stream");
      expect(await scripted.text()).toBe(sent[0]);
      const after = await post("primary");
      await after.text();
      expect(front.requests.map(r => r.served)).toEqual(["forwarded", "scripted", "forwarded"]);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain('"srvtoolu_cpx_1"');
      expect(inner.got).toHaveLength(2);
      expect(front.pendingReplies).toBe(0);
      expect(() => front.answerNext(() => ({ status: 200, headers: {}, body: "" }), { times: 0 })).toThrow(/positive integer/);
    } finally { await front.stop(); }
  });
  it("still answers queued replies itself (nothing forwarded), and refuses a non-loopback http origin with a 502", async () => {
    const up = await upstream();
    const front = new CpxFront({ upstream: { origin: up.origin } });
    const base = await front.start("http://127.0.0.1:1/v1");
    front.replyNext({ text: "LOCAL" }, { times: Infinity, when: r => r.headers["x-proof-kind"] !== "primary" });
    try {
      const local = await fetch(`${base}/messages`, { method: "POST", body: JSON.stringify({ model: "m" }), headers: { "content-type": "application/json", "x-proof-kind": "title" } });
      expect(await local.text()).toContain("LOCAL");
      expect(up.got).toHaveLength(0);
      expect(front.requests[0]!.served).toBe("scripted");
      front.options = { upstream: { origin: "http://api.anthropic.com" } };
      const refused = await fetch(`${base}/messages`, { method: "POST", body: "{}", headers: { "content-type": "application/json", "x-proof-kind": "primary" } });
      expect(refused.status).toBe(502);
      expect(front.frontErrors.join("\n")).toMatch(/must be https/);
      expect(up.got).toHaveLength(0);
    } finally { await front.stop(); }
  });
});
