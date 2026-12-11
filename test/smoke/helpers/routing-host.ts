/** Phase 3.2 harness: an isolated, real OpenCode v2 host (2.0.22) with THIS checkout loaded as the router plugin,
 * a scripted keyless provider and a probe plugin that records tool hooks, session events and the host's own
 * agent/model records.
 *
 * Adapted from the Phase 0.P spike harness (`test/smoke/routing-spikes.smoke.test.ts`: ScriptedHost, SpikeProvider,
 * PROBE_PLUGIN); that file is frozen evidence and is not edited. Differences:
 *  - the router plugin itself is loaded (`plugins: [ROOT, probe]`) with an override file written in the isolated HOME;
 *  - the provider also answers the grader, the `delegate` tool call and (scenario 7) the OpenAI Responses protocol;
 *  - the outcomes store is a temp directory; nothing under the real home, the real config or the live store is touched.
 *
 * Isolation (§0.6.9 / task rules): the host receives an allow-listed environment (no provider credentials, no
 * MODEL_ROUTER_* / OPENCODE_* variable of the caller), a private HOME/USERPROFILE/XDG/APPDATA/LOCALAPPDATA/TEMP, an
 * explicit `routing.outcomes.path` and a random port; its process tree is killed (on win32 member by member, never with
 * `taskkill /T`: see `process-tree.ts`, #95) and the port asserted closed.
 */
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { connect } from "node:net";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { CpxFront, type CpxProviderOptions } from "./cpx-scripted-provider";
import { listenOnFetchSafePort, pickFetchSafePort } from "./fetch-safe-port";
import type { CpxTimings } from "./cpx-timing";
import { ProcessTree, processInfo, processTable, stopTree, type ProcessRow } from "./process-tree";
import { DEFAULT_OUTCOME_TUNING, acquireOutcomes, type OutcomeKey } from "../../../src/routing/outcomes";
import type { DecisionRow, LogRow, OutcomeEntrySnapshot } from "../../../src/routing/outcomes/types";

export const ROOT = path.resolve(__dirname, "../../..");
export const RUN_ID = randomUUID();
export const EVIDENCE_DIR = path.join(ROOT, "docs", "qa", "cost-aware-routing", "evidence-3.2");
/** Where `runScenario` writes its evidence: `OMR_SMOKE_EVIDENCE_DIR` (absolute; read at CALL time so a test may set it) or {@link EVIDENCE_DIR}. */
export const evidenceDir = (): string => {
  const override = process.env.OMR_SMOKE_EVIDENCE_DIR;
  if (override === undefined || override === "") return EVIDENCE_DIR;
  if (!path.isAbsolute(override)) throw new Error(`OMR_SMOKE_EVIDENCE_DIR must be an absolute path: ${override}`);
  return override;
};
export const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

// -------------------------------------------------------------------- types ----
export type Obj = Record<string, unknown>;
export interface ModelRef { id: string; providerID: string; variant?: string }
export interface Rule { action: string; resource: string; effect: "allow" | "deny" | "ask" }
export interface Tokens { input: number; output: number; reasoning: number; cache: { read: number; write: number } }
export interface SessionInfo {
  id: string; parentID?: string; agent?: string; model?: ModelRef; cost?: number; tokens?: Tokens; outcome?: string; title?: string;
  permissions?: Rule[]; location?: { directory: string };
}
export interface ModelInfo { id: string; providerID: string; enabled: boolean; status?: string; family?: string; variants: { id: string }[]; cost: unknown; capabilities?: unknown; limit: { context: number; input?: number; output: number } }
export interface AgentInfo { id: string; mode: string; hidden?: boolean; model?: ModelRef; permissions?: unknown; description?: string }
export interface HostClient {
  server: { info(): Promise<{ version: string; pid: number }> };
  session: {
    list(input?: { parentID?: string | null; limit?: number }): Promise<{ data: SessionInfo[] }>;
    create(input: { agent?: string; model?: ModelRef; title?: string; location?: { directory: string }; permissions?: Rule[]; parentID?: string }): Promise<SessionInfo>;
    get(input: { sessionID: string }): Promise<SessionInfo>;
    remove(input: { sessionID: string }): Promise<void>;
    prompt(input: { sessionID: string; text: string }): Promise<unknown>;
    command(input: { sessionID: string; name: string; text: string }): Promise<void>;
    wait(input: { sessionID: string }): Promise<void>;
    context(input: { sessionID: string }): Promise<Obj[]>;
    active(): Promise<Record<string, unknown>>;
    interrupt(input: { sessionID: string }): Promise<unknown>;
    switchAgent(input: { sessionID: string; agent: string }): Promise<void>;
  };
  model: { list(input?: { location?: { directory: string } }): Promise<{ data: ModelInfo[] }> };
  plugin: { list(): Promise<{ data: { id: string; state: { status: string; error?: string } }[] }> };
  agent: { list(): Promise<{ data: AgentInfo[] }> };
  command: { list(): Promise<{ data: { name: string }[] }> };
  debug: { location: { list(): Promise<{ directory: string }[]>; evict(input: { location: { directory: string } }): Promise<void> } };
}
export interface HookRecord { __t: number; __n?: number; hook: "before" | "after"; iid: string; instance?: string; sessionID: string; callID: string; agent?: string; tool: string; input?: Obj; status?: string; result?: Obj; error?: Obj }
export interface EventRecord { __t?: number; id?: string; type: string; created?: number; location?: unknown; data?: Obj; __instance?: string; __iid?: string; [key: string]: unknown }
export interface SessionTimeline { id: string; parentID?: string; firstSeen: number; snapshots: { at: number; agent?: string; model?: string; input: number; output: number; cost: number }[] }
export interface Dispatched { before: HookRecord; after: HookRecord; childID: string | undefined; callID: string }

// ------------------------------------------------------------------ helpers ----
export const obj = (value: unknown): Obj => (value !== null && typeof value === "object" && !Array.isArray(value) ? value as Obj : {});
export const arr = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
export const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
export const ref = (m: ModelRef) => `${m.providerID}/${m.id}${m.variant ? `#${m.variant}` : ""}`;
/** The bound of each step of a host boot (the listening line, then each plugin's state); `launch` waits on it per step. */
export const HOST_START_MS = 40_000;
export async function waitFor<T>(label: string, probe: () => Promise<T | undefined> | T | undefined, timeoutMs = 30_000, stepMs = 100): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await delay(stepMs);
  }
}
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/**
 * Replaces the user's home path (long, forward-slash and 8.3 short forms, each also as it appears inside JSON text: `\\`-escaped and
 * `\\\\`-escaped, which is how a path inside a string that was itself serialized shows up), the 8.3 short user name and the user name.
 * Works on the SERIALIZED text, so no spelling survives inside a nested JSON string (QA-3.2-9).
 */
export function redactText(text: string): string {
  const home = homedir();
  // QA-G-C-11: the 8.3 short home is three folders above the REAL temp dir (`<home>\AppData\Local\Temp`). The smoke temp guard
  // (test/setup/smoke-tmp-guard.ts) points TEMP one folder deeper and records the real one in OMR_SMOKE_REAL_TMPDIR; under the
  // unit-test home guard (test/setup/home-guard.ts) it is OMR_TEST_REAL_TMPDIR. Only without either is os.tmpdir() the real one.
  const realTmp = process.env.OMR_SMOKE_REAL_TMPDIR || process.env.OMR_TEST_REAL_TMPDIR || tmpdir();
  const shortHome = path.dirname(path.dirname(path.dirname(realTmp)));
  const forms = (value: string): string[] => [value, value.replaceAll("\\", "/"), value.replaceAll("\\", "\\\\"), value.replaceAll("\\", "\\\\\\\\")];
  const homes = [...new Set([home, shortHome].flatMap(forms))].filter(h => h.length > 3).sort((x, y) => y.length - x.length);
  const names = [...new Set([path.basename(shortHome), userInfo().username].filter(n => n.length > 2))].sort((x, y) => y.length - x.length);
  let out = text;
  for (const h of homes) out = out.replace(new RegExp(escapeRegExp(h), "gi"), "<home>");
  for (const n of names) out = out.replace(new RegExp(escapeRegExp(n), "gi"), "<user>");
  return out;
}
export function redact(value: unknown): unknown { return JSON.parse(redactText(JSON.stringify(value))) as unknown; }
/** A `CHILD_SCRIPT64=<base64>` run in any recorded text (see {@link scriptLine}). */
const SCRIPT64_RE = /CHILD_SCRIPT64=([A-Za-z0-9+/=]+)/g;
/**
 * Issue #84 P3.1 (QA-P31-1-1): base64 hides the scripted steps — their absolute paths included — from the redaction and from a grep
 * of the evidence. Every `CHILD_SCRIPT64=<base64>` in every string of `value` becomes `CHILD_SCRIPT64(decoded)=<text>`: the decoded
 * script, passed through {@link redactText} BEFORE it is inserted, then JSON-escaped (it often sits inside a JSON-encoded message, which
 * stays parseable). Run it before clipping, so no clipped base64 fragment survives.
 */
export function decodeScriptsForEvidence(value: unknown): unknown {
  if (typeof value === "string") {
    return value.replace(SCRIPT64_RE, (_whole, encoded: string) => `CHILD_SCRIPT64(decoded)=${JSON.stringify(redactText(Buffer.from(encoded, "base64").toString("utf8"))).slice(1, -1)}`);
  }
  if (Array.isArray(value)) return value.map(decodeScriptsForEvidence);
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, decodeScriptsForEvidence(v)]));
  return value;
}
export function clip(value: unknown, max = 600): unknown {
  if (typeof value === "string") return value.length > max ? `${value.slice(0, max / 2)}...[clipped, ${value.length} chars]` : value;
  if (Array.isArray(value)) return value.map(v => clip(v, max));
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clip(v, max)]));
  return value;
}
export function v2Executable(): string {
  const executable = process.env.OPENCODE_V2_BIN
    ?? spawnSync(process.platform === "win32" ? "where" : "which", ["opencode"], { encoding: "utf8" }).stdout?.trim().split(/\r?\n/)[0]
    ?? "";
  if (!path.isAbsolute(executable)) throw new Error("Set OPENCODE_V2_BIN to an absolute OpenCode v2 executable path");
  return executable;
}
async function loadClient(baseUrl: string, authorization: string): Promise<HostClient> {
  // @opencode/client is a dependency of @opencode/plugin and is not hoisted.
  const candidates = [
    path.join(ROOT, "node_modules", "@opencode", "client", "dist", "promise", "index.js"),
    path.join(ROOT, "node_modules", "@opencode", "plugin", "node_modules", "@opencode", "client", "dist", "promise", "index.js"),
  ];
  const file = candidates.find(existsSync);
  if (!file) throw new Error(`@opencode/client not found in ${candidates.join(" | ")}`);
  const mod: { OpenCode: { make(options: { baseUrl: string; headers: Record<string, string> }): HostClient } } = await import(/* @vite-ignore */ pathToFileURL(file).href);
  return mod.OpenCode.make({ baseUrl, headers: { authorization } });
}
const basic = (user: string, password: string) => `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
const portOpen = (port: number) => new Promise<boolean>(resolve => {
  const socket = connect({ host: "127.0.0.1", port });
  socket.once("connect", () => { socket.destroy(); resolve(true); });
  socket.once("error", () => resolve(false));
});
export async function jsonl<T>(file: string): Promise<T[]> {
  if (!existsSync(file)) return [];
  return (await readFile(file, "utf8")).split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line) as T);
}

// ------------------------------------------------------------ scripted provider ----
export interface WireRequest {
  seq: number;
  protocol: "anthropic" | "responses";
  model?: string;
  /** `provider/model#variant` as the host's http.request hook saw it (the probe plugin's x-proof-model header). */
  catalogModel?: string;
  session?: string; agent?: string; kind?: string;
  stream: boolean;
  system: string;
  messages: Obj[];
  toolNames: string[];
  /** The raw tool definitions of the request (name, description, schema) as the provider received them. */
  toolDefs: Obj[];
  /** Every top-level field except messages/system/tools/input/instructions. */
  payload: Obj;
  /** Estimate: request body length / 4 (the scripted provider's own number, NOT a measurement of a real provider). */
  inputTokens: number;
  lastText: string;
  toolResult: boolean;
  reply: "tool" | "text" | "grader";
  /** Set only when a reply rule scripted the usage of the reply (`ReplyOverride.usage`): what the provider reported for this request. */
  reportedUsage?: { input: number; output: number };
}
/** The fake key the smoke hosts' providers are configured with (`settings.apiKey`); a bearer carrying it is what the router's health probe should send. */
export const SMOKE_API_KEY = "keyless-smoke-fake";
/**
 * One `GET <baseURL>/models` the provider received (the router's opt-in `healthCheck` probe, or anything else that lists models). The
 * `Authorization` header's VALUE is never kept, only its kind (and whether it is the smoke key), so evidence can name a probe without
 * carrying a credential. Header presence is recorded for the two headers the host's own Anthropic SDK requests carry and the router's
 * plain `fetch` does not, so a host-originated GET can be told from the router's.
 */
export interface ModelsRequest {
  /** Order against the model requests: the sequence number of {@link WireRequest.seq} when the provider answered with a list, else the last number issued (an unanswered GET takes none). */
  seq: number;
  path: string;
  /** Whether the provider answered with a model list (`listedModelIds` was configured) or with a 404. */
  answered: boolean;
  /** `absent`: no Authorization header; `bearer`: `Bearer <something>`; `other`: any other scheme. */
  authorization: "absent" | "bearer" | "other";
  /** The bearer is exactly {@link SMOKE_API_KEY} (the key the host's provider config holds). */
  configuredKey: boolean;
  /** Presence only: an `x-api-key` header (the Anthropic SDK's auth header, which the host's own requests send). */
  hasXApiKey: boolean;
  /** Presence only: an `anthropic-version` header (the Anthropic SDK sends it on every request). */
  hasAnthropicVersion: boolean;
}
const GRADER_MARK = "independent, skeptical verification grader";
/** One scripted step of a child (`CHILD_SCRIPT64`, see RoutingProvider.childScript). */
export interface ScriptStep { readonly tool: string; readonly input: Obj }
/** The prompt line that makes a scripted child call `steps` one per request (unadvertised tools included) and then answer `final`. */
export function scriptLine(steps: readonly ScriptStep[], final: string): string {
  return `CHILD_SCRIPT64=${Buffer.from(JSON.stringify({ steps, final }), "utf8").toString("base64")}`;
}
/** Effort changes the host sends IN-BAND: {"role":"system","content":[],"output_config":{"effort":...}} messages. */
export const inBandEfforts = (r: WireRequest): unknown[] => r.messages.map(m => obj(m.output_config).effort).filter(e => e !== undefined);
/** The effort the provider is actually told to use (Anthropic Messages): the last in-band effort, else the top-level output_config.effort. */
export const effectiveEffort = (r: WireRequest): unknown => inBandEfforts(r).at(-1) ?? obj(r.payload.output_config).effort;

