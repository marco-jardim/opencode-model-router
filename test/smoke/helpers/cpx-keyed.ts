/** #189 keyed (real-provider) lane of the cpx cache-prefix smoke: the pure helpers (header redaction, upstream URL and headers, Anthropic
 * block classification, server-tool injection, answer summary, secret scrubbing) and the writer of the in-host plugin wrapper. No host, no
 * network: unit-tested in test/unit/cpx-keyed-probe.test.ts. Credentials only ever pass THROUGH the CPX front to the upstream; every
 * record built here carries `<redacted>` in their place.
 */
import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import type { IncomingHttpHeaders, OutgoingHttpHeaders } from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { scrubText } from "../../../src/guard/scrub";
import type { KeyedPluginConfig } from "./cpx-keyed-plugin";

type Rec = Record<string, unknown>;
const isRec = (value: unknown): value is Rec => typeof value === "object" && value !== null && !Array.isArray(value);

// ------------------------------------------------------------------------------------------------ headers ----
export const REDACTED = "<redacted>";
/** Header names whose value is a credential (or may carry one): recorded as {@link REDACTED}, never with their value. */
const SECRET_HEADER = /^(authorization|proxy-authorization|x-api-key|api-key|cookie|set-cookie)$|token|secret|password|credential|api[-_]?key/i;
export const isSecretHeader = (name: string): boolean => SECRET_HEADER.test(name);
/** A copy of `headers` for the record: every credential-shaped header keeps its name, its value becomes {@link REDACTED}. */
export function redactHeaders(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  return Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, isSecretHeader(name) ? REDACTED : value]));
}
/** Names of the credential-shaped headers present (what kind of credential the host sent, without its value). */
export const secretHeaderNames = (headers: IncomingHttpHeaders): string[] => Object.keys(headers).filter(isSecretHeader).sort();

const HOP = new Set(["host", "connection", "content-length", "transfer-encoding", "keep-alive", "upgrade", "te", "trailer", "proxy-connection"]);
/** The headers the front sends upstream: the host's own (credentials included: they go to the upstream only) minus hop-by-hop headers,
 * the harness's `x-proof-*` tags and `accept-encoding` (the caller asks for `identity`, so the answer can be summarized). */
export function upstreamHeaders(headers: IncomingHttpHeaders): OutgoingHttpHeaders {
  return Object.fromEntries(Object.entries(headers).filter(([name, value]) => value !== undefined && !HOP.has(name) && !name.startsWith("x-proof-") && name !== "accept-encoding")) as OutgoingHttpHeaders;
}

/** The Anthropic API paths the keyed lane forwards. The forwarded path is taken from this list, never from the request. */
const UPSTREAM_PATHS: readonly string[] = [
  "/v1/messages", "/v1/messages?beta=true", "/v1/messages/count_tokens", "/v1/messages/count_tokens?beta=true",
];

/** The upstream URL of one request: `origin` must be a bare https origin (http only on a loopback host, for tests) without credentials;
 * the request path must stay on that origin (a `//host/…` path throws) and be one of `UPSTREAM_PATHS`. */
export function upstreamUrl(origin: string, requestUrl: string): URL {
  const base = new URL(origin);
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(base.hostname);
  if (base.protocol !== "https:" && !(base.protocol === "http:" && loopback)) throw new Error(`upstream origin must be https (http only on a loopback host): ${origin}`);
  if (base.username !== "" || base.password !== "") throw new Error("upstream origin must not carry credentials");
  if (base.pathname !== "/" || base.search !== "" || base.hash !== "") throw new Error(`upstream must be a bare origin (no path, query or hash): ${origin}`);
  const requested = new URL(requestUrl.startsWith("/") ? requestUrl : `/${requestUrl}`, base.origin);
  if (requested.origin !== base.origin) throw new Error(`request path leaves the upstream origin: ${requestUrl}`);
  const path = UPSTREAM_PATHS.find((allowed) => allowed === requested.pathname + requested.search);
  if (path === undefined) throw new Error(`request path is not a forwarded Anthropic API path: ${requestUrl}`);
  return new URL(path, base.origin);
}

// ------------------------------------------------------------------------------------- Anthropic blocks ----
/** What a wire content block is. `server_tool_result` is any provider-executed result block (`web_search_tool_result`,
 * `web_fetch_tool_result`, `code_execution_tool_result`, `mcp_tool_result`, …): every `*_tool_result` except the client's `tool_result`. */