/** A rule's answer: held until `hold` resolves, then `text`, or one call of `tool` with `input` (the request must advertise it). */
export interface ReplyOverride {
  readonly text?: string; readonly tool?: string; readonly input?: Obj; readonly hold?: Promise<void>;
  /** The usage the provider reports for this reply (Anthropic Messages only: `input_tokens`, `output_tokens`; no cache fields). Absent: body/4 input and 5 output, as for every other reply. */
  readonly usage?: { readonly input: number; readonly output: number };
}

/** Anthropic Messages (and OpenAI Responses) fixture.
 *  - `SPIKE_CALL={json}` in the last user message: one `subagent` tool call with that input.
 *  - `SPIKE_DELEGATE={json}`: one `delegate` tool call with that input.
 *  - a request whose system prompt is the router's grader prompt gets a verdict from `graderVerdicts` (empty queue: pass).
 *  - after a tool result the caller answers ROOT_DONE; everything else CHILD_OK (CHILD_DONE when the prompt says so).
 * Reported input tokens are body-length/4 so the context growth of a resumed child is visible in the host's own totals. */
export class RoutingProvider {
  readonly requests: WireRequest[] = [];
  /** Every `GET …/models` received, answered or not (see {@link listedModelIds}); empty unless something lists models (the router's `healthCheck` probe). */
  readonly modelListings: ModelsRequest[] = [];
  /**
   * Opt-in: the model ids `GET …/models` lists, as the provider's own ids (no `provider/` prefix: `claude-sonnet-5-5`). Undefined (the
   * default): the route answers 404, as it always did, so no lane changes behaviour. A `healthCheck` test sets it (before its first dispatch).
   */
  listedModelIds: string[] | undefined = undefined;
  readonly errors: string[] = [];
  readonly graderVerdicts: boolean[] = [];
  graders = 0;
  /** Held before a grader answers, so a poller can see the producer child between two attempts (the runner removes its children when the delegation ends). */
  graderDelayMs = 0;
  /** Per grader request, consumed in arrival order before {@link graderDelayMs} applies (empty: every grader waits `graderDelayMs`). */
  readonly graderDelays: number[] = [];
  /** See `loopSource` in `handle`: repeat the READ_ONLY_PROBE tool call on every request after the first tool result. */
  loopProbe = false;
  /** When set, requests whose last user text contains `marker` are held until `n` of them are in flight (`arrivals`, `releasedByArrival`, `timedOut` record what happened). */
  barrier?: { marker: string; n: number; timeoutMs: number; arrivals: number[]; waiting: Array<() => void>; releasedByArrival: boolean; timedOut: boolean };
  holdUntilOverlap(marker: string, n: number, timeoutMs = 20_000): void { this.barrier = { marker, n, timeoutMs, arrivals: [], waiting: [], releasedByArrival: false, timedOut: false }; }
  /** #90 P2.1 (additive, off unless {@link holdMarked} is called): requests whose last user text contains `marker` (no tool
   * result, no grader, no SPIKE_* call) are answered only `ms` after they arrive; `holds` records arrival and release times. */
  hold?: { marker: string; ms: number };
  readonly holds: { seq: number; session?: string; arrivedAt: number; releasedAt?: number }[] = [];
  holdMarked(marker: string, ms: number): void { this.hold = { marker, ms }; }
  /** Opt-in: the first rule that answers a request decides its reply (see {@link ReplyOverride}). Rules see the recorded request; none by default. */
  readonly replyRules: Array<(request: WireRequest) => ReplyOverride | undefined> = [];
  private sequence = 0;
  private server = createServer((req, res) => { void this.handle(req, res); });
  async start(): Promise<string> { return `http://127.0.0.1:${await listenOnFetchSafePort(this.server)}/v1`; }
  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve, reject) => this.server.close(error => error ? reject(error) : resolve()));
  }
  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString();
      const header = (key: string) => { const value = req.headers[key]; return Array.isArray(value) ? value[0] : value; };
      const url = req.url ?? "";
      // The router's opt-in `healthCheck` probe: GET <baseURL>/models (baseURL ends in /v1, see `start`). Every such GET is recorded; it is
      // answered with the list only when `listedModelIds` is set, else 404 like any other non-POST (and takes no sequence number).
      const pathname = url.split("?")[0] ?? "";
      if (req.method === "GET" && /\/models\/?$/.test(pathname)) {
        const authorization = header("authorization");
        const listed = this.listedModelIds;
        this.modelListings.push({
          seq: listed === undefined ? this.sequence : ++this.sequence, path: pathname, answered: listed !== undefined,
          authorization: authorization === undefined ? "absent" : /^Bearer\s+\S+/i.test(authorization) ? "bearer" : "other",
          configuredKey: authorization === `Bearer ${SMOKE_API_KEY}`,
          hasXApiKey: header("x-api-key") !== undefined,
          hasAnthropicVersion: header("anthropic-version") !== undefined,
        });
        if (listed === undefined) { res.writeHead(404).end(); return; }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: listed.map(id => ({ id, object: "model" })) }));
        return;
      }
      if (req.method !== "POST") { res.writeHead(404).end(); return; }
      const body = obj(JSON.parse(raw));
      const responses = /\/responses(\?|$)/.test(url);
      const system = responses ? String(body.instructions ?? "") : this.systemText(body.system);
      const messages = (responses ? arr(body.input) : arr(body.messages)).map(obj);
      // The router's turn-state tail (a trailing user message starting `<router-state>`) is never the caller's turn: take the last message that is not one.
      const isStateTail = (m: Obj): boolean => m.role === "user" && this.blocks(m.content).map(b => String(b.text ?? "")).join("\n").trimStart().startsWith("<router-state>");
      let lastIndex = messages.length - 1;
      while (lastIndex >= 0 && isStateTail(messages[lastIndex]!)) lastIndex -= 1;
      const last = lastIndex >= 0 ? messages[lastIndex] : undefined;
      const lastBlocks = this.blocks(last?.content);
      const toolResult = responses ? messages.some(m => m.type === "function_call_output") && last?.type === "function_call_output" : lastBlocks.some(b => b.type === "tool_result");
      const lastText = responses
        ? (last?.type === "function_call_output" ? "" : this.blocks(last?.content).filter(b => b.type === "input_text" || b.type === "text").map(b => String(b.text ?? "")).join("\n"))
        : lastBlocks.filter(b => b.type === "text").map(b => String(b.text ?? "")).join("\n");
      const grader = system.includes(GRADER_MARK);
      const subagentCall = toolResult || grader ? undefined : /SPIKE_CALL=(\{[^\n]*\})/.exec(lastText)?.[1];
      const delegateCall = toolResult || grader ? undefined : /SPIKE_DELEGATE=(\{[^\n]*\})/.exec(lastText)?.[1];
      // `SPIKE_CALLS=[{…},{…}]`: ONE reply carrying several `subagent` tool calls (Anthropic Messages only), so one parent turn spawns siblings.
      const multiSource = toolResult || grader ? undefined : /SPIKE_CALLS=(\[[^\n]*\])/.exec(lastText)?.[1];
      const multi = multiSource ? (JSON.parse(multiSource) as Obj[]) : undefined;
      if (multi && responses) throw new Error("SPIKE_CALLS is supported on the Anthropic Messages protocol only");
      // `CHILD_SCRIPT64=…` (issue #84 P3.1, see `childScript`): a multi-step scripted child; it takes precedence over READ_ONLY_PROBE.
      const scripted = grader || subagentCall || delegateCall || multi ? undefined : this.childScript(messages);
      // `loopProbe` (off by default): once any tool result is in the history (even if the last message is no longer one, e.g. the host's max-steps note), keep emitting the READ_ONLY_PROBE call found in the earlier user text, so a
      // child never finishes by itself and only the host's step limit can stop it.
      // #191: a report about a child in a parent's history (OpenCode 2.3+ `<background-result>`, the router's `<router-verdict>` or held
      // `<subagent>` placeholder) is never the probe source either, so a parent woken by a delivery does not start reading in a loop.
      const hadToolResult = toolResult || messages.some(m => m.type === "function_call_output" || this.blocks(m.content).some(b => b.type === "tool_result"));
      const loopSource = this.loopProbe && hadToolResult && !grader && !scripted
        ? /READ_ONLY_PROBE=(\{[^\n]*\})/.exec(messages.flatMap(m => this.blocks(m.content)).filter(b => b.type === "text" || b.type === "input_text").map(b => String(b.text ?? "")).filter(text => !/SPIKE_(CALLS?|DELEGATE)=/.test(text) && !/<(background-result|router-verdict|subagent)\b/.test(text)).join("\n"))?.[1]
        : undefined;
      // Issue #77: intentionally emit even an unadvertised tool to prove that
      // the HOST rejects it, rather than a cooperative model merely abstaining.
      const readOnlyProbe = scripted || (toolResult && !loopSource) || grader || subagentCall || delegateCall || multi ? undefined : (loopSource ?? /READ_ONLY_PROBE=(\{[^\n]*\})/.exec(lastText)?.[1]);
      const probe = scripted ? scripted.step : readOnlyProbe ? obj(JSON.parse(readOnlyProbe)) : undefined;
      const toolName = subagentCall || multi ? "subagent" : delegateCall ? "delegate" : str(probe?.tool);
      const toolInput = subagentCall ?? (multi ? JSON.stringify(multi[0]) : undefined) ?? delegateCall ?? (probe ? JSON.stringify(probe.input) : undefined);
      const { messages: _m, system: _s, tools, input: _i, instructions: _in, ...fields } = body;
      const toolNames = arr(tools).map(t => String(obj(t).name ?? obj(obj(t).function).name ?? ""));
      const inputTokens = Math.max(10, Math.ceil(raw.length / 4));
      const request: WireRequest = {
        seq: ++this.sequence, protocol: responses ? "responses" : "anthropic", model: str(body.model), catalogModel: header("x-proof-model"),
        session: header("x-proof-session"), agent: header("x-proof-agent"), kind: header("x-proof-kind"), stream: body.stream === true, system, messages,
        toolNames, toolDefs: arr(tools).map(obj), payload: fields, inputTokens, lastText, toolResult, reply: grader ? "grader" : toolName ? "tool" : "text",
      };
      this.requests.push(request);
      // Opt-in (`replyRules`, empty by default): a rule may hold the reply, and answer with its own text or one tool call.
      const override = toolName || grader ? undefined : this.replyRules.reduce<ReplyOverride | undefined>((found, rule) => found ?? rule(request), undefined);
      if (override?.usage !== undefined) {
        if (responses) throw new Error("ReplyOverride.usage is supported on the Anthropic Messages protocol only");
        request.reportedUsage = { input: override.usage.input, output: override.usage.output };
      }
      if (override?.hold) await override.hold;
      const callName = toolName ?? override?.tool;
      const callInput = toolInput ?? (override?.tool !== undefined ? JSON.stringify(override.input ?? {}) : undefined);
      if (this.barrier && !toolResult && !grader && !multi && !subagentCall && lastText.includes(this.barrier.marker)) await this.holdAtBarrier(request.seq);
      if (this.hold && !toolResult && !grader && !multi && !subagentCall && !delegateCall && lastText.includes(this.hold.marker)) {
        const record: { seq: number; session?: string; arrivedAt: number; releasedAt?: number } = { seq: request.seq, session: request.session, arrivedAt: Date.now() };
        this.holds.push(record);
        await delay(this.hold.ms);
        record.releasedAt = Date.now();
      }
      if (callName && !probe && !toolNames.includes(callName)) throw new Error(`Fixture requested ${callName} but the request carries no such tool (${toolNames.join(",")})`);
      let text = override?.text ?? (scripted && !scripted.step ? scripted.final : toolResult ? "ROOT_DONE" : lastText.includes("CHILD_DONE") ? "CHILD_DONE" : "CHILD_OK");
      if (grader) {
        this.graders += 1;
        const pass = this.graderVerdicts.length > 0 ? this.graderVerdicts.shift()! : true;
        text = JSON.stringify({ pass, reasons: [pass ? "CHILD_DONE observed" : "scripted verification failure"] });
      }
      const input = callInput ? JSON.parse(callInput) as Obj : undefined;
      const graderWait = grader ? (this.graderDelays.length > 0 ? this.graderDelays.shift()! : this.graderDelayMs) : 0;
      if (graderWait > 0) await delay(graderWait);
      if (responses) this.sendResponses(res, request, inputTokens, text, callName, input);
      else this.sendAnthropic(res, request, request.reportedUsage?.input ?? inputTokens, text, callName, input, multi?.slice(1), request.reportedUsage?.output);
    } catch (error) {
      this.errors.push(String(error));
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "scripted provider error" } }));
    }
  }
  /** Holds a request until `barrier.n` requests carrying `barrier.marker` are in flight (or the timeout passes): proves that sessions overlap. */
  private async holdAtBarrier(seq: number): Promise<void> {
    const barrier = this.barrier!;
    const release = barrier.waiting;
    await new Promise<void>(resolve => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = () => { if (timer !== undefined) clearTimeout(timer); resolve(); };
      release.push(done);
      barrier.arrivals.push(seq);
      if (release.length >= barrier.n) {
        barrier.releasedByArrival = true;
        for (const fn of release.splice(0)) fn();
        return;
      }
      timer = setTimeout(() => {
        const at = release.indexOf(done);
        if (at >= 0) { release.splice(at, 1); barrier.timedOut = true; resolve(); }
      }, barrier.timeoutMs);
    });
  }
  /**
   * Issue #84 P3.1: `CHILD_SCRIPT64=<base64 of {"steps":[{"tool","input"},…],"final":"…"}>` in a user text that carries no SPIKE_*
   * marker (a parent's SPIKE_CALL text that merely quotes a script is never one). The k-th request after the LAST such message
   * (k = tool results since it) emits `steps[k]` — even a tool the request does not advertise, so the HOST/router must refuse it —
   * and every later request answers `final`. A resume prompt carrying its own script starts over. Base64 keeps the script's tool
   * names, paths and words out of the router's classifier.
   */
  private childScript(messages: Obj[]): { step?: Obj; final: string; index: number; of: number } | undefined {
    let at = -1;
    let encoded: string | undefined;
    messages.forEach((m, i) => {
      for (const b of this.blocks(m.content)) {
        if (b.type !== "text" && b.type !== "input_text") continue;
        const text = String(b.text ?? "");
        if (/SPIKE_(CALLS?|DELEGATE)=/.test(text)) continue;
        const found = /CHILD_SCRIPT64=([A-Za-z0-9+/=]+)/.exec(text)?.[1];
        if (found) { at = i; encoded = found; }
      }
    });
    if (encoded === undefined) return undefined;
    const parsed = obj(JSON.parse(Buffer.from(encoded, "base64").toString("utf8")));
    const steps = arr(parsed.steps).map(obj);
    const done = messages.slice(at + 1).reduce((n, m) => n + (m.type === "function_call_output" ? 1 : 0) + this.blocks(m.content).filter(b => b.type === "tool_result").length, 0);
    return { ...(done < steps.length ? { step: steps[done]! } : {}), final: str(parsed.final) ?? "CHILD_OK", index: done, of: steps.length };
  }
  /** Failure diagnostics only: where the scripted child stood at a request (`index` of `of` steps), or undefined when the history has no script. */
  scriptPosition(messages: Obj[]): { index: number; of: number; hasStep: boolean } | undefined {
    try {
      const found = this.childScript(messages);
      return found === undefined ? undefined : { index: found.index, of: found.of, hasStep: found.step !== undefined };
    } catch {
      return undefined;
    }
  }
  /** Failure diagnostics only: the tool results (Anthropic `tool_result` blocks / Responses `function_call_output` items) a request carries, in order. */
  toolResultsOf(messages: Obj[]): { id?: string | undefined; isError?: boolean; text: string }[] {
    const text = (content: unknown): string => (typeof content === "string" ? content : arr(content).map(c => str(obj(c).text) ?? JSON.stringify(c)).join("\n"));
    return messages.flatMap(m => {
      if (m.type === "function_call_output") return [{ id: str(m.call_id), text: text(m.output) }];
      return this.blocks(m.content).filter(b => b.type === "tool_result").map(b => ({ id: str(b.tool_use_id), ...(typeof b.is_error === "boolean" ? { isError: b.is_error } : {}), text: text(b.content) }));
    });
  }
  private systemText(system: unknown): string {
    if (typeof system === "string") return system;
    if (Array.isArray(system)) return system.map(part => String(obj(part).text ?? JSON.stringify(part))).join("\n");
    return system === undefined ? "" : JSON.stringify(system);
  }
  private blocks(content: unknown): Obj[] {
    if (typeof content === "string") return [{ type: "text", text: content }];
    return arr(content).map(obj);
  }
  private sendAnthropic(res: ServerResponse, request: WireRequest, inputTokens: number, text: string, tool?: string, input?: Obj, more: Obj[] = [], outputTokens = 5) {
    const n = request.seq;
    const calls = tool ? [input, ...more].map((callInput, i) => ({ id: i === 0 ? `toolu_smoke_${n}` : `toolu_smoke_${n}_${i}`, input: callInput })) : [];
    const message = { id: `msg_smoke_${n}`, type: "message", role: "assistant", model: request.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: inputTokens, output_tokens: 0 } };
    if (!request.stream) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ...message, content: tool ? calls.map(call => ({ type: "tool_use", id: call.id, name: tool, input: call.input })) : [{ type: "text", text }], stop_reason: tool ? "tool_use" : "end_turn", usage: { input_tokens: inputTokens, output_tokens: outputTokens } }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const event = (type: string, data: Obj) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    event("message_start", { message });
    event("ping", {});
    if (tool) {
      calls.forEach((call, index) => {
        event("content_block_start", { index, content_block: { type: "tool_use", id: call.id, name: tool, input: {} } });
        event("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(call.input) } });
        event("content_block_stop", { index });
      });
    } else {
      event("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      event("content_block_delta", { index: 0, delta: { type: "text_delta", text } });
      event("content_block_stop", { index: 0 });
    }
    event("message_delta", { delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { input_tokens: inputTokens, output_tokens: outputTokens } });
    event("message_stop", {});
    res.end();
  }
  /** OpenAI Responses protocol (SSE `response.*` events, or one JSON object when the request is not streamed). */
  private sendResponses(res: ServerResponse, request: WireRequest, inputTokens: number, text: string, tool?: string, input?: Obj) {
    const n = request.seq;
    const usage = { input_tokens: inputTokens, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: inputTokens + 5 };
    const item = tool
      ? { type: "function_call", id: `fc_smoke_${n}`, call_id: `call_smoke_${n}`, name: tool, arguments: JSON.stringify(input), status: "completed" }
      : { type: "message", id: `msg_smoke_${n}`, role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
    const base = { id: `resp_smoke_${n}`, object: "response", created_at: 1, model: request.model, parallel_tool_calls: true, tools: [], metadata: {} };
    if (!request.stream) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ...base, status: "completed", output: [item], usage }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    let sequence = 0;
    const event = (type: string, data: Obj) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...data })}\n\n`);
    event("response.created", { response: { ...base, status: "in_progress", output: [] } });
    event("response.in_progress", { response: { ...base, status: "in_progress", output: [] } });
    if (tool) {
      event("response.output_item.added", { output_index: 0, item: { ...item, arguments: "", status: "in_progress" } });
      event("response.function_call_arguments.delta", { output_index: 0, item_id: item.id, delta: JSON.stringify(input) });
      event("response.function_call_arguments.done", { output_index: 0, item_id: item.id, arguments: JSON.stringify(input) });
      event("response.output_item.done", { output_index: 0, item });
    } else {
      event("response.output_item.added", { output_index: 0, item: { type: "message", id: item.id, role: "assistant", status: "in_progress", content: [] } });
      event("response.content_part.added", { output_index: 0, item_id: item.id, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
      event("response.output_text.delta", { output_index: 0, item_id: item.id, content_index: 0, delta: text });
      event("response.output_text.done", { output_index: 0, item_id: item.id, content_index: 0, text });
      event("response.content_part.done", { output_index: 0, item_id: item.id, content_index: 0, part: { type: "output_text", text, annotations: [] } });
      event("response.output_item.done", { output_index: 0, item });
    }
    event("response.completed", { response: { ...base, status: "completed", output: [item], usage } });
    res.end();
  }
}

// -------------------------------------------------------------- probe plugin ----
/** Native v2 plugin loaded NEXT TO the router. By default it only observes: tool hooks (every tool, with the plugin-instance id), the
 * session event stream (with event ids), the provider requests (it tags them with session/agent/kind/model headers; the headers are
 * the one thing it always adds) and the host's own `ctx.agent.list()` / `ctx.model.list()` records (dumped once, on the first context
 * hook). Only when a spike configures it (HostOptions.probe → SMOKE_PROBE_CONFIG) does it also act: deny / ask→deny permission
 * evaluations, strip tools from a session's catalog, throw from a hook, append text to a tool result, rewrite a subagent call's agent,
 * add a per-dispatch nonce to a subagent call, register the `wt_probe` tool. */
export const PROBE_PLUGIN = `import {appendFileSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
const tick=()=>(globalThis.__smokeSeq=(globalThis.__smokeSeq||0)+1);
const log=(file,x)=>appendFileSync(process.env[file],JSON.stringify({...x,__t:Date.now(),__n:tick()})+'\\n');
const clone=(x)=>{try{return structuredClone(x);}catch{return {unclonable:String(x)};}};
const ser=(error)=>{try{return {string:String(error),props:JSON.parse(JSON.stringify(error,Object.getOwnPropertyNames(error).filter(k=>k!=='stack')))};}catch{return {string:String(error)};}};
export default {id:'routing-smoke-probe',async setup(ctx){
 const instance=ctx.location&&ctx.location.directory;
 const iid=Math.random().toString(36).slice(2,8);
 log('SMOKE_EVENTS',{type:'probe.instance.started',__instance:instance,__iid:iid});
 await ctx.tool.hook('execute.before',e=>{log('SMOKE_HOOKS',{hook:'before',iid,instance,sessionID:e.sessionID,callID:e.id,agent:e.agent,tool:e.tool,input:clone(e.input)});});
 await ctx.tool.hook('execute.after',e=>{log('SMOKE_HOOKS',{hook:'after',iid,instance,sessionID:e.sessionID,callID:e.id,agent:e.agent,tool:e.tool,status:e.status,result:e.status==='completed'?clone(e.result):undefined,error:e.status==='error'?ser(e.error):undefined});});
 await ctx.session.hook('http.request',e=>{
  e.request.headers.set('x-proof-session',e.sessionID);
  e.request.headers.set('x-proof-agent',e.agent??'aux');
  e.request.headers.set('x-proof-kind',e.kind);
  e.request.headers.set('x-proof-model',e.model.providerID+'/'+e.model.id+(e.model.variant?'#'+e.model.variant:''));
 });
 // Opt-in (SMOKE_PROBE_CONFIG, written by HostOptions.probe): lifecycle records at the FIRST context build / permission evaluation of
 // each session (what session.get answers at that moment) and an optional plugin-guard denial. Nothing happens without the file.
 const cfg=(()=>{try{return process.env.SMOKE_PROBE_CONFIG?JSON.parse(readFileSync(process.env.SMOKE_PROBE_CONFIG,'utf8')):{};}catch{return {};}})();
 const snap=async(id)=>{try{const s=await ctx.session.get({sessionID:id});return {parentID:s.parentID,agent:s.agent,title:s.title,model:clone(s.model)};}catch(error){return {error:String(error)};}};
 if(cfg.lifecycle){
  const firstContext=new Set();
  await ctx.session.hook('context',async e=>{
   if(firstContext.has(e.sessionID))return; firstContext.add(e.sessionID);
   const entered=Date.now(),enteredN=tick();
   const messages=(e.messages||[]).map(m=>{try{return JSON.stringify(m).slice(0,2000);}catch{return String(m);}});
   log('SMOKE_EVENTS',{type:'probe.lifecycle',point:'context',sessionID:e.sessionID,agent:e.agent,model:clone(e.model),options:clone(e.options),messages,entered,enteredN,got:await snap(e.sessionID),__instance:instance,__iid:iid});
  });
 }
 // The evaluate hook is registered when ANY of lifecycle / deny / denyAsk is configured (the denials never depend on lifecycle logging).
 if(cfg.lifecycle||cfg.deny||cfg.denyAsk){
  const firstEvaluate=new Set();
  await ctx.permission.hook('evaluate',async e=>{
   const entered=Date.now(),enteredN=tick();
   const first=!firstEvaluate.has(e.sessionID); firstEvaluate.add(e.sessionID);
   const effectIn=e.effect;
   const messageIn=e.message;
   if(cfg.denyAsk&&e.effect==='ask'){e.effect='deny';e.message='PROBE_ASK_AS_DENY: '+e.action;}
   const deny=cfg.deny&&(cfg.deny.agent===undefined||cfg.deny.agent===e.agent)&&(cfg.deny.actions||[]).includes(e.action);
   if(deny){e.effect='deny';e.message='PLUGIN_GUARD_DENIED: '+e.action;}
   log('SMOKE_EVENTS',{type:'probe.lifecycle',point:'evaluate',sessionID:e.sessionID,agent:e.agent,action:e.action,resources:clone(e.resources),effectIn,messageIn,effectOut:e.effect,first,denied:!!deny,entered,enteredN,got:first?await snap(e.sessionID):undefined,__instance:instance,__iid:iid});
  });
 }
 // Opt-in decisions keyed by the session TITLE (looked up with session.get(event.sessionID), so the decision is per session, not per agent).
 const bs=cfg.bySession;
 if(bs){
  const titleOf=async(id)=>(await snap(id)).title;
  const seenDecision=new Set();
  await ctx.permission.hook('evaluate',async e=>{
   const title=await titleOf(e.sessionID);
   if(bs.throwHook==='evaluate'&&title===bs.throwTitle){log('SMOKE_EVENTS',{type:'probe.decision',point:'evaluate',action:e.action,sessionID:e.sessionID,title,decision:'throw',__instance:instance,__iid:iid});throw new Error('PROBE_HOOK_THROWN evaluate');}
   const deny=title!==undefined&&title===bs.denyTitle&&(bs.denyActions||[]).includes(e.action);
   if(deny){e.effect='deny';e.message='PROBE_SESSION_DENIED: '+e.action;}
   log('SMOKE_EVENTS',{type:'probe.decision',point:'evaluate',action:e.action,resources:clone(e.resources),sessionID:e.sessionID,agent:e.agent,title,decision:deny?'deny':'pass',__instance:instance,__iid:iid});
  });
  await ctx.session.hook('context',async e=>{
   const title=await titleOf(e.sessionID);
   const before=Object.keys(e.tools||{});
   if(bs.throwHook==='context'&&title===bs.throwTitle){log('SMOKE_EVENTS',{type:'probe.decision',point:'context',sessionID:e.sessionID,title,before,decision:'throw',__instance:instance,__iid:iid});throw new Error('PROBE_HOOK_THROWN context');}
   const removed=[];
   if(title!==undefined&&title===bs.stripTitle) for(const n of bs.stripTools||[]) if(e.tools&&n in e.tools){delete e.tools[n];removed.push(n);}
   if(title!==undefined&&title===bs.keepOnlyTitle) for(const n of before) if(!(bs.keepOnly||[]).includes(n)){delete e.tools[n];removed.push(n);}
   log('SMOKE_EVENTS',{type:'probe.decision',point:'context',sessionID:e.sessionID,agent:e.agent,title,before,removed,after:Object.keys(e.tools||{}),decision:removed.length?'strip':'pass',__instance:instance,__iid:iid});
  });
 }
 // Opt-in: append text to the result of one tool (execute.after) / rewrite the agent of a subagent call (execute.before).
 if(cfg.afterAppend){
  await ctx.tool.hook('execute.after',e=>{
   if(e.tool!==cfg.afterAppend.tool||e.status!=='completed')return;
   const r=e.result||{}; const content=Array.isArray(r.content)?[...r.content]:[];
   const out=r.output&&typeof r.output==='object'&&typeof r.output.output==='string'?{output:{...r.output,output:r.output.output+'\\n\\n'+cfg.afterAppend.text}}:{};
   e.result={...r,content:[...content,{type:'text',text:cfg.afterAppend.text}],...out};
   log('SMOKE_EVENTS',{type:'probe.decision',point:'execute.after',tool:e.tool,callID:e.id,sessionID:e.sessionID,decision:'append',__instance:instance,__iid:iid});
  });
 }
 // Opt-in nonce: tags every subagent call with its own call id in BOTH the description (= the child's title) and the prompt, so a
 // child can be bound to the exact dispatch from what the host shows at the child's first context hook.
 if(cfg.nonce){
  await ctx.tool.hook('execute.before',e=>{
   if(e.tool!=='subagent'||!e.input||typeof e.input!=='object')return;
   const tag=' [nonce '+e.id+']';
   e.input={...e.input,description:String(e.input.description||'')+tag,prompt:String(e.input.prompt||'')+'\\nOMR_NONCE='+e.id};
   log('SMOKE_EVENTS',{type:'probe.decision',point:'execute.before',tool:e.tool,callID:e.id,sessionID:e.sessionID,decision:'nonce',__instance:instance,__iid:iid});
  });
 }
 if(cfg.rewriteAgent){
  await ctx.tool.hook('execute.before',e=>{
   if(e.tool!=='subagent'||!e.input||e.input.agent!==cfg.rewriteAgent.from)return;
   const input=clone(e.input);
   e.input={...e.input,agent:cfg.rewriteAgent.to};
   log('SMOKE_EVENTS',{type:'probe.decision',point:'execute.before',tool:e.tool,callID:e.id,sessionID:e.sessionID,decision:'rewrite',inputBefore:input,inputAfter:clone(e.input),__instance:instance,__iid:iid});
  });
 }
 // Opt-in custom tool wt_probe: reports where the host runs a plugin tool (process.cwd(), the context it is handed, the plugin's own location).
 if(cfg.cwdTool){
  const {tool}=await import(process.env.SMOKE_PLUGIN_TOOL_URL);
  await ctx.tool.transform(editor=>{editor.add({name:'wt_probe',description:'Reports the directory a plugin tool runs in.',input:tool.schema.object({path:tool.schema.string().describe('a path to test')}),options:{codemode:false},execute:async(args,context)=>{
   const scalars={};for(const k of Object.keys(context||{})){const v=context[k];if(v===null||['string','number','boolean'].includes(typeof v))scalars[k]=v;}
   let sessionLocation;try{sessionLocation=(await ctx.session.get({sessionID:context.sessionID})).location;}catch(error){sessionLocation={error:String(error)};}
   const report={cwd:process.cwd(),contextKeys:Object.keys(context||{}),contextScalars:scalars,pluginLocation:clone(ctx.location),sessionLocation:clone(sessionLocation),pathExists:existsSync(args.path),arg:args.path};
   log('SMOKE_EVENTS',{type:'probe.tool',tool:'wt_probe',sessionID:context.sessionID,report,__instance:instance,__iid:iid});
   return {content:JSON.stringify(report)};
  }});});
 }
 // Opt-in (issue #84 P3.1, I5): AFTER the router added its dispatch nonce, a subagent call whose description contains
 // cfg.mixNonce.descriptionContains gets the LAST prompt line (the router's OMR_NONCE=<n> line) of the previous other subagent
 // call instead of its own, so its child carries two different dispatches' markers (title: its own, first message: the other's).
 if(cfg.mixNonce){
  let lastNonceLine;
  await ctx.tool.hook('execute.before',async e=>{
   if(e.tool!=='subagent'||!e.input||typeof e.input.prompt!=='string')return;
   const NL=String.fromCharCode(10);
   const lines=e.input.prompt.split(NL);
   const last=lines[lines.length-1];
   if(typeof last!=='string'||!last.startsWith('OMR_NONCE='))return;
   if(!String(e.input.description||'').includes(cfg.mixNonce.descriptionContains)){lastNonceLine=last;return;}
   for(let i=0;i<100&&lastNonceLine===undefined;i++)await new Promise(r=>setTimeout(r,50));
   if(lastNonceLine===undefined){log('SMOKE_EVENTS',{type:'probe.decision',point:'execute.before',tool:e.tool,callID:e.id,sessionID:e.sessionID,decision:'mix-nonce-missing',__instance:instance,__iid:iid});return;}
   lines[lines.length-1]=lastNonceLine;
   e.input={...e.input,prompt:lines.join(NL)};
   log('SMOKE_EVENTS',{type:'probe.decision',point:'execute.before',tool:e.tool,callID:e.id,sessionID:e.sessionID,decision:'mix-nonce',replaced:last,with:lastNonceLine,__instance:instance,__iid:iid});
  });
 }
 // Opt-in (issue #84 P3.1, QA-P31-1-2): AFTER the router's execute.before approved a call, a path or filePath equal to one of
 // cfg.retarget[].from (case-insensitive) is replaced by its "to", so the HOST's own permission request (external_directory) for
 // the new path reaches the permission evaluate hooks, the router's included.
 if(Array.isArray(cfg.retarget)&&cfg.retarget.length>0){
  await ctx.tool.hook('execute.before',e=>{
   if(!e.input||typeof e.input!=='object')return;
   for(const key of ['path','filePath']){
    const value=e.input[key];
    if(typeof value!=='string')continue;
    const rule=cfg.retarget.find(r=>typeof r.from==='string'&&r.from.toLowerCase()===value.toLowerCase());
    if(!rule)continue;
    e.input={...e.input,[key]:rule.to};
    log('SMOKE_EVENTS',{type:'probe.decision',point:'execute.before',tool:e.tool,callID:e.id,sessionID:e.sessionID,decision:'retarget',from:value,to:rule.to,__instance:instance,__iid:iid});
    return;
   }
  });
 }
 let dumped=false;
 await ctx.session.hook('context',e=>{
  if(dumped)return; dumped=true;
  (async()=>{try{
   const agents=(await ctx.agent.list()).data.map(a=>{const c=clone(a);delete c.system;return c;});
   const models=(await ctx.model.list({location:ctx.location})).data.map(m=>({providerID:m.providerID,id:m.id,enabled:m.enabled,status:m.status,family:m.family,capabilities:clone(m.capabilities),variants:(m.variants||[]).map(v=>v.id),cost:clone(m.cost),limit:clone(m.limit),keys:Object.keys(m)}));
   writeFileSync(process.env.SMOKE_DUMP,JSON.stringify({instance,agents,models}));
  }catch(error){writeFileSync(process.env.SMOKE_DUMP,JSON.stringify({error:String(error)}));}})();
 });
 (async()=>{
  try{for await(const event of ctx.event.subscribe({})){
   if(typeof event.type==='string'&&event.type.startsWith('session.')&&!/(delta|streamed)/.test(event.type)) log('SMOKE_EVENTS',{...event,__instance:instance,__iid:iid});
  }}catch(error){log('SMOKE_EVENTS',{type:'probe.subscription.failed',error:String(error),__instance:instance,__iid:iid});}
 })();
}};`;

/** Issue #84 P3.1 (I9): a native v2 plugin loaded BEFORE the router (HostOptions.preProbe). For a session whose title contains
 * `breakSystemTitleContains`, its context hook replaces `event.system` with a copy whose iterator throws ONCE, and only when the
 * calling stack contains `routerStackNeedle` (the router checkout's directory name): the router's own context hook then fails for
 * that step (an injected, real-host hook error) while the host's later iterations of the same array work. `breakEvaluateTitleContains`
 * does the same to the router's permission evaluate hook through `event.resources` (a Proxy). Records `preprobe.*`. */
export const PRE_PROBE_PLUGIN = `import {appendFileSync,readFileSync} from 'node:fs';
const NL=String.fromCharCode(10);
const log=(x)=>appendFileSync(process.env.SMOKE_EVENTS,JSON.stringify({...x,__t:Date.now()})+NL);
export default {id:'routing-smoke-preprobe',async setup(ctx){
 let cfg={};try{cfg=JSON.parse(readFileSync(process.env.SMOKE_PREPROBE_CONFIG,'utf8'));}catch{}
 log({type:'preprobe.instance.started',config:cfg});
 const tripped=new Set();
 const armed=new Set();
 await ctx.session.hook('context',async e=>{
  if(!cfg.breakSystemTitleContains||tripped.has(e.sessionID))return;
  let title;try{title=(await ctx.session.get({sessionID:e.sessionID})).title;}catch{}
  if(typeof title!=='string'||!title.includes(cfg.breakSystemTitleContains))return;
  const needle=String(cfg.routerStackNeedle||'').toLowerCase();
  const sid=e.sessionID;
  try{
   const parts=Array.from(e.system||[]);
   Object.defineProperty(parts,Symbol.iterator,{configurable:true,writable:true,value:function(){
    const stack=String(new Error().stack||'').toLowerCase();
    if(!tripped.has(sid)&&needle!==''&&stack.includes(needle)){tripped.add(sid);log({type:'preprobe.decision',sessionID:sid,title,decision:'threw-in-router-iteration'});throw new Error('PREPROBE_SYSTEM_ITERATION_TRAP');}
    return Array.prototype.values.call(this);
   }});
   e.system=parts;
   if(!armed.has(sid)){armed.add(sid);log({type:'preprobe.decision',sessionID:sid,title,decision:'armed'});}
  }catch(error){log({type:'preprobe.decision',sessionID:sid,title,decision:'arm-failed',error:String(error)});}
 });
 // QA-P31-1-2 (c): the same for the router's permission evaluate hook. For a session whose title contains
 // breakEvaluateTitleContains, event.resources becomes a Proxy whose FIRST property read from a stack that contains the router's
 // directory name throws once: the router's evaluate hook fails for that evaluation; every other reader (the host) is unaffected.
 const trippedEvaluate=new Set();
 if(cfg.breakEvaluateTitleContains){
  await ctx.permission.hook('evaluate',async e=>{
   if(trippedEvaluate.has(e.sessionID))return;
   let title;try{title=(await ctx.session.get({sessionID:e.sessionID})).title;}catch{}
   if(typeof title!=='string'||!title.includes(cfg.breakEvaluateTitleContains))return;
   const needle=String(cfg.routerStackNeedle||'').toLowerCase();
   const sid=e.sessionID;
   const action=e.action;
   try{
    const original=Array.isArray(e.resources)?e.resources:[];
    e.resources=new Proxy(original,{get(target,prop,receiver){
     if(!trippedEvaluate.has(sid)&&needle!==''&&String(new Error().stack||'').toLowerCase().includes(needle)){trippedEvaluate.add(sid);log({type:'preprobe.decision',sessionID:sid,title,hook:'evaluate',action,decision:'threw-in-router-evaluate'});throw new Error('PREPROBE_EVALUATE_TRAP');}
     return Reflect.get(target,prop,receiver);
    }});
    log({type:'preprobe.decision',sessionID:sid,title,hook:'evaluate',action,decision:'armed-evaluate'});
   }catch(error){log({type:'preprobe.decision',sessionID:sid,title,hook:'evaluate',action,decision:'arm-evaluate-failed',error:String(error)});}
  });
 }
}};`;

// ------------------------------------------------------------------ the host ----
export const ROOT_MODEL: ModelRef = { providerID: "anthropic", id: "claude-opus-4-7" };
const ENV_ALLOWLIST = new Set(["PATH", "SYSTEMROOT", "COMSPEC", "PATHEXT", "WINDIR"]);
const CREDENTIAL_NAME = /(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|ANTHROPIC|OPENAI|COPILOT|GITHUB|^GH_|GEMINI|GOOGLE|AZURE|AWS_)/i;
export const MODELS = { sonnet: "anthropic/claude-sonnet-5-5", opus: "anthropic/claude-opus-5-5", haiku: "anthropic/claude-haiku-4-5" } as const;

/** The smoke preset: three router tiers on the isolated catalog's anthropic models, variants only (no `effort` key, so no tier is effort-configured). */
export const SMOKE_PRESET = {
  fast: { model: MODELS.sonnet, variant: "low", costRatio: 1, description: "smoke fast tier", whenToUse: ["search", "reads"] },
  medium: { model: MODELS.sonnet, variant: "medium", costRatio: 5, description: "smoke medium tier", whenToUse: ["implementation"] },
  heavy: { model: MODELS.opus, variant: "xhigh", costRatio: 20, description: "smoke heavy tier", whenToUse: ["architecture"] },
};

/** A second scripted provider: the same server answers `/v1/responses` (OpenAI Responses). Pass as `providers` of `HostOptions`. */
export const OPENAI_PROVIDER: Obj = { openai: { settings: { baseURL: "$BASE_URL", apiKey: SMOKE_API_KEY } } };
/** A host agent entry (`hostConfig.agents[name]`) with NO `model` key: the caller's fields are copied, a `model` / `variant` is refused. */
export function agentWithoutModel(fields: Obj = {}): Obj {
  if ("model" in fields || "variant" in fields) throw new Error("agentWithoutModel: the entry must not carry a model or variant");
  return { mode: "subagent", description: "role spike agent without a model", ...fields };
}

export interface HostOptions {
  /** Router override file content, merged over the smoke preset. `routing.outcomes.path` is always forced to this host's temp directory. */
  readonly overrides?: Obj | ((root: string) => Obj);
  /** The `routing` block; `null` writes no routing block at all. Default: engine shadow. A function receives the host's temp root (e.g. for `workRoots` globs). */
  readonly routing?: Obj | null | ((root: string) => Obj);
  /** Use the long (realpath, non-8.3) spelling of the temp root, so the project, worktrees and every path under it are canonical (role work roots refuse 8.3 spellings). */
  readonly longPaths?: boolean;
  /** Opt-in committed v2 observations, isolated under the host root (never in project/worktrees). */
  readonly v2Observations?: boolean;
  /** Runs once the (empty) project directory exists and BEFORE the host process starts: e.g. a git repository whose worktrees the router lists at role-agent registration (plugin start). */
  readonly prepare?: (dirs: { readonly root: string; readonly project: string }) => Promise<void>;
  /** Opt-in smoke-only timestamps. Capture also runs on boot failure, before stop and after kill/before scratch removal. */
  readonly diagnostics?: { readonly timing: CpxTimings; readonly collect: (host: RoutingHost, point: "before-stop" | "after-kill") => Promise<void> };
  /** Issue #84 P3.1: load {@link PRE_PROBE_PLUGIN} BEFORE the router with this configuration (written to a JSON file it reads). */
  readonly preProbe?: {
    /** The router's context hook fails once for a session whose title contains this (I9 catalog failure). */
    readonly breakSystemTitleContains?: string;
    /** The router's permission evaluate hook fails once for a session whose title contains this (I9 evaluate error). */
    readonly breakEvaluateTitleContains?: string;
    /** A string only the router's own stack frames contain (the checkout's directory name). */
    readonly routerStackNeedle: string;
  };
  /** Extra `providers` entries of opencode.json (merged with the scripted anthropic provider). */
  readonly providers?: Obj;
  /** Replaces the default `plugins` entries after ROOT (the probe is always last). */
  readonly rootModel?: ModelRef;
  /** Skip the router plugin (control host). */
  readonly withoutRouter?: boolean;
  /** CPX 0.1.0: ABSOLUTE paths of extra plugin directories/files, appended to opencode.json `plugins` AFTER the router and BEFORE the probe (the probe stays last). A relative path throws. */
  readonly extraPlugins?: readonly string[];
  /** #189: ABSOLUTE paths of extra plugin directories/files loaded BEFORE the router (after `preProbe`). A relative path throws. Unset: no change. */
  readonly prePlugins?: readonly string[];
  /**
   * #189 keyed lane ONLY (cpx-cache-prefix, OMR_CPX_REAL_PROVIDER=1): the host's XDG_DATA_HOME is this REAL, absolute directory, so the
   * host reads its own credential store `<it>/opencode/auth.json` (and writes there what any `opencode serve` run writes: its database
   * rows for the sessions it creates, logs, a refreshed OAuth token). opencode.json's anthropic provider gets no apiKey. Every other
   * HOME/USERPROFILE/XDG/APPDATA/LOCALAPPDATA/TEMP directory and the config stay private; no credential env var reaches the host. Requires
   * `provider.upstream` (the front forwards to the real provider). `stop()` then does not list every session (that would be the owner's).
   */
  readonly keyedDataHome?: string;
  /** CPX 0.1.0: puts a {@link CpxFront} between the host and the scripted provider (per-request delay, cache usage fields, queued 429/529/usage-limit faults, request capture, all on `host.front`). Unset: the host talks to the scripted provider directly, as before. */
  readonly provider?: CpxProviderOptions;
  /** Merged over the generated opencode.json (the host's own config: agents, providers…). */
  readonly hostConfig?: Obj | ((root: string) => Obj);
  /** Seeds written to the outcomes store BEFORE the host starts (through the repo's own store + persister, on the temp dir). */
  readonly seed?: readonly Seed[];
  /** Probe-plugin configuration (written to a JSON file the probe reads): `lifecycle` logs the first context build (with the first-context messages) and every permission evaluation per session; `deny` = { agent?, actions[] } denies those permission actions and `denyAsk` turns an `ask` into a deny — both work with or without `lifecycle` (the evaluate hook is registered for any of the three). */
  readonly probe?: {
    readonly lifecycle?: boolean; readonly denyAsk?: boolean; readonly cwdTool?: boolean; readonly deny?: { readonly agent?: string; readonly actions: readonly string[] };
    /** Per-SESSION decisions (the probe resolves the session title with session.get(event.sessionID)). */
    readonly bySession?: {
      readonly denyTitle?: string; readonly denyActions?: readonly string[];
      readonly stripTitle?: string; readonly stripTools?: readonly string[];
      readonly keepOnlyTitle?: string; readonly keepOnly?: readonly string[];
      readonly throwTitle?: string; readonly throwHook?: "evaluate" | "context";
    };
    /** Appends `text` to the (completed) result of `tool` in tool.hook("execute.after"). */
    readonly afterAppend?: { readonly tool: string; readonly text: string };
    /** Rewrites `input.agent` of a `subagent` call from `from` to `to` in tool.hook("execute.before"). */
    readonly rewriteAgent?: { readonly from: string; readonly to: string };
    /** Appends ` [nonce <callID>]` to the description (child title) and `OMR_NONCE=<callID>` to the prompt of every subagent call (tool.hook("execute.before")). */
    readonly nonce?: boolean;
    /** Issue #84 P3.1 (I5): a subagent call whose description contains `descriptionContains` gets the router's last prompt line (`OMR_NONCE=…`) of the previous other subagent call instead of its own (runs after the router's execute.before). */
    readonly mixNonce?: { readonly descriptionContains: string };
    /** Issue #84 P3.1 (QA-P31-1-2): after the router's execute.before, a call's `path`/`filePath` equal to `from` becomes `to` (the host then asks its own permissions for `to`). `$ROOT` in either is the host's temp root. */
    readonly retarget?: readonly { readonly from: string; readonly to: string }[];
  };
}
export interface Seed { readonly key: OutcomeKey; readonly pass: number; readonly fail: number }
/** `taskkill` (win32 tree kill only): `{ rounds, tree, kills, survivors, strays, errors }` of `stopTree` (`process-tree.ts`). */
export interface Teardown { pid?: number; method: string; taskkill?: Obj; exitCode: number | null | undefined; hostPort: number; hostPortClosed: boolean; providerStopped: boolean; rootRemoved: boolean }
/** `Teardown.method` of the win32 tree kill. */
export const TREE_KILL_METHOD = "taskkill /F /PID <pid> per tree member, children first, the root last (no /T)";
/** The image name Win32_Process reports for a spawned file: its base name, `.exe` added when it has no extension (libuv's search). */
const imageName = (file: string): string => path.extname(file) === "" ? `${path.basename(file)}.exe` : path.basename(file);

const liveHosts = new Set<RoutingHost>();
/** Every session id any isolated host of this run held (roots and children), kept so the live-store check can show none of them reached the user's store. */
export const seenSessionIDs = new Set<string>();
/** Every project / location directory of every isolated host of this run (as the host reports it and as the harness created it), for `noticeFiles()` in the live-store check (QA-3.2-R2-7). */
export const seenProjectDirs = new Set<string>();

export class RoutingHost {
  readonly provider = new RoutingProvider();
  /** The CPX front in front of {@link provider} (only when `HostOptions.provider` is set): queue faults and read captures here. It survives `restart()`. */
  readonly front?: CpxFront;
  client!: HostClient;
  baseUrl = "";
  authorization = "";
  project = "";
  port = 0;
  envKeys: string[] = [];
  readonly outcomes: string;
  readonly observationDirectory: string;
  readonly logs: { hooks: string; events: string; dump: string };
  readonly configHome: string;
  private child?: ChildProcess;
  /** win32: the current child's tree (#95), its root registered by `launch()` once the host listens. */
  private tree?: ProcessTree;
  private output = "";
  private teardown?: Promise<Teardown>;
  private launches = 0;
  private observationsSealed = false;
  /** What `launch()` needs again on `restart()`: fixed at the first boot (config files, env dirs, probe/pre-probe locations). */
  private plan?: { executable: string; env: Record<string, string | undefined>; probeConfig: string; preProbe?: string; preProbeConfig: string };

  private constructor(readonly root: string, readonly options: HostOptions) {
    if (options.provider) this.front = new CpxFront(options.provider);
    this.outcomes = path.join(root, "outcomes");
    this.observationDirectory = path.join(root, "v2-observations");
    this.logs = { hooks: path.join(root, "hooks.jsonl"), events: path.join(root, "events.jsonl"), dump: path.join(root, "dump.json") };
    this.configHome = path.join(root, "home", ".config", "opencode");
  }

  static async start(name: string, options: HostOptions = {}): Promise<RoutingHost> {
    for (const extra of options.extraPlugins ?? []) if (!path.isAbsolute(extra)) throw new Error(`HostOptions.extraPlugins entries must be absolute paths: ${extra}`);
    for (const pre of options.prePlugins ?? []) if (!path.isAbsolute(pre)) throw new Error(`HostOptions.prePlugins entries must be absolute paths: ${pre}`);
    if (options.keyedDataHome !== undefined && (!path.isAbsolute(options.keyedDataHome) || options.provider?.upstream === undefined)) {
      throw new Error("HostOptions.keyedDataHome must be an absolute path and requires provider.upstream (the keyed lane talks to the real provider only)");
    }
    const made = await mkdtemp(path.join(tmpdir(), `omr-p32-${name}-`));
    const root = options.longPaths ? realpathSync.native(made) : made;
    const host = new RoutingHost(root, options);
    liveHosts.add(host);
    try { return await (options.diagnostics ? options.diagnostics.timing.span("host.boot", () => host.boot()) : host.boot()); }
    catch (error) { await host.stop().catch(() => undefined); throw error; }
  }

  /** Router override file: the smoke preset + the caller's overrides; `routing.outcomes.path` is forced to the temp store. */
  overrideFile(extra: Obj = {}): Obj {
    const o = this.options;
    const overridesNow = obj(typeof o.overrides === "function" ? o.overrides(this.root) : o.overrides);
    const merged: Obj = {
      activePreset: "smoke", defaultTier: "fast", presets: { smoke: SMOKE_PRESET },
      ...overridesNow, ...extra,
    };
    const enforcement = { ...obj(overridesNow.enforcement), ...obj(extra.enforcement) };
    merged.enforcement = { ...enforcement, verify: { testBaseline: false, ...obj(enforcement.verify) } };
    const routingNow = typeof o.routing === "function" ? o.routing(this.root) : o.routing;
    const routing = routingNow === undefined ? { engine: "shadow" } : routingNow;
    if (routing !== null) merged.routing = { ...routing, ...obj(extra.routing), outcomes: { ...obj(obj(routing).outcomes), path: this.outcomes } };
    return merged;
  }

  /** Rewrites the router override file (the adapter hot-reloads it on the next prompt). */
  async writeOverrides(extra: Obj = {}): Promise<void> {
    await mkdir(this.configHome, { recursive: true });
    await writeFile(path.join(this.configHome, "opencode-model-router.overrides.jsonc"), JSON.stringify(this.overrideFile(extra), null, 1));
  }

  private async boot(): Promise<this> {
    const timing = this.options.diagnostics?.timing;
    timing?.mark("host.executable.start");
    const executable = v2Executable();
    const version = spawnSync(executable, ["--version"], { encoding: "utf8", timeout: 15_000, windowsHide: true });
    if (!/^(?:opencode v)?2\./.test(version.stdout.trim())) throw new Error(`not an OpenCode 2 executable: ${version.stdout} ${version.stderr}`);
    bootedHostVersion = version.stdout.trim();
    timing?.mark("host.executable.end");
    timing?.mark("host.environment.start");
    const env: Record<string, string | undefined> = {};
    for (const [name, value] of Object.entries(process.env)) if (ENV_ALLOWLIST.has(name.toUpperCase())) env[name] = value;
    for (const [name, dir] of Object.entries({ HOME: "home", USERPROFILE: "home", XDG_CONFIG_HOME: "config", XDG_DATA_HOME: "data", XDG_CACHE_HOME: "cache", XDG_STATE_HOME: "state", APPDATA: "appdata", LOCALAPPDATA: "localappdata", TEMP: "tmp", TMP: "tmp", TMPDIR: "tmp" })) {
      // #189 keyed lane: the REAL data home (the host's own credential store); the harness never creates or writes anything there.
      if (name === "XDG_DATA_HOME" && this.options.keyedDataHome !== undefined) { env[name] = this.options.keyedDataHome; continue; }
      env[name] = path.join(this.root, dir);
      await mkdir(env[name]!, { recursive: true });
    }
    if (this.options.v2Observations) {
      await mkdir(this.observationDirectory, { recursive: true });
      env.MODEL_ROUTER_V2_OBSERVATIONS = this.observationDirectory;
    }
    this.project = path.join(this.root, "project");
    await mkdir(this.project, { recursive: true });
    timing?.mark("host.environment.end");
    timing?.mark("host.prepare.start");
    if (this.options.prepare) await this.options.prepare({ root: this.root, project: this.project });
    timing?.mark("host.prepare.end");
    timing?.mark("host.config.start");
    await mkdir(this.outcomes, { recursive: true });
    const probe = path.join(this.root, "probe-plugin");
    await mkdir(probe, { recursive: true });
    await writeFile(path.join(probe, "package.json"), JSON.stringify({ name: "routing-smoke-probe", type: "module", exports: { ".": "./server.mjs", "./server": "./server.mjs" } }));
    await writeFile(path.join(probe, "server.mjs"), PROBE_PLUGIN);
    for (const file of [this.logs.hooks, this.logs.events]) await writeFile(file, "");
    const probeConfig = path.join(this.root, "probe-config.json");
    // `$ROOT` in any probe string (e.g. a `retarget` path) is this host's temp root, which only exists from here on.
    if (this.options.probe) await writeFile(probeConfig, JSON.stringify(this.options.probe).replaceAll("$ROOT", JSON.stringify(this.root).slice(1, -1)));
    // Issue #84 P3.1: the optional pre-probe, loaded BEFORE the router (plugin order = hook order).
    const preProbe = this.options.preProbe ? path.join(this.root, "pre-probe-plugin") : undefined;
    const preProbeConfig = path.join(this.root, "pre-probe-config.json");
    if (preProbe) {
      await mkdir(preProbe, { recursive: true });
      await writeFile(path.join(preProbe, "package.json"), JSON.stringify({ name: "routing-smoke-preprobe", type: "module", exports: { ".": "./server.mjs", "./server": "./server.mjs" } }));
      await writeFile(path.join(preProbe, "server.mjs"), PRE_PROBE_PLUGIN);
      await writeFile(preProbeConfig, JSON.stringify(this.options.preProbe));
    }
    if (this.options.seed && this.options.seed.length > 0) await seedOutcomes(this.outcomes, this.options.seed);
    await this.writeOverrides();
    timing?.mark("host.provider.start");
    const innerURL = await this.provider.start();
    const baseURL = this.front ? await this.front.start(innerURL) : innerURL;
    timing?.mark("host.provider.end");
    const root = this.options.rootModel ?? ROOT_MODEL;
    const configDir = path.join(env.XDG_CONFIG_HOME!, "opencode");
    await mkdir(configDir, { recursive: true });
    await writeFile(path.join(configDir, "opencode.json"), JSON.stringify({
      $schema: "https://opencode.ai/config.json",
      model: ref(root),
      plugins: [...(preProbe ? [preProbe] : []), ...(this.options.prePlugins ?? []), ...(this.options.withoutRouter ? [] : [ROOT]), ...(this.options.extraPlugins ?? []), probe],
      // #189 keyed lane: no apiKey, so the host authenticates from its own credential store (keyedDataHome).
      providers: { anthropic: { settings: this.options.keyedDataHome !== undefined ? { baseURL } : { baseURL, apiKey: SMOKE_API_KEY } }, ...this.resolveProviders(baseURL) },
      ...obj(typeof this.options.hostConfig === "function" ? this.options.hostConfig(this.root) : this.options.hostConfig),
    }));
    this.plan = { executable, env, probeConfig, preProbe, preProbeConfig };
    timing?.mark("host.config.end");
    await this.launch();
    return this;
  }

  /** Spawns the host process with the fixed {@link plan} and waits until it listens and its plugins are active: a NEW password, port, client and authorization each time. Writes no config file and truncates no log. */
  private async launch(): Promise<void> {
    const timing = this.options.diagnostics?.timing;
    const launch = ++this.launches;
    timing?.mark("host.launch.start", { launch });
    const { executable, env, probeConfig, preProbe, preProbeConfig } = this.plan!;
    const password = randomBytes(24).toString("base64url");
    Object.assign(env, {
      OPENCODE_PASSWORD: password, OPENCODE_TEST_HOME: env.HOME, PWD: this.project,
      OPENCODE_CONFIG_PROJECT_DISABLE: "true", OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_DISABLE_MODELS_FETCH: "true", OPENCODE_FILEWATCHER_DISABLE: "true",
      SMOKE_HOOKS: this.logs.hooks, SMOKE_EVENTS: this.logs.events, SMOKE_DUMP: this.logs.dump,
      ...(this.options.probe ? { SMOKE_PROBE_CONFIG: probeConfig, SMOKE_PLUGIN_TOOL_URL: pathToFileURL(path.join(ROOT, "node_modules", "@opencode-ai", "plugin", "dist", "tool.js")).href } : {}),
      ...(preProbe ? { SMOKE_PREPROBE_CONFIG: preProbeConfig } : {}),
    });
    this.envKeys = Object.keys(env).sort();
    // No credential-shaped variable may reach the host; OPENCODE_PASSWORD is the harness's own random one.
    const leaked = this.envKeys.filter(name => CREDENTIAL_NAME.test(name) && name !== "OPENCODE_PASSWORD");
    if (leaked.length > 0) throw new Error(`credential-shaped variable(s) would reach the host: ${leaked.join(",")}`);
    this.port = await pickFetchSafePort();
    const outputFrom = this.output.length; // `output` accumulates across children: only this child's lines can announce its address
    // #95: on win32 the kill follows this child's own tree (process-tree.ts); its baseline is the process table BEFORE the spawn.
    const tree = process.platform === "win32" ? new ProcessTree(await processTable(), Date.now()) : undefined; // throws on an empty baseline
    timing?.mark("host.spawn.start", { launch });
    const child = spawn(executable, ["serve", "--hostname", "127.0.0.1", "--port", String(this.port), "--print-logs"], { cwd: this.project, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    this.child = child;
    this.tree = tree;
    // Read at once, judged only after the listening line: an early exit still reports "exited early".
    const rootRow = tree && child.pid !== undefined ? processInfo(child.pid) : undefined;
    timing?.mark("host.spawn.returned", { launch, pid: child.pid });
    child.stdout!.on("data", chunk => { this.output += chunk; });
    child.stderr!.on("data", chunk => { this.output += chunk; });
    this.baseUrl = await waitFor("host to listen", () => {
      // A signal-terminated child (SIGTERM/SIGKILL on POSIX) has exitCode null and signalCode set; both mean it is gone.
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`OpenCode 2 exited early:\n${this.output}`);
      return /server listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(this.output.slice(outputFrom))?.[1];
    }, HOST_START_MS);
    this.restartProgress?.("host-booting");
    timing?.mark("host.listening.observed", { launch });
    if (tree) this.registerRoot(child, tree, await rootRow);
    this.authorization = basic("opencode", password);
    timing?.mark("host.client.start", { launch });
    this.client = await loadClient(this.baseUrl, this.authorization);
    timing?.mark("host.client.end", { launch });
    timing?.mark("host.catalog.start", { launch });
    await this.client.agent.list(); // a catalog read starts the native plugin graph
    this.restartProgress?.("host-booting");
    timing?.mark("host.catalog.end", { launch });
    const wanted = [...(preProbe ? ["routing-smoke-preprobe"] : []), ...(this.options.withoutRouter ? ["routing-smoke-probe"] : ["opencode-model-router", "routing-smoke-probe"])];
    for (const id of wanted) {
      timing?.mark("host.plugin.wait.start", { launch, plugin: id });
      const state = await waitFor(`${id} plugin state`, async () => {
        const found = (await this.client.plugin.list()).data.find(p => p.id === id)?.state;
        return found && (found.status === "active" || found.status === "failed") ? found : undefined;
      }, HOST_START_MS);
      if (state.status !== "active") throw new Error(`${id} plugin is ${state.status}: ${state.error ?? ""}\n${this.output}`);
      this.restartProgress?.("host-booting");
      timing?.mark("host.plugin.wait.end", { launch, plugin: id });
    }
    timing?.mark("host.launch.end", { launch });
  }

  /**
   * CPX 0.1.0: stops ONLY the host process (same kill as `stop()`), waits for its port to close, then boots it again with the SAME
   * root, project, HOME/XDG dirs, config files, outcome store and provider (and front). Nothing one-time is redone: no seed, no
   * override/probe/opencode.json rewrite, no log truncation (hooks/events observed before the restart survive). New password,
   * port, client and authorization. `stop()` still works afterwards. Opt-in `{ tree: false, serverPid }` kills only the
   * SDK-reported server pid (no descendants); `beforeRelaunch` can observe the kill with the provider still live.
   * The default kill path is unchanged. `onPhase` (smoke-only, optional) reports the restart's progress to a caller that waits on
   * it: "host-stopping" before the kill, "host-stopped" once the old port closed, "host-booting" at the relaunch and again after
   * each boot step that completed (listening line, catalog, each plugin), "host-ready" when the relaunch returned.
   */
  async restart(options?: { tree: false; serverPid: number; beforeRelaunch?: () => Promise<void> }, onPhase?: (phase: "host-stopping" | "host-stopped" | "host-booting" | "host-ready") => void): Promise<void> {
    if (this.teardown) throw new Error("RoutingHost.restart(): the host is already stopped");
    if (!this.plan) throw new Error("RoutingHost.restart(): the host never booted");
    const oldPort = this.port;
    onPhase?.("host-stopping");
    if (options?.tree === false) {
      const pid = options.serverPid;
      if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) throw new Error("RoutingHost.restart(): invalid server pid");
      if (process.platform === "win32") {
        const result = spawnSync("taskkill", ["/PID", String(pid), "/F"], { encoding: "utf8", windowsHide: true });
        if (result.status !== 0) throw new Error(`RoutingHost.restart(): server-only taskkill failed: ${result.error?.message ?? result.stderr}`);
      } else process.kill(pid, "SIGKILL");
    } else await this.killChild();
    await waitFor("old host port to close", async () => (await portOpen(oldPort)) ? undefined : true, 10_000, 200);
    onPhase?.("host-stopped");
    if (options?.beforeRelaunch) await options.beforeRelaunch();
    onPhase?.("host-booting");
    this.restartProgress = onPhase;
    try { await this.launch(); } finally { this.restartProgress = undefined; }
    onPhase?.("host-ready");
  }
  /** Set only while `restart` relaunches: `launch` reports each completed boot step through it. */
  private restartProgress: ((phase: "host-booting") => void) | undefined;

  /**
   * #95: registers the spawned child as its tree's root (name, created after the spawn, not in the baseline: `ProcessTree.setRoot`).
   * `row` was read while the child had not exited (checked here): until its exit is processed Node holds the child's handle, so
   * the pid could not have been reused by another process during that read.
   */
  private registerRoot(child: ChildProcess, tree: ProcessTree, row: ProcessRow | undefined): void {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`OpenCode 2 exited early:\n${this.output}`);
    if (row === undefined) throw new Error(`spawned pid ${child.pid} is not in the process table`);
    tree.setRoot(row, imageName(child.spawnfile));
  }

  /**
   * Kills the current host process and waits (bounded) for it to close. win32: `stopTree` (process-tree.ts, shared with
   * tui-pty.ts) — the tree's members collected by parent pid AND creation time, each re-read and then killed with
   * `taskkill /F /PID` (never `/T`, which with pid reuse can reach unrelated processes), children first, the root last, then
   * `ChildProcess.kill()` (handle-based, so pid-safe). Without a registered root (a launch that failed first) only that handle
   * kill runs. Elsewhere: SIGTERM.
   */
  private async killChild(): Promise<{ method: string; taskkill?: Obj }> {
    const child = this.child;
    const pid = child?.pid;
    let method = "none (never started or already exited)";
    let taskkill: Obj | undefined;
    if (child && child.exitCode === null && child.signalCode === null) {
      const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
      const killByHandle = () => { if (child.exitCode === null && child.signalCode === null) try { child.kill(); } catch { /* already gone */ } };
      const tree = this.tree;
      if (process.platform === "win32" && pid !== undefined && tree?.root?.ProcessId === pid) {
        const result = await stopTree(tree, killByHandle);
        method = TREE_KILL_METHOD;
        taskkill = { ...result, tree: [...tree.members.values()], kills: [...tree.kills] };
      } else if (process.platform === "win32") { killByHandle(); method = "ChildProcess.kill() of the root only (no tracked tree)"; }
      else { child.kill(); method = "SIGTERM"; }
      await Promise.race([closed, delay(10_000)]);
    }
    return { method, taskkill };
  }

  /** Extra providers: values may contain the placeholder `$BASE_URL`, replaced by the scripted provider's base URL. */
  private resolveProviders(baseURL: string): Obj {
    return JSON.parse(JSON.stringify(this.options.providers ?? {}).replaceAll("$BASE_URL", baseURL)) as Obj;
  }

  stop(): Promise<Teardown> { return this.teardown ??= this.doStop(); }
  /** End-of-run only: dispose ALL live adapters so their observation streams receive real end seals.
   * Awaiting eviction is the adapter's disposal barrier; close() drains the deferred sink before sealing.
   * flush() alone would not seal it. Collect accepted G8 evidence only AFTER this method resolves.
   * No further location/session calls may follow: they could start a new, unsealed adapter. Never use this
   * before the resilience smoke's intentional hard restart (that would change the recovery experiment).
   */
  async sealObservations(): Promise<void> {
    if (!this.options.v2Observations) throw new Error("v2 observations were not enabled");
    const locations = await this.client.debug.location.list();
    // Dispose secondary locations first; the project holds the executor until all child adapters are gone.
    locations.sort((a, b) => Number(a.directory === this.project) - Number(b.directory === this.project));
    for (const location of locations) await this.client.debug.location.evict({ location });
    this.observationsSealed = true;
  }
  private async collectDiagnostics(point: "before-stop" | "after-kill"): Promise<void> {
    const diagnostics = this.options.diagnostics;
    if (!diagnostics) return;
    try { await diagnostics.timing.span(`host.diagnostics.${point}`, () => diagnostics.collect(this, point)); }
    catch { diagnostics.timing.mark("host.diagnostics.capture-failed", { stage: point }); } // Never prevent process cleanup.
  }
  private async doStop(): Promise<Teardown> {
    const child = this.child;
    const pid = child?.pid;
    if (this.options.diagnostics) await this.collectDiagnostics("before-stop");
    // Every session id this host ever created, from its own event log (the session list misses children the runner already deleted), plus what it holds now.
    try {
      for (const e of await this.rawEvents()) {
        if (e.type === "session.created") for (const id of [obj(e.data).sessionID, obj(e.data).parentID]) if (typeof id === "string") seenSessionIDs.add(id);
        for (const dir of [obj(e.location).directory, e.__instance]) if (typeof dir === "string" && dir !== "") seenProjectDirs.add(dir);
      }
    } catch { /* no event log */ }
    seenProjectDirs.add(this.project);
    seenProjectDirs.add(path.join(this.root, "config", "opencode"));
    // #189 keyed lane: the session list would be the owner's own store, so it is not walked.
    if (child && child.exitCode === null && !this.observationsSealed && this.options.keyedDataHome === undefined) { try { for (const s of await this.everySession()) seenSessionIDs.add(s.id); } catch { /* the host is already gone */ } }
    const { method, taskkill } = await this.killChild();
    const frontStopped = this.front ? await this.front.stop().then(() => true, () => false) : true;
    const providerStopped = (await this.provider.stop().then(() => true, () => false)) && frontStopped;
    if (this.options.diagnostics) await this.collectDiagnostics("after-kill");
    const hostPortClosed = this.port === 0 ? true : await waitFor("host port to close", async () => (await portOpen(this.port)) ? undefined : true, 10_000, 200).catch(() => false);
    liveHosts.delete(this);
    const rootRemoved = await rm(this.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).then(() => !existsSync(this.root), () => false);
    return { pid, method, taskkill, exitCode: child?.exitCode, hostPort: this.port, hostPortClosed, providerStopped, rootRemoved };
  }

  /** Makes the server base-configuration location live (as S3b did): a second plugin instance (location) starts in the same process. */
  async makeBaseLocationLive(): Promise<string> {
    const base = path.join(this.root, "config", "opencode");
    const url = new URL("/api/model", this.baseUrl);
    url.searchParams.set("location[directory]", base);
    await waitFor("base-config catalog", async () => {
      const response = await fetch(url, { headers: { authorization: this.authorization }, signal: AbortSignal.timeout(30_000) });
      return ((obj(JSON.parse(await response.text())).data ?? []) as ModelInfo[]).length > 0 ? true : undefined;
    }, 30_000, 250);
    await waitFor("a second plugin instance", async () => new Set((await this.rawEvents()).filter(e => e.type === "probe.instance.started").map(e => e.__iid)).size >= 2 ? true : undefined, 30_000, 250);
    return base;
  }
  /** Polls every session of the host while a delegation runs (the runner removes its producer and grader children when it ends). */
  watchSessions(everyMs = 120): { stop(): Promise<Map<string, SessionTimeline>> } {
    const timeline = new Map<string, SessionTimeline>();
    let running = true;
    const loop = (async () => {
      while (running) {
        try {
          for (const s of await this.everySession()) {
            const view = { agent: s.agent, model: s.model ? ref(s.model) : undefined, input: s.tokens?.input ?? 0, output: s.tokens?.output ?? 0, cost: s.cost ?? 0 };
            const entry = timeline.get(s.id) ?? { id: s.id, parentID: s.parentID, firstSeen: Date.now(), snapshots: [] };
            timeline.set(s.id, entry);
            const last = entry.snapshots.at(-1);
            if (last === undefined || last.agent !== view.agent || last.model !== view.model || last.input !== view.input || last.output !== view.output) entry.snapshots.push({ at: Date.now(), ...view });
          }
        } catch { /* a session removed between list and get */ }
        await delay(everyMs);
      }
    })();
    return { stop: async () => { running = false; await loop; return timeline; } };
  }
  /** The events of one session (de-duplicated by event id). */
  async eventsOf(sessionID: string): Promise<EventRecord[]> { return (await this.events()).filter(e => obj(e.data).sessionID === sessionID); }
  /** A read-only GET against THIS isolated host (never the user's service). */
  async getJson(route: string): Promise<unknown> {
    const url = new URL(route, this.baseUrl);
    url.searchParams.set("location[directory]", this.project);
    const response = await fetch(url, { headers: { authorization: this.authorization }, signal: AbortSignal.timeout(30_000) });
    return JSON.parse(await response.text());
  }
  tail(chars = 3_000): string { return this.output.slice(-chars); }
  /** Every host log line that mentions the router at warn/error level (the plugin's own diagnostics). */
  routerLogLines(): string[] { return this.output.split(/\r?\n/).filter(line => /\[router\]|\[model-router\]/.test(line) && /(WARN|ERROR)/i.test(line)); }
  /** Host log lines at ERROR level (a failed model initialization, a failed session drain…). */
  errorLines(): string[] { return this.output.split(/\r?\n/).filter(line => /level=ERROR/.test(line)); }
  async hooks(): Promise<HookRecord[]> { return jsonl<HookRecord>(this.logs.hooks); }
  async rawEvents(): Promise<EventRecord[]> { return jsonl<EventRecord>(this.logs.events); }
  /** rawEvents() with duplicates (the same event id seen by several plugin instances) removed. */
  async events(): Promise<EventRecord[]> {
    const seen = new Set<string>();
    return (await this.rawEvents()).filter(e => { if (typeof e.id !== "string") return true; if (seen.has(e.id)) return false; seen.add(e.id); return true; });
  }
  /** The project and location directories of this host: the one the harness made, the base-configuration location, and every directory its events name (as the host spells them). */
  async projectDirs(): Promise<string[]> {
    const dirs = new Set<string>([this.project, path.join(this.root, "config", "opencode")]);
    for (const e of await this.rawEvents()) for (const dir of [obj(e.location).directory, e.__instance]) if (typeof dir === "string" && dir !== "") dirs.add(dir);
    return [...dirs];
  }
  /** The opencode.json the harness generated for this host (what the host loaded, e.g. to prove an agent entry has no `model`). */
  async hostConfigOnDisk(): Promise<Obj> { return obj(JSON.parse(await readFile(path.join(this.root, "config", "opencode", "opencode.json"), "utf8"))); }
  async dump(): Promise<Obj | undefined> { return existsSync(this.logs.dump) ? obj(JSON.parse(await readFile(this.logs.dump, "utf8"))) : undefined; }

  /** The scripted root orchestrator: a root session on the scripted model with a session-level allow-all (no `ask` can block headless). */
  async newRoot(title: string, model: ModelRef = this.options.rootModel ?? ROOT_MODEL, directory: string = this.project, permissions: Rule[] = [{ action: "*", resource: "*", effect: "allow" }]): Promise<string> {
    return (await this.client.session.create({ agent: "build", model, title, location: { directory }, permissions })).id;
  }

  /** Prompts the root so that its scripted model emits one tool call; waits for the matching execute.after and for the root to go idle. */
  async call(rootID: string, tool: "subagent" | "delegate", input: Obj, timeoutMs = 120_000): Promise<Dispatched> {
    const seen = new Set((await this.hooks()).filter(h => h.hook === "after" && h.sessionID === rootID && h.tool === tool).map(h => h.callID));
    const seenBefore = new Set((await this.hooks()).filter(h => h.hook === "before" && h.sessionID === rootID && h.tool === tool).map(h => h.callID));
    const errorsBefore = this.provider.errors.length;
    // A resume continues a stored conversation: the new run is the one that grows it past this many messages.
    const resumeOf = str(input.sessionID);
    const baseline = this.awaitBackgroundChildren && resumeOf !== undefined ? (await this.client.session.context({ sessionID: resumeOf })).length : 0;
    // The root's history keeps the reports of the child's earlier runs: only a report past these is the new run's.
    const knownReports = this.awaitBackgroundChildren && resumeOf !== undefined ? reportBlocksIn(this.requestsOf(rootID), resumeOf) : [];
    const requestsBefore = this.requestsOf(rootID).length;
    await this.client.session.prompt({ sessionID: rootID, text: `${tool === "subagent" ? "SPIKE_CALL" : "SPIKE_DELEGATE"}=${JSON.stringify(input)}` });
    // A scripted-provider error (a 400 to the host) fails the wait at once with its text, as `callMany` does; only errors that arrived since THIS call count.
    // Fail fast too on the contradictory state: the root's model already got the call's tool result but no execute.after was recorded — the call was
    // rejected before it ran (an execute.before refusal, e.g. the resume of a child still held for verification), so no after will ever come.
    let answeredAt: number | undefined;
    const after = await waitFor(`${tool} execute.after of ${rootID}`, async () => {
      if (this.provider.errors.length > errorsBefore) throw new Error(`scripted provider error while waiting for ${tool} execute.after of ${rootID}: ${this.provider.errors.at(-1)}`);
      const found = (await this.hooks()).find(h => h.hook === "after" && h.sessionID === rootID && h.tool === tool && !seen.has(h.callID));
      if (found !== undefined) return found;
      const answered = answeredWithoutAfter(this.requestsOf(rootID).slice(requestsBefore), this.provider);
      if (answered !== undefined) {
        answeredAt ??= Date.now();
        // execute.after is written (synchronously) before the host sends the next request; the grace only covers a slow file read here.
        if (Date.now() - answeredAt > 3_000) throw new Error(`${tool} call ${answered.callID} of ${rootID} ended without execute.after (refused before it ran): the root's model got this tool result in request #${answered.seq}: ${answered.text.slice(0, 600)}`);
      }
      return undefined;
    }, timeoutMs).catch(async (error: unknown) => {
      // A timeout names what the hooks did see: a `before` without an `after` is a call that started and never ended; no `before` at all is a call that never reached the probe
      // (refused by an earlier hook, or never made). The root's own requests say whether its model answered at all.
      if (!(error instanceof Error) || !error.message.startsWith("Timed out waiting for")) throw error;
      const hooks = await this.hooks();
      const befores = hooks.filter(h => h.hook === "before" && h.sessionID === rootID && h.tool === tool && !seenBefore.has(h.callID));
      const requests = this.requestsOf(rootID).slice(-3).map(r => `#${r.seq} ${r.kind ?? "?"} ${r.reply}${r.toolResult ? " (after a tool result)" : ""}`);
      throw new Error(`${error.message} [new ${tool} before records: ${befores.length} (${befores.map(b => b.callID).join(", ") || "none"}); provider errors since the call: ${this.provider.errors.length - errorsBefore}; the root's last requests: ${requests.join("; ") || "none"}]`);
    });
    const before = (await this.hooks()).find(h => h.hook === "before" && h.callID === after.callID);
    if (!before) throw new Error(`no execute.before record for ${after.callID}`);
    await this.settle(rootID);
    const output = obj(obj(after.result).output);
    const failed = /sessionID: (ses_[A-Za-z0-9]+)/.exec(String(obj(after.error).string ?? ""))?.[1];
    const childID = str(output.sessionID) ?? failed;
    if (this.awaitBackgroundChildren && tool === "subagent" && output.status === "running" && childID !== undefined) {
      await this.awaitBackground(rootID, [{ childID, baseline, reports: childID === resumeOf ? knownReports : [] }]);
    }
    return { before, after, callID: after.callID, childID };
  }
  /**
   * OpenCode 2.3+ runs every subagent in the background: the parent's `execute.after` carries `status: "running"` and returns at once, the child
   * runs on, and its report reaches the parent later (the host's `<background-result>`, or the router's `<router-verdict>` once verification
   * ended). A test that reads the child (its tool states, its requests) or resumes it must wait for that. Opt-in per host (default off: other
   * smokes rely on the immediate return).
   */
  awaitBackgroundChildren = false;
  /** What {@link awaitBackground} observed (failure diagnostics): per child, how long the run and the delivery took, or that the delivery never came. */
  readonly backgroundNotes: string[] = [];
  /**
   * Waits for each child's NEW run to finish (it has left the active set and its stored conversation grew past `baseline` messages and ends with
   * `idle`), then — best effort, never failing — for the report about that run to reach the root (a report past `reports`, the ones the root
   * held before a resume; see {@link newReportsIn}), then for the root to settle. A child that never finishes fails with that message.
   */
  async awaitBackground(rootID: string, children: readonly { childID: string; baseline: number; reports?: readonly string[] }[], timeoutMs = 90_000, deliveryMs = 45_000): Promise<void> {
    for (const { childID, baseline, reports = [] } of children) {
      const started = Date.now();
      // The last state seen, for the timeout message; a run that ENDED failed or interrupted since the call fails at once with its event.
      let last = "not polled yet";
      const label = `background child ${childID} to finish its run (stored messages past ${baseline}, last one idle)`;
      await waitFor(label, async () => {
        const ended = (await this.eventsOf(childID)).find(e => (e.__t ?? 0) >= started && /^session\.execution\.(failed|interrupted)$/.test(e.type));
        if (ended !== undefined) throw new Error(`${label}: the run ended ${ended.type.slice("session.execution.".length)}: ${JSON.stringify(clip(ended.data, 600))}`);
        const active = Object.hasOwn(await this.client.session.active(), childID);
        const context = await this.client.session.context({ sessionID: childID });
        last = `active=${active}, ${context.length} stored messages, last ${String(obj(context.at(-1)).type ?? "none")}`;
        if (active) return undefined;
        return context.length > baseline && obj(context.at(-1)).type === "idle" ? true : undefined;
      }, timeoutMs, 200).catch((error: unknown) => {
        if (error instanceof Error && error.message.startsWith("Timed out waiting for")) throw new Error(`${error.message} [last seen: ${last}]`);
        throw error;
      });
      const ran = Date.now() - started;
      const delivered = await waitFor(`the report about ${childID} in ${rootID}`, () => (newReportsIn(this.requestsOf(rootID), childID, reports).length > 0 ? true : undefined), deliveryMs, 250).then(() => true, () => false);
      this.backgroundNotes.push(`${childID}: run finished after ${ran} ms; report to the root ${delivered ? `seen after ${Date.now() - started} ms` : `NOT seen within ${deliveryMs} ms`}`);
    }
    await this.settle(rootID);
  }
  /**
   * The reports about `childID` in the root's conversation, as the root's newest provider request carries them: a `<background-result …>` or a
   * `<router-verdict …>` text block that names the child (the call's own `running` acknowledgement mentions the tag too and is not one).
   */
  reportsAbout(rootID: string, childID: string): string[] { return reportsIn(this.requestsOf(rootID), childID); }
  /** One parent turn that emits SEVERAL `subagent` calls in a single reply (`SPIKE_CALLS=[…]`); waits for every matching execute.after. Results follow the order of the parent's execute.before records. */
  async callMany(rootID: string, inputs: Obj[], timeoutMs = 120_000): Promise<Dispatched[]> {
    const seen = new Set((await this.hooks()).filter(h => h.hook === "after" && h.sessionID === rootID && h.tool === "subagent").map(h => h.callID));
    await this.client.session.prompt({ sessionID: rootID, text: `SPIKE_CALLS=${JSON.stringify(inputs)}` });
    const afters = await waitFor(`${inputs.length} subagent execute.after of ${rootID}`, async () => {
      if (this.provider.errors.length > 0) throw new Error(`scripted provider error while waiting: ${this.provider.errors.at(-1)}`);
      const found = (await this.hooks()).filter(h => h.hook === "after" && h.sessionID === rootID && h.tool === "subagent" && !seen.has(h.callID));
      return found.length >= inputs.length ? found : undefined;
    }, timeoutMs);
    const hooks = await this.hooks();
    const befores = hooks.filter(h => h.hook === "before" && h.sessionID === rootID && h.tool === "subagent" && afters.some(a => a.callID === h.callID));
    await this.settle(rootID);
    const dispatched = befores.map(before => {
      const after = afters.find(a => a.callID === before.callID)!;
      return { before, after, callID: before.callID, childID: str(obj(obj(after.result).output).sessionID) };
    });
    if (this.awaitBackgroundChildren) {
      const running = dispatched.filter(d => d.childID !== undefined && obj(obj(d.after.result).output).status === "running");
      await this.awaitBackground(rootID, running.map(d => ({ childID: d.childID!, baseline: 0 })));
    }
    return dispatched;
  }
  /** `call("subagent", …)` that must identify exactly one child (from the result, or from a parent with exactly one child). */
  async dispatch(rootID: string, input: Obj): Promise<Dispatched & { childID: string }> {
    const d = await this.call(rootID, "subagent", input);
    if (d.childID) return { ...d, childID: d.childID };
    const kids = (await this.client.session.list({ parentID: rootID })).data;
    if (kids.length !== 1) throw new Error(`cannot identify the child: no sessionID in the result and ${kids.length} children (${JSON.stringify(d.after)})`);
    return { ...d, childID: kids[0]!.id };
  }
  async prompt(rootID: string, text: string): Promise<void> {
    await this.client.session.prompt({ sessionID: rootID, text });
    await this.settle(rootID);
  }
  /** Waits until the session is idle again (root turn fully finished). */
  async settle(sessionID: string): Promise<void> {
    await Promise.race([this.client.session.wait({ sessionID }), delay(90_000).then(() => { throw new Error(`session.wait(${sessionID}) timed out`); })]);
    await waitFor(`${sessionID} to leave the active set`, async () => Object.hasOwn(await this.client.session.active(), sessionID) ? undefined : true, 60_000);
  }
  async children(rootID: string): Promise<SessionInfo[]> { return (await this.client.session.list({ parentID: rootID, limit: 500 })).data; }
  async everySession(): Promise<SessionInfo[]> {
    const roots = (await this.client.session.list({ limit: 500 })).data;
    const all = new Map(roots.map(s => [s.id, s] as const));
    for (const r of roots) for (const c of (await this.client.session.list({ parentID: r.id, limit: 500 })).data) all.set(c.id, c);
    return [...all.values()];
  }
  /** Requests the provider received for one session. */
  requestsOf(sessionID: string): WireRequest[] { return this.provider.requests.filter(r => r.session === sessionID); }
  /** Text of the user messages of a session as the host stores them. */
  async userTexts(sessionID: string): Promise<string[]> {
    return (await this.client.session.context({ sessionID })).filter(m => m.type === "user").map(m => JSON.stringify(m));
  }

  // ---- the outcomes store on disk (what the plugin inside the host wrote) ----
  async decisionRows(): Promise<DecisionRow[]> { return (await this.logRows()).filter((r): r is DecisionRow => r.kind === "decision"); }
  async logRows(): Promise<LogRow[]> {
    const names = existsSync(this.outcomes) ? (await readdir(this.outcomes)).filter(n => /^decisions(\..+)?\.jsonl$/.test(n)).sort() : [];
    const rows: LogRow[] = [];
    for (const name of names) rows.push(...await jsonl<LogRow>(path.join(this.outcomes, name)));
    return rows;
  }
  async outcomeEntries(): Promise<Record<string, OutcomeEntrySnapshot>> {
    const file = path.join(this.outcomes, "outcomes.json");
    if (!existsSync(file)) return {};
    return obj(JSON.parse(await readFile(file, "utf8")).entries) as Record<string, OutcomeEntrySnapshot>;
  }
  /** The persister flushes the first write at once and then at most every 30 s (D15): poll for what the host has written. */
  async waitForRows(label: string, predicate: (rows: DecisionRow[]) => boolean, timeoutMs = 60_000): Promise<DecisionRow[]> {
    return waitFor(label, async () => { const rows = await this.decisionRows(); return predicate(rows) ? rows : undefined; }, timeoutMs, 500);
  }
  async waitForLogRows(label: string, predicate: (rows: LogRow[]) => boolean, timeoutMs = 70_000): Promise<LogRow[]> {
    return waitFor(label, async () => { const rows = await this.logRows(); return predicate(rows) ? rows : undefined; }, timeoutMs, 500);
  }
  async waitForEntries(label: string, predicate: (entries: Record<string, OutcomeEntrySnapshot>) => boolean, timeoutMs = 60_000): Promise<Record<string, OutcomeEntrySnapshot>> {
    return waitFor(label, async () => { const entries = await this.outcomeEntries(); return predicate(entries) ? entries : undefined; }, timeoutMs, 500);
  }
  async storeListing(): Promise<{ name: string; size: number }[]> {
    const names = existsSync(this.outcomes) ? await readdir(this.outcomes) : [];
    return Promise.all(names.sort().map(async name => ({ name, size: (await stat(path.join(this.outcomes, name))).size })));
  }

  /**
   * Failure diagnostics, for a test that FAILED (never called on a pass; the caller writes the result, redacted, under the smoke's real
   * temp directory): per session what the scripted provider received (request count, kinds, replies, the scripted child's position,
   * the last tool results), what the probe's hooks recorded (before / after, call ids, status, arguments with their nonces, error),
   * the host's session events, the stored conversation, and the decision log (every row, so a missing binding note is visible).
   * Every section is best effort: a failing section is reported as `{ error }` and the others still run.
   */
  async failureSnapshot(): Promise<Obj> {
    const section = async <T>(fn: () => Promise<T> | T): Promise<T | { error: string }> => { try { return await fn(); } catch (error) { return { error: String(error) }; } };
    const countBy = (values: readonly string[]): Record<string, number> => values.reduce<Record<string, number>>((acc, v) => { acc[v] = (acc[v] ?? 0) + 1; return acc; }, {});
    const sessions = await section(() => this.everySession());
    const sessionIDs = Array.isArray(sessions) ? sessions.map(s => s.id) : [];
    const requestIDs = [...new Set(this.provider.requests.map(r => r.session ?? "<none>"))];
    const requests = Object.fromEntries(requestIDs.map(id => {
      const own = this.provider.requests.filter(r => (r.session ?? "<none>") === id);
      const lastWithResult = [...own].reverse().find(r => r.toolResult);
      return [id, {
        count: own.length,
        kinds: countBy(own.map(r => r.kind ?? "?")),
        replies: countBy(own.map(r => r.reply)),
        list: own.map(r => ({
          seq: r.seq, kind: r.kind, agent: r.agent, model: r.catalogModel, reply: r.reply, stream: r.stream, toolResult: r.toolResult, tools: r.toolNames.length, messages: r.messages.length,
          toolResultBlocks: this.provider.toolResultsOf(r.messages).length, script: this.provider.scriptPosition(r.messages), lastText: clip(r.lastText, 300),
        })),
        lastToolResults: lastWithResult === undefined ? [] : this.provider.toolResultsOf(lastWithResult.messages).slice(-3).map(x => ({ ...x, text: clip(x.text, 700) })),
      }];
    }));
    const hooks = await section(async () => (await this.hooks()).map(h => ({
      n: h.__n, hook: h.hook, session: h.sessionID, callID: h.callID, agent: h.agent, tool: h.tool, status: h.status,
      input: h.input === undefined ? undefined : clip(h.input, 1200), error: h.error === undefined ? undefined : clip(h.error, 700),
      result: h.result === undefined ? undefined : clip(h.result, 500),
    })));
    const events = await section(async () => {
      const bySession = new Map<string, { t?: number; type: string; detail?: unknown }[]>();
      for (const e of await this.events()) {
        const id = str(obj(e.data).sessionID) ?? str(e.sessionID);
        if (id === undefined) continue;
        const list = bySession.get(id) ?? [];
        bySession.set(id, list);
        list.push({ ...(e.__t === undefined ? {} : { t: e.__t }), type: e.type, ...(/fail|error|interrupt|retry|abort|denied|refus/i.test(e.type) ? { detail: clip(e.data, 500) } : {}) });
      }
      return Object.fromEntries([...bySession].map(([id, list]) => [id, { count: list.length, types: countBy(list.map(x => x.type)), last: list.slice(-40) }]));
    });
    const context = await section(async () => Object.fromEntries(await Promise.all(sessionIDs.map(async id => {
      const messages = await section(() => this.client.session.context({ sessionID: id }));
      return [id, Array.isArray(messages) ? messages.map(m => ({
        type: m.type ?? m.role,
        parts: arr(m.content).map(obj).map(p => {
          const state = obj(p.state);
          return p.type === "tool" ? { type: p.type, tool: p.tool ?? p.name, status: state.status, error: clip(state.error, 400), text: clip(state.content ?? state.output, 200) } : { type: p.type, text: clip(p.text, 200) };
        }),
      })) : messages];
    }))));
    const rows = await section(async () => {
      const all = await this.logRows();
      const decisions = all.filter((r): r is DecisionRow => r.kind === "decision");
      return {
        kinds: countBy(all.map(r => r.kind)),
        decisions: decisions.map(r => ({
          decisionID: r.decisionID, ts: r.ts, session: r.sessionID, child: r.childSessionID, reason: r.reason, binding: r.binding, role: r.role, tier: r.tier,
          resume: r.resume, explore: r.explore, switched: r.switched, signal: r.signal,
        })),
      };
    });
    return {
      host: evidenceHostVersion(), takenAt: new Date().toISOString(),
      sessions: Array.isArray(sessions) ? sessions.map(s => ({ id: s.id, parentID: s.parentID, agent: s.agent, title: s.title, model: s.model ? ref(s.model) : undefined })) : sessions,
      active: await section(() => this.client.session.active().then(a => Object.keys(a))),
      providerErrors: this.provider.errors, backgroundNotes: this.backgroundNotes, requests, hooks, events, context, decisionLog: rows,
      store: await section(() => this.storeListing()), hostErrors: this.errorLines(), routerWarnings: this.routerLogLines(), hostOutputTail: this.tail(4_000),
    };
  }
}

/**
 * The reports about `childID` in the newest of `requests` (the root's provider requests, oldest first) that carries any: a text block with a
 * `<background-result …>` or `<router-verdict …>` tag that names the child. The call's own `running` acknowledgement mentions the tag
 * in prose ("…will receive a <background-result …> message…") and is not a report.
 */
export function reportsIn(requests: readonly WireRequest[], childID: string): string[] {
  return [...new Set(reportBlocksIn(requests, childID))];
}

/** The report blocks {@link reportsIn} selects, in order and with repeats (one block per report the root's history holds). */
export function reportBlocksIn(requests: readonly WireRequest[], childID: string): string[] {
  const texts = (content: unknown): string[] => (typeof content === "string" ? [content] : arr(content).map(obj).flatMap(b => (typeof b.text === "string" ? [b.text] : typeof b.content === "string" ? [b.content] : [])));
  for (const request of [...requests].reverse()) {
    const found = request.messages.flatMap(m => texts(m.content))
      .filter(text => text.includes(childID) && /<(?:background-result|router-verdict)\b/.test(text) && !text.includes("is working in the background"));
    if (found.length > 0) return found;
  }
  return [];
}

/**
 * The report blocks about `childID` beyond `known` (the blocks the root held before a resume), as a multiset difference. A resumed
 * child's earlier reports stay in the root's history, so they never report the new run. Counted per text, not just compared, because
 * two runs with the same reply can give the same report text; a known block missing from the newest request is simply ignored.
 */