export type BlockKind = "text" | "tool_use" | "tool_result" | "server_tool_use" | "server_tool_result" | "thinking" | "media" | "other";
export function blockKind(block: unknown): BlockKind {
  const type = isRec(block) && typeof block.type === "string" ? block.type : "";
  if (type === "text") return "text";
  if (type === "tool_use") return "tool_use";
  if (type === "tool_result") return "tool_result";
  if (type === "server_tool_use" || type === "mcp_tool_use") return "server_tool_use";
  if (type.endsWith("_tool_result")) return "server_tool_result";
  if (type === "thinking" || type === "redacted_thinking") return "thinking";
  if (type === "image" || type === "document" || type === "video") return "media";
  return "other";
}
const blocksOf = (message: unknown): unknown[] => {
  if (!isRec(message)) return [];
  if (typeof message.content === "string") return message.content === "" ? [] : [{ type: "text", text: message.content }];
  return Array.isArray(message.content) ? message.content : [];
};
/** The kind of every block of a wire message (a string `content` is one text block). */
export const messageKinds = (message: unknown): BlockKind[] => blocksOf(message).map(blockKind);
export const hasServerToolResult = (message: unknown): boolean => messageKinds(message).includes("server_tool_result");
export const hasServerToolUse = (message: unknown): boolean => messageKinds(message).includes("server_tool_use");
export const hasCacheControl = (block: unknown): boolean => isRec(block) && Object.keys(block).some(k => /^cache_?control$/i.test(k));

/** Every server-tool block of a request body: message and part index, wire type, kind, and whether it carries its own `cache_control`. */
export function serverBlocks(body: unknown): Array<{ message: number; part: number; type: string; kind: BlockKind; marked: boolean }> {
  const messages = isRec(body) && Array.isArray(body.messages) ? body.messages : [];
  return messages.flatMap((m, message) => blocksOf(m).flatMap((b, part) => {
    const kind = blockKind(b);
    return kind === "server_tool_use" || kind === "server_tool_result" ? [{ message, part, type: String((b as Rec).type), kind, marked: hasCacheControl(b) }] : [];
  }));
}

/** `body` with `tool` appended to its `tools` (the key keeps its position; created when absent). `undefined` when the body is not an
 * object or already declares a tool of that name (forward the host's bytes unchanged). Pure. */
export function withServerTool(body: unknown, tool: Rec): Rec | undefined {
  if (!isRec(body)) return undefined;
  const tools = Array.isArray(body.tools) ? body.tools : [];
  if (tools.some(t => isRec(t) && t.name === tool.name)) return undefined;
  return { ...body, tools: [...tools, tool] };
}

// --------------------------------------------------------------------------------------- answer summary ----
export interface AnswerSummary {
  status: number;
  /** Anthropic's `request-id` answer header (not a credential). */
  requestId?: string;
  stopReason?: string;
  /** Content blocks of the answer in order: type and, for tool calls, the tool name. */
  blocks: Array<{ index: number; type: string; kind: BlockKind; name?: string }>;
  /** `message_start.message.usage` merged with every `message_delta.usage` (cache_read/creation, server_tool_use included). */
  usage?: Rec;
  /** The answer's text deltas, clipped. */
  text?: string;
  error?: { type?: string; message?: string };
  /** The capture limit cut the answer: the summary covers its first part only (the host still got every byte). */
  truncated?: boolean;
}
const TEXT_MAX = 600;
/** Summarizes one Anthropic Messages answer (SSE stream or JSON body; an error envelope or a non-JSON error text). Pure, never throws. */
export function summarizeAnthropicAnswer(status: number, headers: IncomingHttpHeaders, text: string, truncated = false): AnswerSummary {
  const id = headers["request-id"];
  const summary: AnswerSummary = { status, blocks: [], ...(typeof id === "string" ? { requestId: id } : {}), ...(truncated ? { truncated } : {}) };
  let out = "";
  const block = (index: number, value: unknown): void => {
    const b = isRec(value) ? value : {};
    summary.blocks.push({ index, type: typeof b.type === "string" ? b.type : "?", kind: blockKind(b), ...(typeof b.name === "string" ? { name: b.name } : {}) });
    if (b.type === "text" && typeof b.text === "string") out += b.text;
  };
  const error = (value: unknown): void => {
    const e = isRec(value) ? value : {};
    summary.error = { ...(typeof e.type === "string" ? { type: e.type } : {}), ...(typeof e.message === "string" ? { message: e.message.slice(0, 1000) } : {}) };
  };
  const type = String(headers["content-type"] ?? "");
  if (type.includes("text/event-stream") || /^event: /m.test(text)) {
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      let event: unknown;
      try { event = JSON.parse(line.slice(5).trim()); } catch { continue; }
      if (!isRec(event)) continue;
      if (event.type === "message_start" && isRec(event.message) && isRec(event.message.usage)) summary.usage = { ...event.message.usage };
      else if (event.type === "content_block_start") block(typeof event.index === "number" ? event.index : summary.blocks.length, event.content_block);
      else if (event.type === "content_block_delta" && isRec(event.delta) && event.delta.type === "text_delta" && typeof event.delta.text === "string") out += event.delta.text;
      else if (event.type === "message_delta") {
        if (isRec(event.delta) && typeof event.delta.stop_reason === "string") summary.stopReason = event.delta.stop_reason;
        if (isRec(event.usage)) summary.usage = { ...summary.usage, ...event.usage };
      } else if (event.type === "error") error(event.error);
    }
  } else {
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { parsed = undefined; }
    if (isRec(parsed) && parsed.type === "message") {
      (Array.isArray(parsed.content) ? parsed.content : []).forEach((b, i) => block(i, b));
      if (typeof parsed.stop_reason === "string") summary.stopReason = parsed.stop_reason;
      if (isRec(parsed.usage)) summary.usage = { ...parsed.usage };
    } else if (isRec(parsed) && parsed.type === "error") error(parsed.error);
    else if (status !== 200) summary.error = { message: text.slice(0, 1000) };
  }
  if (out !== "") summary.text = out.length > TEXT_MAX ? `${out.slice(0, TEXT_MAX)}…[${out.length} chars]` : out;
  return summary;
}