export function newReportsIn(requests: readonly WireRequest[], childID: string, known: readonly string[]): string[] {
  const left = new Map<string, number>();
  for (const text of known) left.set(text, (left.get(text) ?? 0) + 1);
  return reportBlocksIn(requests, childID).filter(text => {
    const n = left.get(text) ?? 0;
    if (n > 0) left.set(text, n - 1);
    return n === 0;
  });
}

/**
 * The root's tool call that its model got a tool result for, in `requests` (the root's provider requests since a `call`, oldest first): the scripted
 * provider names its tool calls `toolu_smoke_<seq>` (Anthropic) / `call_smoke_<seq>` (Responses) after the request that emitted them, so the call
 * is the one a `tool` reply emitted, and its result the `tool_result` / `function_call_output` naming it in a later request. Undefined when no
 * such result exists yet.
 */
export function answeredWithoutAfter(requests: readonly WireRequest[], provider: Pick<RoutingProvider, "toolResultsOf">): { callID: string; seq: number; text: string } | undefined {
  const ids = new Set(requests.filter(r => r.reply === "tool").flatMap(r => [`toolu_smoke_${r.seq}`, `call_smoke_${r.seq}`]));
  for (const r of requests) {
    if (!r.toolResult) continue;
    const result = provider.toolResultsOf(r.messages).find(x => x.id !== undefined && ids.has(x.id));
    if (result !== undefined && result.id !== undefined) return { callID: result.id, seq: r.seq, text: result.text };
  }
  return undefined;
}

/** Kills whatever a failed test left running. */
export async function stopAllHosts(): Promise<void> {
  for (const host of [...liveHosts]) await host.stop().catch(() => undefined);
}

/** Seeds an outcomes directory through the repo's own store and persister (no hand-written snapshot). */
export async function seedOutcomes(dir: string, seeds: readonly Seed[]): Promise<void> {
  const bundle = acquireOutcomes({ dir, tuning: DEFAULT_OUTCOME_TUNING, logger: { warn: () => undefined } });
  await bundle.ready;
  for (const { key, pass, fail } of seeds) {
    for (let i = 0; i < pass; i++) bundle.store.recordVerdict(key, "pass", { attemptID: `${key}:p${i}`, step: "dispatch" });
    for (let i = 0; i < fail; i++) bundle.store.recordVerdict(key, "fail", { attemptID: `${key}:f${i}`, step: "dispatch" });
  }
  await bundle.flusher.flushNow();
  await bundle.release();
}

// ----------------------------------------------------------------- evidence ----
let harnessIds: Obj | undefined;
function harnessGitIds(): Obj {
  if (harnessIds) return harnessIds;
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8", windowsHide: true }).trim();
    harnessIds = {
      headSha: git("rev-parse", "HEAD"),
      blobShas: Object.fromEntries(["test/smoke/routing-engine.smoke.test.ts", "test/smoke/helpers/routing-host.ts"].map(f => [f, git("hash-object", f)])),
      uncommittedChanges: git("status", "--porcelain", "--", "src", "test/smoke", "package.json").length > 0,
    };
  } catch (error) { harnessIds = { error: String(error) }; }
  return harnessIds;
}
/** #193: the `--version` answer of the last host `boot` checked (e.g. `opencode v2.4.2`); evidence names the real host. */
let bootedHostVersion: string | undefined;
/** The host version for an evidence record: the booted host's, else `OPENCODE_V2_BIN --version`. Never throws. */
export function evidenceHostVersion(): string {
  if (bootedHostVersion !== undefined) return bootedHostVersion;
  try {
    const result = spawnSync(v2Executable(), ["--version"], { encoding: "utf8", timeout: 15_000, windowsHide: true });
    const text = String(result.stdout ?? "").trim();
    return text === "" ? `opencode (version unknown: ${String(result.stderr ?? result.error ?? "").trim() || "no output"})` : text;
  } catch (error) {
    return `opencode (version unknown: ${error instanceof Error ? error.message : String(error)})`;
  }
}
export interface Scenario { observed: Obj; notes: string[]; verdict(pass: boolean, detail: string): void }
/**
 * Runs one scenario body: the evidence is written BEFORE the assertion so a disproven expectation still leaves its observations.
 * `evidenceTo` (optional, absolute): the directory this scenario's record goes to; unset, it is {@link evidenceDir} (read after the body, as always).
 */