// --------------------------------------------------------------------------- scripted server-tool answer ----
export interface ScriptedServerToolOptions {
  /** Makes the ids unique per request (`srvtoolu_cpx_<index>`, `msg_cpx_server_<index>`). */
  readonly index: number;
  /** Echoed in `message.model` (the request's `model`). */
  readonly model?: unknown;
  /** SSE when true (the host always streams); one JSON message otherwise. */
  readonly stream: boolean;
  readonly query?: string;
  readonly text?: string;
}
/** An HTTP answer (same shape as the front's `FaultAnswer`). */
export interface ScriptedAnswer { status: number; headers: Record<string, string>; body: string }
export const SCRIPTED_SERVER_TOOL = { name: "web_search", resultType: "web_search_tool_result" } as const;
/**
 * The scripted Anthropic answer of one web_search server-tool turn, in the wire shape the host's Anthropic Messages protocol parses
 * (@opencode/ai 2.3.2 `dist/protocols/anthropic-messages.js`): `message_start`; a `server_tool_use` block whose `content_block_start`
 * carries `index` and `id` and whose input streams as `input_json_delta` (:1032-1058 → a provider-executed tool call); the
 * `web_search_tool_result` block WHOLE in its `content_block_start` (:1102-1106 via :1010-1024 → a provider-executed tool result, the
 * payload kept for replay, which :466-496 lowers back), with `web_search_result` entries; a text block; `message_delta` with
 * `end_turn` and `usage.server_tool_use.web_search_requests` (:347). Not a real search: the payload is opaque test data. Pure.
 */
export function scriptedServerToolAnswer(options: ScriptedServerToolOptions): ScriptedAnswer {
  const id = `srvtoolu_cpx_${options.index}`;
  const query = options.query ?? "OpenCode AI coding agent";
  const text = options.text ?? "OpenCode is a coding agent.";
  const results = [{ type: "web_search_result", title: "CPX scripted search result", url: "https://example.com/cpx-scripted-result", encrypted_content: "Q1BYX1NDUklQVEVEX1JFU1VMVA", page_age: null }];
  const use = { type: "server_tool_use", id, name: SCRIPTED_SERVER_TOOL.name };
  const result = { type: SCRIPTED_SERVER_TOOL.resultType, tool_use_id: id, content: results };
  const start = { input_tokens: 10, output_tokens: 0 };
  const end = { output_tokens: 5, server_tool_use: { web_search_requests: 1 } };
  const message = { id: `msg_cpx_server_${options.index}`, type: "message", role: "assistant", model: options.model, content: [], stop_reason: null, stop_sequence: null, usage: start };
  if (!options.stream) {
    return {
      status: 200, headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...message, content: [{ ...use, input: { query } }, result, { type: "text", text }], stop_reason: "end_turn", usage: { ...start, ...end } }),
    };
  }
  const event = (type: string, data: Rec): string => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  return {
    status: 200, headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
    body: event("message_start", { message }) + event("ping", {})
      + event("content_block_start", { index: 0, content_block: { ...use, input: {} } })
      + event("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ query }) } })
      + event("content_block_stop", { index: 0 })
      + event("content_block_start", { index: 1, content_block: result })
      + event("content_block_stop", { index: 1 })
      + event("content_block_start", { index: 2, content_block: { type: "text", text: "" } })
      + event("content_block_delta", { index: 2, delta: { type: "text_delta", text } })
      + event("content_block_stop", { index: 2 })
      + event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: end })
      + event("message_stop", {}),
  };
}

// ------------------------------------------------------------------------------------------------ records ----
/** Every string of `value` through `scrubText` (src/guard/scrub.ts: API keys, bearer tokens, JWTs, `key=value` secrets), and every
 * object key that names a credential header with its value replaced by {@link REDACTED}. A deep copy; never throws on JSON data. */
export function scrubDeep(value: unknown): unknown {
  if (typeof value === "string") return scrubText(value);
  if (Array.isArray(value)) return value.map(scrubDeep);
  if (isRec(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, isSecretHeader(k) && typeof v === "string" && v !== REDACTED ? REDACTED : scrubDeep(v)]));
  return value;
}

/** The REAL OpenCode data home the keyed host reads its credential store from (`<it>/opencode/auth.json`): `XDG_DATA_HOME`, else
 * `<home>/.local/share` (as `keyedSmokeEnv()` in test/setup/smoke-tmp-guard.ts). */
export function realDataHome(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const set = env.XDG_DATA_HOME;
  return set !== undefined && set !== "" ? set : path.join(home, ".local", "share");
}

/** Path (relative to the root, `/`-separated) → size and mtime of a file or directory. */
export type TreeSnapshot = ReadonlyMap<string, { readonly size: number; readonly mtimeMs: number; readonly dir: boolean }>;
/** Metadata only (readdir + stat, never a file's content) of `root`'s tree down to `depth` levels, at most `cap` entries (`truncated`
 * when cut). A missing root is an empty snapshot. Used to report what the keyed host wrote under the real data home. */
export async function snapshotTree(root: string, depth = 3, cap = 20_000): Promise<{ entries: TreeSnapshot; truncated: boolean }> {
  const entries = new Map<string, { size: number; mtimeMs: number; dir: boolean }>();
  let truncated = false;
  const walk = async (dir: string, rel: string, level: number): Promise<void> => {
    let names: string[];
    try { names = (await readdir(dir)).sort(); } catch { return; }
    for (const name of names) {
      if (entries.size >= cap) { truncated = true; return; }
      const full = path.join(dir, name);
      const key = rel === "" ? name : `${rel}/${name}`;
      let info: Awaited<ReturnType<typeof stat>>;
      try { info = await stat(full); } catch { continue; }
      entries.set(key, { size: info.isDirectory() ? 0 : Number(info.size), mtimeMs: Number(info.mtimeMs), dir: info.isDirectory() });
      if (info.isDirectory() && level < depth) await walk(full, key, level + 1);
    }
  };
  await walk(root, "", 1);
  return { entries, truncated };
}
/** What changed between two snapshots: added, removed, and changed (size or mtime) paths, each sorted. Directories count as changed
 * only when they were added or removed (their mtime moves with any child). Pure. */
export function diffSnapshots(before: TreeSnapshot, after: TreeSnapshot): { added: string[]; removed: string[]; changed: string[] } {
  const added = [...after.keys()].filter(k => !before.has(k)).sort();
  const removed = [...before.keys()].filter(k => !after.has(k)).sort();
  const changed = [...after.entries()].filter(([k, v]) => { const was = before.get(k); return was !== undefined && !v.dir && (was.size !== v.size || was.mtimeMs !== v.mtimeMs); }).map(([k]) => k).sort();
  return { added, removed, changed };
}

/** Writes `<dir>/<config.id>/{package.json,server.mjs}`: `server.mjs` imports cpx-keyed-plugin.ts by file URL and exports
 * `keyedPlugin(<config>)`. Returns the plugin directory (absolute when `dir` is). */
export async function writeKeyedPlugin(dir: string, config: KeyedPluginConfig): Promise<string> {
  const plugin = path.join(dir, config.id);
  await mkdir(plugin, { recursive: true });
  await writeFile(path.join(plugin, "package.json"), JSON.stringify({ name: config.id, type: "module", exports: { ".": "./server.mjs", "./server": "./server.mjs" } }));
  const source = pathToFileURL(path.join(__dirname, "cpx-keyed-plugin.ts")).href;
  await writeFile(path.join(plugin, "server.mjs"), `import { keyedPlugin } from ${JSON.stringify(source)};\nexport default keyedPlugin(${JSON.stringify(config)});\n`);
  return plugin;
}