export async function runScenario(id: string, expectation: string, body: (s: Scenario) => Promise<void>, evidenceTo?: string): Promise<{ pass: boolean; detail: string }> {
  let verdict: { pass: boolean; detail: string } | undefined;
  let failure: unknown;
  const state: Scenario = { observed: {}, notes: [], verdict: (pass, detail) => { verdict = { pass, detail }; } };
  try { await body(state); } catch (error) { failure = error; }
  const result = failure !== undefined ? `ERROR: ${failure instanceof Error ? failure.message : String(failure)}` : verdict ? `${verdict.pass ? "PASS" : "FAIL"}: ${verdict.detail}` : "NO VERDICT";
  if (evidenceTo !== undefined && !path.isAbsolute(evidenceTo)) throw new Error(`runScenario: the evidence directory must be an absolute path: ${evidenceTo}`);
  const dir = evidenceTo ?? evidenceDir();
  await mkdir(dir, { recursive: true });
  const record = { scenario: id, host: `${evidenceHostVersion()} (native v2 plugin API), this checkout loaded as the router plugin`, runId: RUN_ID, recordedAt: new Date().toISOString(), harness: harnessGitIds(), expectation, observed: clip(state.observed), assertionResult: result, notes: state.notes };
  await writeFile(path.join(dir, `${id}.json`), `${JSON.stringify(redact(record), null, 2)}\n`);
  if (failure !== undefined) throw failure;
  if (!verdict) throw new Error(`${id} produced no verdict`);
  if (!verdict.pass) throw new Error(`${id} expectation disproven: ${verdict.detail}`);
  return verdict;
}
