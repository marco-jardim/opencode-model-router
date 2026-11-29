/** CPX Phase 1.2 (task 1.2.7): cache-prefix smoke of the v2 turn state against a REAL OpenCode v2 host running THIS router.
 *
 *   RUN_OC_SMOKE_CPX=1 OPENCODE_V2_BIN=<abs path to opencode 2> npm run smoke:cpx
 *
 * Gate: RUN_OC_SMOKE_CPX=1 (same as cpx-host-contract). Unset: every test of the file is skipped. Set without OPENCODE_V2_BIN: one test fails
 * hard (`Set OPENCODE_V2_BIN ...`) and the scenario stays skipped (the harness would otherwise fall back to whatever `opencode` is on PATH).
 *
 * Scenario: ONE real host (RoutingHost, keyless scripted provider behind a CpxFront: `provider: {}`) with this router in advise mode and a
 * seeded outcome store (fast keeps failing `search`, `explore` keeps passing it), so the route hint is non-empty and the router renders a
 * `<router-state>` tail on every root request. The root runs two search turns and then one tool call (a `subagent` dispatch), which gives four
 * consecutive primary requests of the root; the last one ends in a tool result (O12). Per request the wire is inspected:
 *   - exactly one `<router-state>` message, the LAST message of the request (the tail of an earlier request is never in a later one);
 *   - exactly one message `cache_control` breakpoint, on the request's own last real message (on its last non-blank text part, or, when
 *     it has none, as for a tool result, on its LAST part: the tool_result block, O12), never on the tail or an earlier message;
 *   - no `ttl` on any block, and at most 4 `cache_control` markers in total;
 * and per pair of consecutive requests N, N+1:
 *   - N+1 equals N byte for byte through N's last real message, with `cache_control` stripped on both sides (the marker moves);
 *   - N+1 carries no `cache_control` inside that shared part except on its own last real message;
 *   - `system` (the host's own markers included) is byte-identical.
 *   - a request ending in a tool result carries the marker on its tool_result block (O12, check `o12-breakpoint`).
 * Recorded (not asserted): whether the host took the reassigned `event.messages` (the tail present in the wire request proves it), and
 * `systemFold`: whether any request carries a trailing native system message or a system update folded into a user message (the first
 * differing path between request N and N+1 before N's last real message, if any).
 *
 * Output: the observation `<OBS_DIR>/<runId>/cache-prefix.json` (+ `<OBS_DIR>/latest/cache-prefix.json`) is written BEFORE any assertion, with
 * OBS_DIR as in cpx-host-contract (`<OMR_CPX_PROBE_DIR | OMR_SMOKE_REAL_TMPDIR | os.tmpdir()>/omr-cpx-probe`).
 *
 * #191 (OpenCode 2.3.0 and later, `OPENCODE_V2_BIN --version`): the host answers the `subagent` call at once with a running result and
 * reports the child to the root as a user entry. On 2.4.2 the scripted child ended before the root's next request, so that request carried
 * the report right after the tool result (no request ended in a tool result: O12 unobservable) and its tail had no route hint (the hint
 * classified the report, not the ask; fixed in the router, see CHANGELOG, #191). On those hosts the child's first request is held for O12_CHILD_HOLD_MS, so the root's next request
 * is made before the report exists and ends in the tool result as on 2.0.26 (passed on 2.4.2, run a5acd45d); the child's end is
 * awaited before teardown. Then the root requests that carry the child's report (the router's held placeholder, its verdict) must carry
 * the route hint in their tail too (checks `tail-hint-report-seen`, `tail-hint-report`): the router fix (see CHANGELOG, #191) makes the
 * hint skip child reports.
 *
 * Scenario `DF-1-6 background tail` (dogfood fault DF-1-6, measurement only): a second host (same seed, background `auto`, leases off)
 * reproduces the live shape in which the orchestrator's cache read stopped advancing while the router-state tail was non-empty: an
 * ordinary turn; a verified (VERIFY:required + passing fileExists acceptance) `subagent` call with `background: true`, acknowledged as
 * running and held (the child's first request is held by the provider so it stays in flight); a turn while it runs; the host's synthetic
 * `<subagent … state="completed">` completion and the router's `<router-verdict>` synthetic waking the root; two turns after the release.
 * Per request: (c) exactly one message `cache_control`, on the last real message (the one before the `<router-state>` tail), never on the
 * tail. Per consecutive pair N, N+1: (a) `system` and `tools` byte-identical; (b) N+1 byte-identical to N through N's last real message
 * with `cache_control` stripped. A failure prints the first differing byte offset and ±200 chars of both sides; the observation
 * `<OBS_DIR>/<runId>/cache-prefix-df16.json` also records every request's phase, tail, markers and synthetic-message renderings.
 *
 * #189 keyed lane (opt-in, REAL provider, spends the owner's tokens): OMR_CPX_REAL_PROVIDER=1 on top of RUN_OC_SMOKE_CPX=1 and
 * OPENCODE_V2_BIN adds the scenarios `keyed 1.2-r3-a` and `keyed 1.2-r3-b`. Unset: they are skipped and nothing above changes. The keyed
 * host keeps every directory private except XDG_DATA_HOME, which is the REAL one (`realDataHome()`: its `opencode/auth.json` is the only
 * credential source; no credential env var reaches the host); the CPX front forwards the root's primary requests to
 * OMR_CPX_REAL_UPSTREAM (default https://api.anthropic.com) with the host's own headers and answers every other request itself (at most
 * OMR_CPX_REAL_MAX_REQUESTS real requests per scenario, default 6). A test-only plugin before the router induces the request shapes real
 * flows never produced keyless (cpx-keyed-plugin.ts), one after it records the router's hint. Findings: 1.2-r3-a, a tail when no router
 * hint qualifies (`blank-assistant`: where does the host's own marker land?); 1.2-r3-b, a provider-executed tool result (the front adds
 * Anthropic's web_search server tool to the root's requests; `server-last` makes that result the last real message). Observations
 * `<OBS_DIR>/<runId>/cache-prefix-keyed-r3{a,b}.json` (+ `-wire.json`: every captured request, credential headers `<redacted>`); the
 * finding answers are recorded (`observed.r3a`, `observed.r3b`), only the reproduction of the shapes is asserted. The sessions the run
 * created are removed from the real store at the end (OMR_CPX_REAL_KEEP_SESSIONS=1 keeps them).
 *
 * #189 scripted tails (keyless, no tokens): OMR_CPX_SCRIPTED_TAILS=1 on top of RUN_OC_SMOKE_CPX=1 and OPENCODE_V2_BIN runs the same two
 * scenarios (`scripted 1.2-r3-a`, `scripted 1.2-r3-b`) on an ordinary keyless host: same turns, same inductions, same records. The front
 * passes requests to the scripted provider, except r3-b's first root turn, which it answers itself with a scripted Anthropic stream
 * carrying `server_tool_use` + `web_search_tool_result` + text (`scriptedServerToolAnswer`, cpx-keyed.ts). Both shapes are built by the
 * host, so the wire request answers where the router's hint and the host's markers land; provider usage and whether Anthropic accepts the
 * shape are not observable there and are recorded as such. Observations `cache-prefix-scripted-r3{a,b}.json` (+ `-wire.json`).
 * r3-b in both lanes: when a request of the natural flow already ends in the provider-executed result (2.4.2 makes a second request in
 * turn 1 after the server tool call, scripted run `4664e887`), that request is the observation (`observed.r3b.observation`) and the
 * induced turn is not run (`induced: "not needed"`); OMR_CPX_TAILS_FORCE_INDUCTION=1 runs it anyway. The induced request is the
 * marked turn's first request (turn boundaries; the marker cannot find it, `server-last` drops the marked message).
 */
import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { makeKey } from "../../src/routing/outcomes";
import {
  blockKind, diffSnapshots, hasCacheControl, hasServerToolResult, messageKinds, realDataHome, redactHeaders, scriptedServerToolAnswer, scrubDeep, secretHeaderNames, serverBlocks,
  snapshotTree, summarizeAnthropicAnswer, withServerTool, writeKeyedPlugin, type ScriptedAnswer,
} from "./helpers/cpx-keyed";
import type { KeyedRule, MessageShape } from "./helpers/cpx-keyed-plugin";
import type { CpxFront, CpxRequest } from "./helpers/cpx-scripted-provider";
import { RoutingHost, arr, clip, jsonl, obj, redact, ref, stopAllHosts, waitFor, type ModelRef, type Obj, type Seed } from "./helpers/routing-host";

const RUN = process.env.RUN_OC_SMOKE_CPX === "1";
const BIN = process.env.OPENCODE_V2_BIN;
const d = RUN && BIN ? describe : describe.skip;
const RUN_ID = randomUUID().slice(0, 8);

if (RUN && !BIN) {
  it("requires OPENCODE_V2_BIN", () => {
    throw new Error("Set OPENCODE_V2_BIN to the absolute path of the OpenCode v2 executable (RUN_OC_SMOKE_CPX=1 is set)");
  });
}

afterAll(async () => { await stopAllHosts(); }, 120_000);

// -------------------------------------------------------------------------------------------- scenario inputs ----
const SONNET = { providerID: "anthropic", id: "claude-sonnet-5-5" } as const;
const ROOT_PARENT = { providerID: "anthropic", id: "claude-opus-4-7" } as const;
/** `fast` keeps failing `search` and the read-only host agent `explore` keeps passing it: the class moves to explore, so the hint is non-empty. */
const MOVE_SEED: readonly Seed[] = [
  { key: makeKey("search", { origin: "router", id: "fast" }, SONNET.providerID, SONNET.id, "low"), pass: 0, fail: 20 },
  { key: makeKey("search", { origin: "host", id: "explore" }, ROOT_PARENT.providerID, ROOT_PARENT.id, "default"), pass: 20, fail: 0 },
];
const FIRST_ASK = "Find every usage of parseThing in the repository and list the files.";
const SECOND_ASK = "Find every usage of parseOther in the repository and list the files.";
const SEARCH_PROMPT = "[route class=search risk=low scope=single]\nFind every usage of parseThing in the repository and list the files.";
const TAIL_OPEN = "<router-state>";
const HINT = /Route hint: for \w+ work like this turn, prefer @/;
// DF-1-6 (background tail): the host's synthetic completion of a background child and the router's held-verdict synthetic.
const SUBAGENT_COMPLETED = /<subagent\b[^>]*\bstate=\\?"completed\\?"/;
/** Any `<subagent … state=…>` rendering in the history (the host's `completed`, or the router's `held` placeholder substituted for it). */
const DF16_SUBAGENT_STATE = /<subagent\b[^>]*\bstate=\\?"\w+\\?"/;
const ROUTER_VERDICT = "<router-verdict";
/** Background on (auto), leases off, advise engine (with MOVE_SEED the route hint keeps the tail non-empty on every root request). */
const DF16_ROUTING = { engine: "advise", background: { mode: "auto" }, leases: { mode: "off" } } as const;
/** Child requests whose last user text carries this marker are answered DF16_CHILD_HOLD_MS after they arrive (the provider's hold). */
const DF16_HOLD_MARKER = "HOLD_CHILD";
const DF16_CHILD_HOLD_MS = 15_000;
const DF16_IMPLEMENT_PROMPT = "[route class=implement risk=low scope=single]\nImplement the feature in src/a.ts and report the file.";
/** A verified background dispatch (VERIFY:required + a deterministic fileExists check that passes): the result is held until the verdict. */
const DF16_DISPATCH = (verified: string): Obj => ({
  agent: "fast", description: "Implement feature", background: true,
  prompt: `${DF16_IMPLEMENT_PROMPT}\n${DF16_HOLD_MARKER}\nVERIFY:required\n[acceptance]\ncheck: fileExists path=${verified}\n[/acceptance]`,
});
const DF16_IN_FLIGHT_ASK = "Find every usage of parseOther in the repository and list the files.";
const DF16_AFTER_ASK_1 = "Find every usage of parseThird in the repository and list the files.";
const DF16_AFTER_ASK_2 = "Find every usage of parseFourth in the repository and list the files.";
const DF16_END = /^session\.execution\.(succeeded|failed|interrupted)$/;
/** Background lines of the router-state tail (src/compat/background.ts): a child in flight, a held result, a completion. */
const DF16_TAIL_BUSY = /\[router\] (In flight \(background\)|Held for verification|Completed since your last turn)/;
const DF16_TAIL_BUSY_ALL = new RegExp(DF16_TAIL_BUSY.source, "g");
/** The tail of a request made while the child is still running (or its result still held): the live DF-1-6 condition. */
const DF16_TAIL_IN_FLIGHT = /\[router\] (In flight \(background\)|Held for verification)/;
/** #191: how long the O12 scenario holds the dispatched child's first request on a host that backgrounds every child. */
const O12_CHILD_HOLD_MS = 10_000;

/** `OPENCODE_V2_BIN --version` (as cpx-host-contract records it), e.g. `opencode v2.4.2`. */
function hostVersion(): string {
  const result = spawnSync(BIN ?? "", ["--version"], { encoding: "utf8", timeout: 15_000, windowsHide: true });
  return `${String(result.stdout ?? "").trim()} ${String(result.stderr ?? "").trim()}`.trim();
}
/** #191: OpenCode 2.3.0 and later answer every native `subagent` call at once with a running result (CHANGELOG #167). Unreadable: fails. */
function backgroundsEveryChild(version: string): boolean {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (match === null) throw new Error(`cannot read the OpenCode version from --version: ${JSON.stringify(version)}`);
  const major = Number(match[1]);
  return major > 2 || (major === 2 && Number(match[2]) >= 3);
}

// ------------------------------------------------------------------------------------------------ wire helpers ----
const json = (value: unknown): string => JSON.stringify(value) ?? "";
const hdr = (r: CpxRequest, name: string): string | undefined => { const v = r.headers[name]; return Array.isArray(v) ? v[0] : v; };
function front(host: RoutingHost): CpxFront {
  if (!host.front) throw new Error("host started without the CPX front");
  return host.front;
}
/** Provider requests of the primary agent loop of one session (the probe's http.request hook adds the x-proof-* headers). */
const primaryRequests = (host: RoutingHost, session: string): CpxRequest[] =>
  front(host).requests.filter(r => hdr(r, "x-proof-session") === session && hdr(r, "x-proof-kind") === "primary");
const bodyMessages = (r: CpxRequest): Obj[] => arr(obj(r.body).messages).map(obj);
const hasToolResult = (m: Obj | undefined): boolean => arr(m?.content).map(obj).some(b => b.type === "tool_result");
const hasText = (m: Obj | undefined): boolean => typeof m?.content === "string" ? m.content !== "" : arr(m?.content).map(obj).some(b => b.type === "text" && typeof b.text === "string" && b.text !== "");

/** Every object key matching `key` anywhere in `value`, with its JSON path and value. */
function findKeys(value: unknown, key: RegExp, at = "$", out: Obj[] = []): Obj[] {
  if (Array.isArray(value)) value.forEach((v, i) => findKeys(v, key, `${at}[${i}]`, out));
  else if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (key.test(k)) out.push({ path: `${at}.${k}`, value: v });
      findKeys(v, key, `${at}.${k}`, out);
    }
  }
  return out;
}
/** A deep copy without any `cache_control` key. */
function withoutCacheControl(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutCacheControl);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).filter(([k]) => !/^cache_?control$/i.test(k)).map(([k, v]) => [k, withoutCacheControl(v)]));
  }
  return value;
}
/** The JSON path of the first place where two values differ (depth first, keys in `a`'s order), undefined when equal. */
function firstPathDiff(a: unknown, b: unknown, at: string): string | undefined {
  if (json(a) === json(b)) return undefined;
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
      const found = firstPathDiff(a[i], b[i], `${at}[${i}]`);
      if (found !== undefined) return found;
    }
    return at;
  }
  if (a !== null && b !== null && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    const keys = [...Object.keys(a), ...Object.keys(b).filter(k => !(k in a))];
    for (const k of keys) {
      const found = firstPathDiff((a as Obj)[k], (b as Obj)[k], `${at}.${k}`);
      if (found !== undefined) return found;
    }
  }
  return at;
}
const messageIndexOf = (p: string): number | undefined => {
  const m = /^\$\.messages\[(\d+)\]/.exec(p);
  return m ? Number(m[1]) : undefined;
};

/** What one request carries, as far as this scenario cares. */
interface RequestView {
  index: number;
  messageCount: number;
  /** Indexes of the messages that contain the router-state tail. */
  tailAt: number[];
  /** Index of the last real message (the one before the tail); -1 when there is no tail. */
  lastReal: number;
  lastRealIsToolResult: boolean;
  /** Message indexes carrying a `cache_control`. */
  messageBreakpoints: number[];
  /** Content blocks carrying their own `cache_control`: message index, part index and part type. */
  partMarks: Array<{ message: number; part: number; type: string }>;
  /** True when the last real message has a non-blank text part (otherwise the breakpoint goes on its LAST part, QA-1.2-5). */
  lastRealHasText: boolean;
  /** Parts of the last real message that carry a `cache_control` (type per marked part). */
  lastRealMarkedTypes: string[];
  /** Whether the LAST part of the last real message carries a `cache_control`. */
  lastRealLastPartMarked: boolean;
  /** Whether a `tool_result` block of the last real message carries a `cache_control` (O12). */
  lastRealToolResultMarked: boolean;
  /** Indexes of messages whose role is `system` (a native system message inside `messages`, QA-1.2-17). */
  systemRoleMessages: number[];
  systemBreakpoints: number;
  totalMarkers: number;
  ttlPaths: string[];
  hintInTail: boolean;
  tailText: string;
}
function view(r: CpxRequest): RequestView {
  const messages = bodyMessages(r);
  const tailAt = messages.flatMap((m, i) => (json(m).includes(TAIL_OPEN) ? [i] : []));
  const tail = tailAt.length > 0 ? tailAt[tailAt.length - 1]! : -1;
  const markers = findKeys(obj(r.body), /^cache_?control$/i);
  const paths = markers.map(m => String(m.path));
  const partMarks = messages.flatMap((m, message) => arr(m.content).map(obj).flatMap((b, part) => (Object.keys(b).some(k => /^cache_?control$/i.test(k)) ? [{ message, part, type: String(b.type) }] : [])));
  const lastRealMarks = partMarks.filter(p => p.message === (tail > 0 ? tail - 1 : -1));
  const lastRealParts = tail > 0 ? arr(messages[tail - 1]?.content) : [];
  return {
    partMarks,
    lastRealHasText: tail > 0 && hasText(messages[tail - 1]),
    lastRealMarkedTypes: lastRealMarks.map(p => p.type),
    lastRealLastPartMarked: lastRealMarks.some(p => p.part === lastRealParts.length - 1),
    lastRealToolResultMarked: lastRealMarks.some(p => p.type === "tool_result"),
    index: r.index,
    messageCount: messages.length,
    tailAt,
    lastReal: tail > 0 ? tail - 1 : -1,
    lastRealIsToolResult: tail > 0 && hasToolResult(messages[tail - 1]),
    messageBreakpoints: paths.flatMap(p => { const i = messageIndexOf(p); return i === undefined ? [] : [i]; }),
    systemRoleMessages: messages.flatMap((m, i) => (m.role === "system" ? [i] : [])),
    systemBreakpoints: paths.filter(p => p.startsWith("$.system")).length,
    totalMarkers: markers.length,
    ttlPaths: [...findKeys(obj(r.body), /^ttl/i).map(k => String(k.path))],
    hintInTail: tail >= 0 && HINT.test(json(messages[tail])),
    tailText: tail >= 0 ? json(messages[tail]).slice(0, 600) : "",
  };
}

/**
 * N+1 equals N through N's last real message once `cache_control` is stripped on BOTH sides (the marker moves from request to request);
 * the systems are byte-identical. Marker placement is checked separately: N+1's only message breakpoint is on its own last real message,
 * so none of its markers lies inside the part of its prefix that equals N, except at that position.
 */
function comparePair(a: CpxRequest, b: CpxRequest, va: RequestView, vb: RequestView): Obj {
  const am = bodyMessages(a);
  const bm = bodyMessages(b);
  const through = va.lastReal + 1;
  const earlier = json(withoutCacheControl(am.slice(0, through)));
  const later = json(withoutCacheControl(bm.slice(0, through)));
  let firstDiff: Obj | undefined;
  // QA-1.2-17: the JSON path of the first difference in the shared part (a system update folded into a user message shows up here).
  const firstDiffPath = earlier === later ? undefined : firstPathDiff(withoutCacheControl(am.slice(0, through)), withoutCacheControl(bm.slice(0, through)), "$.messages");
  if (earlier !== later) {
    let at = 0;
    while (at < earlier.length && earlier[at] === later[at]) at += 1;
    firstDiff = { charOffset: at, earlier: earlier.slice(Math.max(0, at - 60), at + 80), later: later.slice(Math.max(0, at - 60), at + 80) };
  }
  // Markers of N+1 inside the shared part, other than the one on N+1's own last real message.
  const bPrefixOtherMarkers = vb.messageBreakpoints.filter(i => i < through && i !== vb.lastReal).length;
  return {
    from: a.index,
    to: b.index,
    comparedMessages: through,
    prefixIdentical: earlier === later,
    firstDiff,
    firstDiffPath,
    laterPrefixOtherMarkers: bPrefixOtherMarkers,
    systemIdentical: json(obj(a.body).system) === json(obj(b.body).system),
    otherFieldsIdentical: json(Object.fromEntries(Object.entries(obj(a.body)).filter(([k]) => k !== "messages"))) === json(Object.fromEntries(Object.entries(obj(b.body)).filter(([k]) => k !== "messages"))),
  };
}

/** DF-1-6: the first differing character offset of two serialized bodies with ±200 chars of both around it; undefined when equal. */
function byteDiff(earlier: string, later: string, radius = 200): { offset: number; charOffset: number; earlierLength: number; laterLength: number; earlier: string; later: string } | undefined {
  if (earlier === later) return undefined;
  let at = 0;
  while (at < earlier.length && at < later.length && earlier[at] === later[at]) at += 1;
  const from = Math.max(0, at - radius);
  return {
    offset: Buffer.byteLength(earlier.slice(0, at), "utf8"), charOffset: at,
    earlierLength: Buffer.byteLength(earlier, "utf8"), laterLength: Buffer.byteLength(later, "utf8"),
    earlier: earlier.slice(from, at + radius), later: later.slice(from, at + radius),
  };
}
const showDiff = (diff: ReturnType<typeof byteDiff>): string =>
  diff === undefined ? "identical" : `first differing byte offset ${diff.offset} (char ${diff.charOffset}; UTF-8 lengths ${diff.earlierLength} / ${diff.laterLength})\n    N   [±200 chars]: ${JSON.stringify(diff.earlier)}\n    N+1 [±200 chars]: ${JSON.stringify(diff.later)}`;
/** DF-1-6: the `<router-state>` message of a request as JSON text ("" when it has none). */
const tailText = (r: CpxRequest): string => bodyMessages(r).map(json).filter(t => t.includes(TAIL_OPEN)).at(-1) ?? "";
/** DF-1-6: every message of a request except the `<router-state>` tail, as JSON text. */
const historyText = (r: CpxRequest): string => bodyMessages(r).map(json).filter(t => !t.includes(TAIL_OPEN)).join("\n");
/** DF-1-6: the request fields other than messages/system/tools (model, max_tokens, thinking…), for the observation. */
const otherFields = (r: CpxRequest): Obj => Object.fromEntries(Object.entries(obj(r.body)).filter(([k]) => !["messages", "system", "tools"].includes(k)));
/** DF-1-6: what the request carries of the background life cycle, so a failing pair names the step it belongs to. */
function phaseOf(r: CpxRequest): string {
  const tail = tailText(r);
  const history = historyText(r);
  const states = [...history.matchAll(/<subagent\b[^>]*\bstate=\\?"(\w+)\\?"/g)].map(m => m[1]);
  const verdicts = (history.match(/<router-verdict/g) ?? []).length;
  const lines = [...tail.matchAll(DF16_TAIL_BUSY_ALL)].map(m => m[1]);
  return `tail[${lines.join("|") || (tail === "" ? "none" : "hint only")}] history[subagent states=${states.join(",") || "-"}; verdicts=${verdicts}; last=${String(bodyMessages(r).at(lastRealOfMessages(bodyMessages(r)))?.role ?? "?")}${hasToolResult(bodyMessages(r).at(lastRealOfMessages(bodyMessages(r)))) ? " tool_result" : ""}]`;
}
/** The last real message index computed from the messages alone (the one before the tail, else the last). */
const lastRealOfMessages = (messages: readonly Obj[]): number => {
  const tails = messages.flatMap((m, i) => (json(m).includes(TAIL_OPEN) ? [i] : []));
  return tails.length > 0 ? tails[tails.length - 1]! - 1 : messages.length - 1;
};
/** DF-1-6: the last real message of a request: the one before its `<router-state>` tail, or its last message when it has no tail. */
const lastRealOf = (v: RequestView): number => (v.tailAt.length > 0 ? v.tailAt[v.tailAt.length - 1]! - 1 : v.messageCount - 1);
/** DF-1-6: one pair N, N+1 of consecutive root requests, compared part by part on the serialized wire bodies (the front's parsed body
 * re-serialized: same key order as the host sent). `system` and `tools` byte for byte (markers included); `messages` through N's last
 * real message with `cache_control` stripped on both sides. Each difference carries its first differing byte offset and ±200 chars. */
function compareTailPair(a: CpxRequest, b: CpxRequest, va: RequestView, vb: RequestView): Obj {
  const ab = obj(a.body);
  const bb = obj(b.body);
  const through = lastRealOf(va) + 1;
  const earlier = withoutCacheControl(bodyMessages(a).slice(0, through));
  const later = withoutCacheControl(bodyMessages(b).slice(0, through));
  const prefixDiff = byteDiff(json(earlier), json(later));
  return {
    from: a.index,
    to: b.index,
    comparedMessages: through,
    laterMessageCount: vb.messageCount,
    systemDiff: byteDiff(json(ab.system), json(bb.system)),
    toolsDiff: byteDiff(json(ab.tools), json(bb.tools)),
    prefixDiff,
    prefixDiffPath: prefixDiff === undefined ? undefined : firstPathDiff(earlier, later, "$.messages"),
  };
}
/** DF-1-6 assertions (a)-(c) over the consecutive root requests; every failure message carries what is needed to root-cause it. */
function checkTailPairs(phases: readonly string[], views: readonly RequestView[], pairs: readonly Obj[], check: (id: string, ok: boolean, message: string) => void): void {
  views.forEach((v, n) => {
    const label = `request ${n + 1} (#${v.index}, ${phases[n] ?? "?"})`;
    const lastReal = lastRealOf(v);
    // (c) exactly one message-level breakpoint, on the last real message, never on the tail.
    check("df16-breakpoint", v.messageBreakpoints.length === 1 && lastReal >= 0 && v.messageBreakpoints[0] === lastReal, `${label}: exactly one message cache_control, on the last real message (got [${v.messageBreakpoints.join(",")}], last real ${lastReal}, tail at [${v.tailAt.join(",")}] of ${v.messageCount}; marked parts ${json(v.partMarks)})`);
    check("df16-breakpoint-tail", v.tailAt.every(t => !v.messageBreakpoints.includes(t)), `${label}: no cache_control on the <router-state> tail (breakpoints [${v.messageBreakpoints.join(",")}], tail at [${v.tailAt.join(",")}])`);
    check("df16-tail-last", v.tailAt.length <= 1 && (v.tailAt.length === 0 || v.tailAt[0] === v.messageCount - 1), `${label}: at most one <router-state> message and it is the LAST message (tail at [${v.tailAt.join(",")}] of ${v.messageCount})`);
  });
  pairs.forEach((p, n) => {
    const label = `request #${String(p.from)} (${phases[n] ?? "?"}) -> #${String(p.to)} (${phases[n + 1] ?? "?"})`;
    const systemDiff = p.systemDiff as ReturnType<typeof byteDiff>;
    const toolsDiff = p.toolsDiff as ReturnType<typeof byteDiff>;
    const prefixDiff = p.prefixDiff as ReturnType<typeof byteDiff>;
    // (a) the system array and the tools are byte-identical (cache_control markers included).
    check("df16-system", systemDiff === undefined, `${label}: system must be byte-identical: ${showDiff(systemDiff)}`);
    check("df16-tools", toolsDiff === undefined, `${label}: tools must be byte-identical: ${showDiff(toolsDiff)}`);
    // (b) N+1 equals N byte for byte through N's last real message, cache_control stripped on both sides.
    check("df16-prefix", prefixDiff === undefined, `${label}: N+1 must equal N through N's last real message (${String(p.comparedMessages)} messages; N+1 has ${String(p.laterMessageCount)}) once cache_control is stripped; first differing path ${String(p.prefixDiffPath)}: ${showDiff(prefixDiff)}`);
  });
}

// ------------------------------------------------------------------------------------------------ observation ----
const obsBaseDir = (): string => path.join(process.env.OMR_CPX_PROBE_DIR || process.env.OMR_SMOKE_REAL_TMPDIR || tmpdir(), "omr-cpx-probe");
interface Check { id: string; ok: boolean; message: string }

async function writeObservation(record: Obj, name = "cache-prefix"): Promise<string> {
  const base = obsBaseDir();
  const dir = path.join(base, RUN_ID);
  await mkdir(dir, { recursive: true });
  await mkdir(path.join(base, "latest"), { recursive: true });
  const text = `${JSON.stringify(redact(record), null, 2)}\n`;
  const file = path.join(dir, `${name}.json`);
  await writeFile(file, text);
  await writeFile(path.join(base, "latest", `${name}.json`), text);
  console.log(`[cpx-cache-prefix] observation written to ${file}`);
  return file;
}

d("cpx cache prefix: the turn-state tail never touches the cached prefix", () => {
  it("consecutive root requests share their prefix byte for byte; one breakpoint on the last real message, never on the tail", async () => {
    const observed: Obj = {};
    const checks: Check[] = [];
    const check = (id: string, ok: boolean, message: string): void => { checks.push({ id, ok, message }); };
    let failure: unknown;
    const host = await RoutingHost.start("cpx-cache-prefix", { routing: { engine: "advise" }, seed: MOVE_SEED, provider: {} });
    let heldChild: string | undefined;
    try {
      const version = hostVersion();
      const modern = backgroundsEveryChild(version);
      observed.hostVersion = version;
      observed.o12ChildHeldMs = modern ? O12_CHILD_HOLD_MS : 0;
      // #191: on 2.3+ hold the child, so the root's next request is made before the host's report about the child exists.
      if (modern) host.provider.holdMarked(DF16_HOLD_MARKER, O12_CHILD_HOLD_MS);
      const root = await host.newRoot("cpx cache prefix root");
      await host.prompt(root, FIRST_ASK);
      await host.prompt(root, SECOND_ASK);
      // One tool call: the request that follows it ends in a tool result (O12).
      const call = await host.dispatch(root, { agent: "fast", description: "Find usages", prompt: modern ? `${SEARCH_PROMPT}\n${DF16_HOLD_MARKER}` : SEARCH_PROMPT, background: false });
      if (modern) heldChild = call.childID;

      const requests = primaryRequests(host, root);
      const views = requests.map(view);
      observed.rootID = root;
      observed.requestCount = requests.length;
      observed.views = views.map(v => ({ ...v }));
      observed.pairs = requests.slice(1).map((r, i) => comparePair(requests[i]!, r, views[i]!, views[i + 1]!));
      // O12: does the tool_result block itself carry the cache_control? And did the host take the reassigned `event.messages`
      // (the router-state tail present in the wire request proves it)?
      observed.o12ToolResultBlockCarriesCacheControl = views.filter(v => v.lastRealIsToolResult).map(v => ({ request: v.index, toolResultMarked: v.lastRealToolResultMarked, markedTypes: v.lastRealMarkedTypes }));
      observed.eventMessagesReassigned = { tailInEveryWireRequest: views.every(v => v.tailAt.length === 1), perRequest: views.map(v => ({ request: v.index, tailAt: v.tailAt })) };
      // QA-1.2-17 (observation, not asserted): does any wire request carry a native system message inside `messages` (trailing or not), or a
      // system update folded into a user message (a difference between N and N+1 before N's last real message)? Either would break the prefix.
      observed.systemFold = {
        nativeSystemMessages: views.filter(v => v.systemRoleMessages.length > 0).map(v => ({ request: v.index, at: v.systemRoleMessages, trailing: v.systemRoleMessages.includes(v.messageCount - 1) })),
        anyNativeSystemMessage: views.some(v => v.systemRoleMessages.length > 0),
        anyTrailingNativeSystemMessage: views.some(v => v.systemRoleMessages.includes(v.messageCount - 1)),
        prefixDifferences: (observed.pairs as Obj[]).filter(p => p.prefixIdentical !== true).map(p => ({ from: p.from, to: p.to, firstDiffPath: p.firstDiffPath })),
        anySystemUpdateFoldedIntoUserMessage: (observed.pairs as Obj[]).some(p => p.prefixIdentical !== true),
      };
      observed.lastMessages = requests.map(r => clip(bodyMessages(r).at(-1), 700));
      observed.systems = requests.map(r => clip(obj(r.body).system, 1500));
      observed.hostErrors = clip(host.errorLines(), 400);

      check("requests", requests.length >= 4, `expected at least 4 primary requests of the root (2 turns + tool call + its follow-up), got ${requests.length}`);
      views.forEach((v, n) => {
        const label = `request ${n + 1} (#${v.index})`;
        check("tail", v.tailAt.length === 1 && v.tailAt[0] === v.messageCount - 1, `${label}: exactly one <router-state> message and it must be the LAST message (tail at [${v.tailAt.join(",")}] of ${v.messageCount}); an earlier tail must not persist into a later request`);
        check("tail-hint", v.hintInTail, `${label}: the route hint must ride in the tail (the seeded advise state makes it non-empty)`);
        check("breakpoint", v.messageBreakpoints.length === 1 && v.lastReal >= 0 && v.messageBreakpoints[0] === v.lastReal, `${label}: exactly one message cache_control, on the request's own last real message (got [${v.messageBreakpoints.join(",")}], last real ${v.lastReal})`);
        check("breakpoint-tail", !v.messageBreakpoints.includes(v.messageCount - 1), `${label}: no cache_control on the tail`);
        check("ttl", v.ttlPaths.length === 0, `${label}: no ttl on any block (${v.ttlPaths.join(", ")})`);
        check("markers", v.totalMarkers <= 4, `${label}: at most 4 cache_control markers in total (got ${v.totalMarkers})`);
        const own = requests[n] ? bodyMessages(requests[n]!) : [];
        if (v.lastReal >= 0 && v.lastRealHasText) {
          const marked = v.partMarks.filter(p => p.message === v.lastReal);
          const part = marked.length === 1 ? obj(arr(own[v.lastReal]?.content)[marked[0]!.part]) : undefined;
          check("breakpoint-last-real", part !== undefined && part.type === "text" && typeof part.text === "string" && part.text.trim() !== "", `${label}: the last real message has text, so the breakpoint must sit on a non-blank text part of it (marked parts [${marked.map(p => `${p.part}:${p.type}`).join(",")}])`);
        }
      });
      const toolResultRequests = views.filter(v => v.lastRealIsToolResult);
      check("o12", toolResultRequests.length >= 1, "at least one request must end (before its tail) in a tool result (O12)");
      for (const v of toolResultRequests) {
        if (v.lastRealHasText) continue;
        check("o12-breakpoint", v.messageBreakpoints.length === 1 && v.messageBreakpoints[0] === v.lastReal && v.lastRealLastPartMarked && v.lastRealToolResultMarked, `request #${v.index} ends in a tool result without text: the breakpoint must sit on the tool_result block, the last part of the last real message, never on an earlier message (got messages [${v.messageBreakpoints.join(",")}], marked parts [${v.lastRealMarkedTypes.join(",")}], last real ${v.lastReal})`);
      }
      (observed.pairs as Obj[]).forEach(p => {
        const label = `request #${String(p.from)} -> #${String(p.to)}`;
        check("prefix", p.prefixIdentical === true, `${label}: N+1 must equal N byte for byte through N's last real message once cache_control is stripped on both sides (${json(p.firstDiff)})`);
        check("prefix-markers", p.laterPrefixOtherMarkers === 0, `${label}: N+1 carries no cache_control inside the part of its prefix that equals N, except on its own last real message (${String(p.laterPrefixOtherMarkers)} other)`);
        check("system", p.systemIdentical === true, `${label}: system blocks (the host's markers included) must be byte-identical`);
        check("other-fields", p.otherFieldsIdentical === true, `${label}: the request fields other than messages must be byte-identical`);
      });
      // #191: the held child ends before teardown (recorded, not asserted), so no held provider request outlives the host.
      if (heldChild !== undefined) {
        const child = heldChild;
        observed.heldChildEnd = await waitFor(`end event of ${child}`, async () => (await host.eventsOf(child)).find(e => DF16_END.test(e.type))?.type, 120_000, 250).catch(() => "not seen within 120 s");
        // #191 (2.3+): the turns the host and the router start for the child's report (the router's held placeholder, then its
        // `<router-verdict>`) still carry the route hint: it classifies the user's ask, never a child report. Before the router fix
        // (see CHANGELOG, #191) the hint classified the report and vanished (2.4.2, run c91f728a, request #4).
        const measured = new Set(requests.map(r => r.index));
        const carriesReport = (r: CpxRequest): boolean => {
          const history = historyText(r);
          return history.includes(child) && (DF16_SUBAGENT_STATE.test(history) || history.includes("<background-result") || history.includes(ROUTER_VERDICT));
        };
        await waitFor("a root request carrying the child's report", () => primaryRequests(host, root).find(r => !measured.has(r.index) && carriesReport(r)), 120_000, 500).catch(() => undefined);
        await waitFor("a root request carrying the verdict entry", () => primaryRequests(host, root).find(r => historyText(r).includes(ROUTER_VERDICT)), 120_000, 500).catch(() => undefined);
        await host.settle(root).catch(() => undefined);
        const reportRequests = primaryRequests(host, root).filter(r => !measured.has(r.index) && carriesReport(r));
        observed.reportRequests = reportRequests.map(r => ({ request: r.index, hintInTail: view(r).hintInTail, tail: view(r).tailText }));
        check("tail-hint-report-seen", reportRequests.length >= 1, "at least one root request after the measured four must carry the child's report (the held placeholder or the verdict)");
        for (const r of reportRequests) check("tail-hint-report", view(r).hintInTail, `request #${r.index} carries the child's report: the route hint must still ride in its tail (the hint classifies the user's ask, not the report)`);
      }
    } catch (error) {
      failure = error;
      observed.scenarioError = error instanceof Error ? (error.stack ?? error.message) : String(error);
    } finally {
      let teardown: Obj;
      try { teardown = { ...(await host.stop()) }; } catch (error) { teardown = { stopError: error instanceof Error ? (error.stack ?? error.message) : String(error) }; }
      observed.teardown = teardown;
      check("teardown", teardown.stopError === undefined && teardown.rootRemoved === true && teardown.hostPortClosed === true, "host.stop() must remove the scratch root and close the host port");
    }
    // The observation first, then the assertions.
    const file = await writeObservation({
      scenario: "cpx-cache-prefix", runId: RUN_ID, recordedAt: new Date().toISOString(), obsDir: obsBaseDir(), vitestTmpdir: tmpdir(), checks, observed: clip(observed, 6000),
    });
    if (failure !== undefined) throw failure;
    const broken = checks.filter(c => !c.ok);
    if (broken.length > 0) throw new Error(`cpx-cache-prefix: ${broken.length} check(s) failed (observation: ${file})\n${broken.map(c => `  - ${c.id}: ${c.message}`).join("\n")}`);
    expect(broken).toHaveLength(0);
  }, 600_000);

  it("DF-1-6 background tail", async () => {
    const observed: Obj = {};
    const checks: Check[] = [];
    const check = (id: string, ok: boolean, message: string): void => { checks.push({ id, ok, message }); };
    let failure: unknown;
    const host = await RoutingHost.start("cpx-cache-prefix-df16", { routing: DF16_ROUTING, seed: MOVE_SEED, provider: {} });
    try {
      host.provider.holdMarked(DF16_HOLD_MARKER, DF16_CHILD_HOLD_MS);
      const verified = path.join(host.project, "df16-held-pass.txt");
      await writeFile(verified, "present\n");
      const root = await host.newRoot("cpx cache prefix df16 root");
      observed.rootID = root;
      // 1. An ordinary turn first, so the background dispatch lands on an established prefix.
      await host.prompt(root, FIRST_ASK);
      // 2. The background dispatch, verified (VERIFY:required + a deterministic acceptance check that passes): its result is HELD.
      const call = await host.dispatch(root, DF16_DISPATCH(verified));
      observed.childID = call.childID;
      observed.ack = clip(json(call.after.result), 800);
      check("df16-ack", /Running in the background/.test(json(call.after.result)), `the dispatch result must be the background acknowledgement (got ${clip(json(call.after.result), 400) as string})`);
      check("df16-ack-held", /held until verification finishes/.test(json(call.after.result)), "the acknowledgement must say the result is held until verification finishes");
      // 3. A turn while the child is in flight (the tail lists it in flight / held).
      const endedEarly = (await host.eventsOf(call.childID)).some(e => DF16_END.test(e.type));
      observed.childEndedBeforeInFlightTurn = endedEarly;
      await host.prompt(root, DF16_IN_FLIGHT_ASK);
      // 4. The child ends: the host's synthetic `<subagent … state="completed">` and the router's `<router-verdict>` wake the root.
      observed.childEnd = await waitFor(`end event of ${call.childID}`, async () => (await host.eventsOf(call.childID)).find(e => DF16_END.test(e.type))?.type, 120_000, 250);
      const verdictRequest = await waitFor("a root request carrying the verdict entry", () => primaryRequests(host, root).find(r => historyText(r).includes(ROUTER_VERDICT)), 120_000, 500).catch(() => undefined);
      observed.verdictRequest = verdictRequest?.index;
      await host.settle(root);
      // 5. Two turns after the release.
      await host.prompt(root, DF16_AFTER_ASK_1);
      await host.prompt(root, DF16_AFTER_ASK_2);

      const requests = primaryRequests(host, root);
      const views = requests.map(view);
      const phases = requests.map(phaseOf);
      const pairs = requests.slice(1).map((r, i) => compareTailPair(requests[i]!, r, views[i]!, views[i + 1]!));
      observed.requestCount = requests.length;
      observed.phases = requests.map((r, n) => ({ request: r.index, phase: phases[n], messageCount: views[n]!.messageCount, tailAt: views[n]!.tailAt, lastReal: lastRealOf(views[n]!), messageBreakpoints: views[n]!.messageBreakpoints, partMarks: views[n]!.partMarks, systemBreakpoints: views[n]!.systemBreakpoints, totalMarkers: views[n]!.totalMarkers }));
      observed.pairs = pairs;
      observed.tails = requests.map(r => clip(tailText(r), 900));
      // H2 evidence: how each request renders the child's completion (the host's `completed` record, or the router's `held` placeholder
      // substituted for it while the hold is active) and the verdict entry, message by message.
      observed.syntheticMessages = requests.map(r => ({
        request: r.index,
        messages: bodyMessages(r).flatMap((m, i) => (json(m).includes("<subagent") || json(m).includes(ROUTER_VERDICT)
          ? [{ at: i, role: m.role, completed: SUBAGENT_COMPLETED.test(json(m)), heldPlaceholder: json(m).includes('state=\\"held\\"'), verdict: json(m).includes(ROUTER_VERDICT), length: json(m).length, text: clip(json(m), 900) }]
          : [])),
      }));
      observed.otherFields = requests.slice(1).map((r, i) => ({ from: requests[i]!.index, to: r.index, diff: byteDiff(json(otherFields(requests[i]!)), json(otherFields(r))) }));
      observed.hostErrors = clip(host.errorLines(), 400);
      observed.routerLog = clip(host.routerLogLines(), 400);
      observed.providerErrors = clip(host.provider.errors, 400);

      // The live shape must have been reproduced (otherwise (a)-(c) prove nothing about DF-1-6).
      check("df16-requests", requests.length >= 4, `expected at least 4 consecutive primary requests of the root, got ${requests.length}`);
      // The in-flight turn is the first request whose history carries its ask; its tail must list the child in flight / held.
      const inFlightTurn = requests.find(r => historyText(r).includes(DF16_IN_FLIGHT_ASK));
      observed.inFlightTurn = inFlightTurn?.index;
      observed.inFlightTails = requests.filter(r => DF16_TAIL_IN_FLIGHT.test(tailText(r))).map(r => r.index);
      check("df16-shape-in-flight", !endedEarly && inFlightTurn !== undefined && DF16_TAIL_IN_FLIGHT.test(tailText(inFlightTurn)), `the turn made while the child runs (#${String(inFlightTurn?.index)}) must carry the background tail (in flight / held); child ended before that turn: ${String(endedEarly)}; tail ${clip(inFlightTurn === undefined ? "" : tailText(inFlightTurn), 400) as string}`);
      check("df16-shape-completion", requests.some(r => DF16_SUBAGENT_STATE.test(historyText(r))), "the host's synthetic <subagent … state=…> completion message must reach a root request");
      check("df16-shape-verdict", verdictRequest !== undefined, "the router's <router-verdict> synthetic must reach a root request");
      check("df16-shape-released", verdictRequest !== undefined && requests.filter(r => r.index > verdictRequest.index).length >= 2, "at least two root requests must follow the verdict request (after the release)");
      checkTailPairs(phases, views, pairs, check);
    } catch (error) {
      failure = error;
      observed.scenarioError = error instanceof Error ? (error.stack ?? error.message) : String(error);
    } finally {
      let teardown: Obj;
      try { teardown = { ...(await host.stop()) }; } catch (error) { teardown = { stopError: error instanceof Error ? (error.stack ?? error.message) : String(error) }; }
      observed.teardown = teardown;
      check("teardown", teardown.stopError === undefined && teardown.rootRemoved === true && teardown.hostPortClosed === true, "host.stop() must remove the scratch root and close the host port");
    }
    const file = await writeObservation({
      scenario: "cpx-cache-prefix-df16", runId: RUN_ID, recordedAt: new Date().toISOString(), obsDir: obsBaseDir(), vitestTmpdir: tmpdir(), checks, observed: clip(observed, 12000),
    }, "cache-prefix-df16");
    if (failure !== undefined) throw failure;
    const broken = checks.filter(c => !c.ok);
    if (broken.length > 0) throw new Error(`cpx-cache-prefix DF-1-6: ${broken.length} check(s) failed (observation: ${file})\n${broken.map(c => `  - ${c.id}: ${c.message}`).join("\n")}`);
    expect(broken).toHaveLength(0);
  }, 900_000);
});

// ======================================== #189 tail lanes: keyed (real provider) and scripted (keyless, the front answers) ====
type TailMode = "keyed" | "scripted";
const REAL = process.env.OMR_CPX_REAL_PROVIDER === "1";
const dk = RUN && BIN && REAL ? describe : describe.skip;
const SCRIPTED = process.env.OMR_CPX_SCRIPTED_TAILS === "1";
const ds = RUN && BIN && SCRIPTED ? describe : describe.skip;
/** Scripted lane root model (default: the keyless scenarios' root, so MOVE_SEED's explore key applies unchanged). */
const SCRIPTED_MODEL: ModelRef = { providerID: "anthropic", id: process.env.OMR_CPX_SCRIPTED_MODEL || ROOT_PARENT.id };
const NOT_OBSERVABLE_SCRIPTED = "not observable: scripted front, no real provider";
const REAL_MODEL: ModelRef = { providerID: "anthropic", id: process.env.OMR_CPX_REAL_MODEL || "claude-haiku-4-5" };
const REAL_SERVER_TOOL_MODEL: ModelRef = { providerID: "anthropic", id: process.env.OMR_CPX_REAL_SERVER_TOOL_MODEL || REAL_MODEL.id };
const REAL_UPSTREAM = process.env.OMR_CPX_REAL_UPSTREAM || "https://api.anthropic.com";
const REAL_MAX_REQUESTS = ((n: number) => (Number.isInteger(n) && n >= 1 && n <= 20 ? n : 6))(Number(process.env.OMR_CPX_REAL_MAX_REQUESTS || "6"));
const REAL_KEEP_SESSIONS = process.env.OMR_CPX_REAL_KEEP_SESSIONS === "1";
/** Anthropic's web search server tool, added by the front to the r3-b root's requests (the host has no config route to declare it). */
const WEB_SEARCH_TOOL: Obj = { type: process.env.OMR_CPX_REAL_WEB_SEARCH_TYPE || "web_search_20250305", name: "web_search", max_uses: 1 };
/** The route line makes the class `search` whatever the text says (D13), so the seeded advise state puts a route hint in every tail. */
const TAILS_ROUTE = "[route class=search risk=low scope=single]";
const TAILS_ASK = (word: string): string => `${TAILS_ROUTE}\nCache-prefix smoke probe turn. Do not call any tool. Reply with exactly the word ${word} and nothing else.`;
const TAILS_SERVER_ASK = `${TAILS_ROUTE}\nCache-prefix smoke probe turn. Call the web_search tool exactly once with the query "OpenCode AI coding agent", call no other tool, then reply with at most five words.`;
const R3A_MARKER = "OMR_TAILS_INDUCE=blank-assistant";
const R3B_MARKER = "OMR_TAILS_INDUCE=server-last";
/** MOVE_SEED for another root model: fast keeps failing `search`, `explore` (on the root's model) keeps passing it. */
const moveSeed = (root: ModelRef): Seed[] => [
  { key: makeKey("search", { origin: "router", id: "fast" }, SONNET.providerID, SONNET.id, "low"), pass: 0, fail: 20 },
  { key: makeKey("search", { origin: "host", id: "explore" }, root.providerID, root.id, "default"), pass: 20, fail: 0 },
];
type CheckFn = (id: string, ok: boolean, message: string) => void;
const writeKeyedObservation = (record: Obj, name: string): Promise<string> => writeObservation(scrubDeep(record) as Obj, name);

interface TailLane {
  mode: TailMode; host: RoutingHost; scratch: string; pre: string; post: string; roots: Set<string>;
  /** keyed: requests forwarded to the real provider so far. */
  forwarded(): number;
  /** scripted: the server-tool answers the front sent (r3-b turn 1). */
  scripted: ScriptedAnswer[];
}
interface TailHostOptions {
  /** keyed only: the body the front forwards instead of the host's. */
  readonly rewriteBody?: (request: CpxRequest, roots: ReadonlySet<string>) => unknown;
  /** scripted only: the first primary request of a registered root gets {@link scriptedServerToolAnswer} from the front. */
  readonly serverToolTurn?: boolean;
}
/** A tail-lane host with the induction plugin before the router and the recorder after it.
 *  - keyed: real data home; the front forwards the registered roots' primary requests (at most REAL_MAX_REQUESTS) to the real provider
 *    and answers every other request itself.
 *  - scripted: an ordinary keyless host (private store, fake key); the front passes everything to the scripted provider, except the
 *    server-tool turn it answers itself when `serverToolTurn` is set. */
async function startTailHost(mode: TailMode, name: string, rootModel: ModelRef, rules: readonly KeyedRule[], options: TailHostOptions = {}): Promise<TailLane> {
  const dataHome = realDataHome();
  if (mode === "keyed") {
    const store = path.join(dataHome, "opencode", "auth.json");
    if (!existsSync(store)) throw new Error(`keyed lane: no OpenCode credential store at ${store} (log in with the OpenCode v2 binary first, or set XDG_DATA_HOME)`);
  }
  const scratch = await mkdtemp(path.join(tmpdir(), `omr-cpx-${mode}-`));
  const pre = path.join(scratch, "pre.jsonl");
  const post = path.join(scratch, "post.jsonl");
  const roots = new Set<string>();
  const scripted: ScriptedAnswer[] = [];
  let forwarded = 0;
  const decided = new Map<number, boolean>();
  const answerLocally = (r: CpxRequest): boolean => {
    const known = decided.get(r.index);
    if (known !== undefined) return known;
    const forward = hdr(r, "x-proof-kind") === "primary" && roots.has(hdr(r, "x-proof-session") ?? "") && forwarded < REAL_MAX_REQUESTS;
    if (forward) forwarded += 1;
    decided.set(r.index, !forward);
    return !forward;
  };
  try {
    const prePlugin = await writeKeyedPlugin(scratch, { id: "cpx-keyed-pre", role: "pre", out: pre, rules });
    const postPlugin = await writeKeyedPlugin(scratch, { id: "cpx-keyed-post", role: "post", out: post });
    const common = { routing: { engine: "advise" }, seed: moveSeed(rootModel), rootModel, prePlugins: [prePlugin], extraPlugins: [postPlugin] } as const;
    const rewriteBody = options.rewriteBody;
    const host = mode === "keyed"
      ? await RoutingHost.start(name, { ...common, keyedDataHome: dataHome, provider: { upstream: { origin: REAL_UPSTREAM, ...(rewriteBody ? { rewriteBody: (r: CpxRequest) => rewriteBody(r, roots) } : {}) } } })
      : await RoutingHost.start(name, { ...common, provider: {} });
    if (mode === "keyed") front(host).replyNext({ text: "CPX_KEYED_LOCAL" }, { times: Infinity, when: answerLocally });
    else if (options.serverToolTurn) {
      front(host).answerNext(r => {
        const answer = scriptedServerToolAnswer({ index: r.index, model: obj(r.body).model, stream: obj(r.body).stream === true });
        scripted.push(answer);
        return answer;
      }, { times: 1, when: r => hdr(r, "x-proof-kind") === "primary" && roots.has(hdr(r, "x-proof-session") ?? "") });
    }
    return { mode, host, scratch, pre, post, roots, forwarded: () => forwarded, scripted };
  } catch (error) {
    await rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => undefined);
    throw error;
  }
}
async function keyedPluginStates(host: RoutingHost): Promise<Obj[]> {
  return waitFor("the keyed plugins to settle", async () => {
    const found = (await host.client.plugin.list()).data.filter(p => p.id === "cpx-keyed-pre" || p.id === "cpx-keyed-post");
    return found.length === 2 && found.every(p => p.state.status === "active" || p.state.status === "failed") ? found.map(p => ({ id: p.id, status: p.state.status, error: p.state.error })) : undefined;
  }, 40_000, 250).catch(async () => (await host.client.plugin.list()).data.filter(p => p.id.startsWith("cpx-keyed")).map(p => ({ id: p.id, status: p.state.status, error: p.state.error })));
}
/** The sessions this run created (the roots and their children) removed from the REAL store; nothing else is touched. */
async function removeKeyedSessions(host: RoutingHost, roots: ReadonlySet<string>): Promise<Obj[]> {
  const out: Obj[] = [];
  for (const root of roots) {
    try {
      for (const child of (await host.client.session.list({ parentID: root, limit: 500 })).data) {
        await host.client.session.remove({ sessionID: child.id }).then(() => out.push({ id: child.id, parentID: root, removed: true }), error => out.push({ id: child.id, parentID: root, error: String(error) }));
      }
      await host.client.session.remove({ sessionID: root });
      out.push({ id: root, removed: true });
    } catch (error) { out.push({ id: root, error: String(error) }); }
  }
  return out;
}

/** {@link RequestView} plus what the keyed findings need: block kinds per message (server-tool blocks apart), the answer summary. */
interface KeyedView extends RequestView {
  served?: string;
  rewritten: boolean;
  upstream?: CpxRequest["upstream"];
  messageKinds: Array<{ at: number; role: unknown; kinds: string[]; marked: number[] }>;
  /** A `cache_control` inside the `<router-state>` tail message. */
  tailMarked: boolean;
  lastRealRole?: unknown;
  lastRealKinds: string[];
  lastRealHasServerToolResult: boolean;
  /** A provider-executed result block (`*_tool_result`, not `tool_result`) of the last real message carries its own `cache_control`. */
  lastRealServerToolResultMarked: boolean;
  serverBlocks: ReturnType<typeof serverBlocks>;
  markerPaths: string[];
}
function keyedView(r: CpxRequest): KeyedView {
  const v = view(r);
  const messages = bodyMessages(r);
  const lastReal = v.lastReal >= 0 ? messages[v.lastReal] : undefined;
  return {
    ...v,
    served: r.served,
    rewritten: r.rewritten === true,
    upstream: r.upstream,
    messageKinds: messages.map((m, at) => ({ at, role: m.role, kinds: messageKinds(m), marked: arr(m.content).flatMap((b, p) => (hasCacheControl(b) ? [p] : [])) })),
    tailMarked: v.tailAt.some(t => v.messageBreakpoints.includes(t)),
    lastRealRole: lastReal?.role,
    lastRealKinds: messageKinds(lastReal),
    lastRealHasServerToolResult: hasServerToolResult(lastReal),
    lastRealServerToolResultMarked: arr(lastReal?.content).some(b => blockKind(b) === "server_tool_result" && hasCacheControl(b)),
    serverBlocks: serverBlocks(r.body),
    markerPaths: findKeys(obj(r.body), /^cache_?control$/i).map(k => String(k.path)),
  };
}
const shapeOfRecord = (record: Obj | undefined): MessageShape[] => (Array.isArray(record?.shape) ? (record.shape as MessageShape[]) : []);
/** The router set a cache hint on a non-tail message part (read from the recorder plugin, before the host's own placement). */
const routerHintSet = (record: Obj | undefined): boolean => shapeOfRecord(record).some(m => !m.tail && m.parts.some(p => p.cache));
const routerHintOnProviderExecuted = (record: Obj | undefined): boolean => shapeOfRecord(record).some(m => !m.tail && m.parts.some(p => p.cache && p.providerExecuted === true && p.type === "tool-result"));
/** Where one request's markers sit, for the finding answers (the provider's status only in the keyed lane). */
const placement = (v: KeyedView, mode: TailMode): Obj => ({
  request: v.index, served: v.served, messageCount: v.messageCount, tailAt: v.tailAt, lastReal: v.lastReal, lastRealRole: v.lastRealRole, lastRealKinds: v.lastRealKinds,
  messageBreakpoints: v.messageBreakpoints, partMarks: v.partMarks, hostMarkedTail: v.tailMarked, markerPaths: v.markerPaths, totalMarkers: v.totalMarkers,
  systemBreakpoints: v.systemBreakpoints,
  ...(mode === "keyed" ? { upstreamStatus: v.upstream?.status, upstreamError: v.upstream?.error } : {}),
});

interface KeyedFacts {
  mode: TailMode; requests: CpxRequest[]; views: KeyedView[];
  /** Index (into `requests`) of the marked turn's first request, -1 when that turn did not run or made no request. */
  inducedAt: number;
  /** Index of the natural-flow request that already shows the shape (`KeyedSpec.natural`), -1 when none. */
  natural: number;
  /** The marked turn was not run because `natural` already shows the shape. */
  inducedSkipped: boolean;
  induction?: Obj; routerAtInduction?: Obj;
  /** The recorder plugin's records of the root in hook order: the k-th one belongs to the k-th primary request (correlated by order). */
  routerByOrder: Obj[];
  scripted: readonly ScriptedAnswer[];
}
interface KeyedSpec {
  readonly id: "r3a" | "r3b";
  readonly finding: string;
  readonly question: string;
  readonly models: Readonly<Record<TailMode, ModelRef>>;
  readonly rules: readonly KeyedRule[];
  /** The marker of the turn whose first request is induced. */
  readonly marker: string;
  /** The prompts, in order; the preflight runs after the first. */
  readonly turns: readonly string[];
  readonly host?: Readonly<Partial<Record<TailMode, TailHostOptions>>>;
  readonly extra?: Readonly<Partial<Record<TailMode, Obj>>>;
  /** Checked just before the marked turn: the index of a request of the natural flow that already shows the induced shape, else -1.
   * When one is found the marked turn is not run (OMR_CPX_TAILS_FORCE_INDUCTION=1 runs it anyway); the induction stays for hosts
   * whose natural flow does not produce the shape. */
  readonly natural?: (views: readonly KeyedView[]) => number;
  readonly analyze: (facts: KeyedFacts, observed: Obj, check: CheckFn) => void;
}
/** Run the marked (induced) turn even when the natural flow already showed the shape. */
const FORCE_INDUCTION = process.env.OMR_CPX_TAILS_FORCE_INDUCTION === "1";

/** One tail scenario in `mode`: preflight after the first turn (front reached, tail present; keyed: real 200), then the other turns, the
 * common reproduction checks, the scenario's finding answer, (keyed) the session cleanup, and the observations, written before any
 * assertion as `cache-prefix-<mode>-<id>.json` (+ `-wire.json`). Check ids start with the mode. */
async function runTails(spec: KeyedSpec, mode: TailMode): Promise<void> {
  const model = spec.models[mode];
  const keyed = mode === "keyed";
  const observed: Obj = {
    mode, finding: spec.finding, question: spec.question, model: ref(model), rules: spec.rules,
    ...(keyed
      ? { upstream: REAL_UPSTREAM, maxRealRequests: REAL_MAX_REQUESTS, keepSessions: REAL_KEEP_SESSIONS }
      : { provider: "keyless: the CPX front passes requests to the scripted provider (RoutingProvider) or answers them itself", usage: NOT_OBSERVABLE_SCRIPTED, providerAcceptance: NOT_OBSERVABLE_SCRIPTED }),
    ...spec.extra?.[mode],
  };
  const checks: Check[] = [];
  const check: CheckFn = (id, ok, message) => { checks.push({ id: `${mode}-${id}`, ok, message }); };
  let failure: unknown;
  const opencodeData = path.join(realDataHome(), "opencode");
  if (keyed) observed.dataHome = opencodeData;
  const before = keyed ? await snapshotTree(opencodeData) : undefined;
  const lane = await startTailHost(mode, `cpx-cache-prefix-${mode}-${spec.id}`, model, spec.rules, spec.host?.[mode]);
  const { host } = lane;
  const logs = async (): Promise<{ inductions: Obj[]; routerOutput: Obj[] }> => ({ inductions: await jsonl<Obj>(lane.pre).catch(() => []), routerOutput: await jsonl<Obj>(lane.post).catch(() => []) });
  let wire: Obj[] = [];
  try {
    observed.hostVersion = hostVersion();
    const plugins = await keyedPluginStates(host);
    observed.keyedPlugins = plugins;
    check("plugins", plugins.length === 2 && plugins.every(p => p.status === "active"), `both lane plugins (cpx-keyed-pre, cpx-keyed-post) must be active (${json(plugins)})`);
    const root = await host.newRoot(`cpx cache prefix ${mode} ${spec.id}`, model);
    lane.roots.add(root);
    observed.rootID = root;
    // Turn boundaries (request counts before and after each turn): the marked turn's first request is the induced one. The marker
    // itself cannot identify it: `server-last` drops the marked user message from that request.
    const markedTurn = spec.turns.findIndex(t => t.includes(spec.marker));
    const turnStarts: number[] = [];
    const turnEnds: number[] = [];
    const runTurn = async (i: number): Promise<void> => {
      turnStarts[i] = primaryRequests(host, root).length;
      await host.prompt(root, spec.turns[i]!);
      turnEnds[i] = primaryRequests(host, root).length;
    };
    await runTurn(0);
    // Preflight: stop after ONE request when nothing can be observed (front bypassed, credential refused, no tail).
    const opening = primaryRequests(host, root)[0];
    observed.preflight = opening === undefined ? { requests: 0 } : {
      request: opening.index, url: opening.url, served: opening.served, tail: view(opening).tailAt.length === 1, hintInTail: view(opening).hintInTail,
      ...(keyed ? { credentialHeaders: secretHeaderNames(opening.headers), upstream: opening.upstream } : { fixtureErrors: [...host.provider.errors] }),
    };
    if (opening === undefined) throw new Error(`${mode} preflight: the CPX front saw no primary request of the root: the host either bypassed providers.anthropic.settings.baseURL${keyed ? " (its credential path)" : ""} or failed the turn before any request (see observed.hostErrors)`);
    if (keyed && opening.served !== "forwarded") throw new Error(`keyed preflight: request #${opening.index} was answered by the front (${String(opening.served)}), not forwarded`);
    if (keyed && opening.upstream?.status !== 200) throw new Error(`keyed preflight: the real provider answered ${String(opening.upstream?.status)} ${json(opening.upstream?.error)} (credential headers the host sent: ${secretHeaderNames(opening.headers).join(",") || "none"})`);
    if (!keyed && host.provider.errors.length > 0) throw new Error(`scripted preflight: the scripted provider failed: ${host.provider.errors.join(" | ")}`);
    if (view(opening).tailAt.length !== 1) throw new Error(`${mode} preflight: request 1 carries no <router-state> tail (the route hint did not appear), so no tail placement can be observed`);
    let natural = -1;
    let inducedSkipped = false;
    for (let i = 1; i < spec.turns.length; i++) {
      if (i === markedTurn && spec.natural !== undefined) {
        natural = spec.natural(primaryRequests(host, root).map(keyedView));
        if (natural >= 0 && !FORCE_INDUCTION) { inducedSkipped = true; continue; }
      }
      await runTurn(i);
    }

    const requests = primaryRequests(host, root);
    const plain = requests.map(view);
    const views = requests.map(keyedView);
    const { inductions, routerOutput } = await logs();
    const mine = (x: Obj): boolean => x.sessionID === root;
    const routerByOrder = routerOutput.filter(x => mine(x) && x.kind === "router-output").sort((a, b) => Number(a.n) - Number(b.n));
    const induction = inductions.find(x => mine(x) && x.kind === "induction" && x.applied === true);
    const routerAtInduction = induction === undefined ? undefined : routerOutput.find(x => mine(x) && x.n === induction.n);
    const ranMarked = markedTurn >= 0 && turnStarts[markedTurn] !== undefined;
    const inducedAt = ranMarked && turnEnds[markedTurn]! > turnStarts[markedTurn]! ? turnStarts[markedTurn]! : -1;
    observed.turns = spec.turns.map((_, i) => ({
      turn: i + 1, marked: i === markedTurn,
      ...(turnStarts[i] === undefined ? { run: false, reason: "not needed: the natural flow already showed the shape" } : { run: true, firstRequest: requests[turnStarts[i]!]?.index, requests: turnEnds[i]! - turnStarts[i]! }),
    }));
    observed.naturalRequest = natural >= 0 ? requests[natural]?.index : undefined;
    observed.forceInduction = FORCE_INDUCTION;
    observed.routerOutputCorrelation = { method: "by order (the k-th context hook call of the root = its k-th primary request)", records: routerByOrder.length, requests: requests.length };
    observed.requestCount = requests.length;
    if (keyed) observed.forwarded = lane.forwarded();
    observed.inducedRequest = inducedAt >= 0 ? requests[inducedAt]!.index : undefined;
    observed.views = views;
    observed.pairs = requests.slice(1).map((r, i) => compareTailPair(requests[i]!, r, plain[i]!, plain[i + 1]!));
    observed.inductions = inductions;
    observed.routerOutput = routerOutput.filter(mine);
    observed.lastMessages = requests.map(r => clip(bodyMessages(r).at(-1), 700));

    const turnsRun = turnStarts.filter(start => start !== undefined).length;
    check("requests", requests.length >= turnsRun && spec.turns.every((_, i) => turnStarts[i] === undefined || turnEnds[i]! > turnStarts[i]!), `expected at least one primary request of the root per turn run (${turnsRun} run), got ${requests.length} (${json(observed.turns)})`);
    if (keyed) check("real", requests.slice(0, turnsRun).every(r => r.served === "forwarded" && r.upstream?.status === 200), `the first ${turnsRun} root requests must reach the real provider and get 200 (got ${json(requests.map(r => ({ request: r.index, served: r.served, status: r.upstream?.status, error: r.upstream?.error })))})`);
    else check("served", requests.every(r => r.served === "forwarded" || r.served === "scripted") && host.provider.errors.length === 0 && front(host).frontErrors.length === 0, `every root request must be answered by the scripted provider or the front, without fixture or front errors (served ${json(requests.map(r => r.served))}; fixture errors ${json(host.provider.errors)}; front errors ${json(front(host).frontErrors)})`);
    plain.forEach((v, n) => check("tail", v.tailAt.length === 1 && v.tailAt[0] === v.messageCount - 1, `request ${n + 1} (#${v.index}): exactly one <router-state> message, the LAST one (tail at [${v.tailAt.join(",")}] of ${v.messageCount})`));
    if (inducedSkipped) {
      check("induced-not-needed", natural >= 0, `the marked turn was not run: request #${String(requests[natural]?.index)} of the natural flow already shows the shape (OMR_CPX_TAILS_FORCE_INDUCTION=1 runs it anyway)`);
    } else {
      check("induced", induction !== undefined, `the induction plugin must have applied ${json(spec.rules)} on the marked turn (records: ${json(inductions.filter(mine).map(x => ({ n: x.n, applied: x.applied, reason: x.reason })))})`);
      check("induced-wire", inducedAt >= 0, `the marked turn (${markedTurn + 1}) must make at least one wire request (requests before it ${String(turnStarts[markedTurn])}, after it ${String(turnEnds[markedTurn])})`);
    }
    spec.analyze({ mode, requests, views, inducedAt, natural, inducedSkipped, induction, routerAtInduction, routerByOrder, scripted: lane.scripted }, observed, check);
  } catch (error) {
    failure = error;
    observed.scenarioError = error instanceof Error ? (error.stack ?? error.message) : String(error);
  } finally {
    observed.hostErrors = clip(host.errorLines(), 400);
    observed.routerLog = clip(host.routerLogLines(), 400);
    observed.frontErrors = front(host).frontErrors;
    if (!keyed) observed.fixtureErrors = clip(host.provider.errors, 400);
    if (observed.inductions === undefined) Object.assign(observed, await logs());
    wire = front(host).requests.map(r => ({ index: r.index, method: r.method, url: r.url, served: r.served, rewritten: r.rewritten === true, durationMs: r.durationMs, headers: redactHeaders(r.headers), upstream: r.upstream, body: r.body }));
    if (keyed) observed.sessions = REAL_KEEP_SESSIONS ? { kept: [...lane.roots] } : await removeKeyedSessions(host, lane.roots).catch(error => [{ error: String(error) }]);
    else observed.sessions = "private store of the keyless host (removed with its scratch root)";
    let teardown: Obj;
    try { teardown = { ...(await host.stop()) }; } catch (error) { teardown = { stopError: error instanceof Error ? (error.stack ?? error.message) : String(error) }; }
    observed.teardown = teardown;
    check("teardown", teardown.stopError === undefined && teardown.rootRemoved === true && teardown.hostPortClosed === true, "host.stop() must remove the scratch root and close the host port");
    await rm(lane.scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => undefined);
    if (before !== undefined) {
      const after = await snapshotTree(opencodeData);
      observed.dataHomeWrites = {
        ...diffSnapshots(before.entries, after.entries), truncated: before.truncated || after.truncated,
        note: "metadata only (readdir + stat, never a file's content) of the real data home before the host started and after it stopped; includes writes by any other OpenCode process running meanwhile",
      };
    }
  }
  const name = `cache-prefix-${mode}-${spec.id}`;
  const head = { scenario: `cpx-${name}`, mode, runId: RUN_ID, recordedAt: new Date().toISOString(), obsDir: obsBaseDir(), vitestTmpdir: tmpdir() };
  const file = await writeKeyedObservation({ ...head, checks, observed: clip(observed, 12000) }, name);
  await writeKeyedObservation({ ...head, note: "every request the CPX front captured, the host's own body (before any rewrite); credential headers <redacted>", requests: wire }, `${name}-wire`);
  if (failure !== undefined) throw failure;
  const broken = checks.filter(c => !c.ok);
  if (broken.length > 0) throw new Error(`cpx-cache-prefix ${mode} ${spec.finding}: ${broken.length} check(s) failed (observation: ${file})\n${broken.map(c => `  - ${c.id}: ${c.message}`).join("\n")}`);
  expect(broken).toHaveLength(0);
}

const R3A: KeyedSpec = {
  id: "r3a", finding: "1.2-r3-a", models: { keyed: REAL_MODEL, scripted: SCRIPTED_MODEL }, marker: R3A_MARKER, rules: [{ marker: R3A_MARKER, mode: "blank-assistant" }],
  question: "A request with a <router-state> tail on which NO router cache hint qualifies (the last real message has no non-blank text, tool-result or media part): where does the host's own message cache_control land?",
  // 1: normal (router hint on the ask); 2: induced (a blank assistant message after the ask: the router sets no hint); 3: normal again.
  turns: [TAILS_ASK("ALPHA"), `${TAILS_ASK("BRAVO")}\n${R3A_MARKER}`, TAILS_ASK("CHARLIE")],
  analyze: ({ mode, views, inducedAt, induction, routerAtInduction }, observed) => {
    const v = inducedAt >= 0 ? views[inducedAt] : undefined;
    observed.r3a = v === undefined ? { observable: false, reason: "no wire request carried the induced turn" } : {
      observable: induction !== undefined && !routerHintSet(routerAtInduction),
      routerSetHint: routerHintSet(routerAtInduction),
      routerOutputShape: shapeOfRecord(routerAtInduction),
      ...placement(v, mode),
      // A marker on the tail writes the volatile tail into the cache entry: the next request's cache read shows what it costs (keyed only).
      usage: mode === "keyed" ? { previous: views[inducedAt - 1]?.upstream?.usage, induced: v.upstream?.usage, next: views[inducedAt + 1]?.upstream?.usage } : NOT_OBSERVABLE_SCRIPTED,
      control: views.filter((_, i) => i !== inducedAt).map(x => placement(x, mode)),
    };
  },
};

const R3B: KeyedSpec = {
  id: "r3b", finding: "1.2-r3-b", models: { keyed: REAL_SERVER_TOOL_MODEL, scripted: SCRIPTED_MODEL }, marker: R3B_MARKER, rules: [{ marker: R3B_MARKER, mode: "server-last" }],
  question: "Turn-state placement when the last real message holds a provider-executed tool result (Anthropic server tool: server_tool_use + *_tool_result): where do the router's hint and the host's markers land, and does the provider accept it?",
  extra: {
    keyed: { injectedServerTool: WEB_SEARCH_TOOL },
    scripted: { serverToolTurn: "the front answers turn 1 itself with scriptedServerToolAnswer (cpx-keyed.ts): server_tool_use + web_search_tool_result + text, end_turn; no tool is added to the request" },
  },
  // 1: a web_search server-tool turn (keyed: the model, with the tool added by the front; scripted: the front's scripted answer);
  // 2: a normal turn (server blocks mid-history); 3: induced (the history cut after turn 1's assistant message, its text removed:
  // the server tool result is the last real message's last part).
  turns: [TAILS_SERVER_ASK, TAILS_ASK("DELTA"), `${TAILS_ASK("ECHO")}\n${R3B_MARKER}`],
  host: {
    keyed: { rewriteBody: (r, roots) => (hdr(r, "x-proof-kind") === "primary" && roots.has(hdr(r, "x-proof-session") ?? "") ? withServerTool(r.body, WEB_SEARCH_TOOL) : undefined) },
    scripted: { serverToolTurn: true },
  },
  // On 2.4.2 the host makes a second request in turn 1 after the provider-executed call (scripted run `4664e887`, request 2): its last
  // real message is the server-tool assistant message, which is the observation itself.
  natural: views => views.findIndex(v => v.lastRealHasServerToolResult),
  analyze: ({ mode, views, inducedAt, natural, inducedSkipped, induction, routerAtInduction, routerByOrder, scripted }, observed, check) => {
    const first = views[0];
    const sent = scripted[0];
    // keyed: what the real provider answered; scripted: the answer the front sent (summarized the same way).
    const answer = mode === "keyed" ? first?.upstream : sent === undefined ? undefined : summarizeAnthropicAnswer(sent.status, sent.headers, sent.body);
    const answered = answer?.blocks ?? [];
    if (mode === "scripted") check("server-tool-scripted", first?.served === "scripted" && sent !== undefined, `the root's first request must be answered by the front's scripted server-tool answer (served ${String(first?.served)}, answers sent ${scripted.length})`);
    check("server-tool-answer", answered.some(b => b.kind === "server_tool_use") && answered.some(b => b.kind === "server_tool_result"), `the first answer must carry a server_tool_use and a *_tool_result block (${mode === "keyed" ? `the model must have used ${String(WEB_SEARCH_TOOL.name)}` : "the scripted answer"}); got [${answered.map(b => b.type).join(",")}]`);
    check("server-tool-history", views.slice(1).some(v => v.serverBlocks.length > 0), "a later root request must carry the server-tool blocks in its history (the host parsed them as provider-executed and round-trips them)");
    // The finding's request: the natural flow's when it shows the shape, else the induced one. Both must hold a server tool result last.
    const detail = (x: KeyedView, router: Obj | undefined, routerSource: string): Obj => ({
      routerSetHint: routerHintSet(router),
      routerHintOnProviderExecutedResult: routerHintOnProviderExecuted(router),
      routerOutputShape: shapeOfRecord(router),
      routerOutputSource: routerSource,
      ...placement(x, mode),
      messageBreakpointOnLastReal: x.messageBreakpoints.includes(x.lastReal),
      serverToolResultMarked: x.lastRealServerToolResultMarked,
      serverBlocks: x.serverBlocks,
      providerAccepted: mode === "keyed" ? x.upstream?.status === 200 : NOT_OBSERVABLE_SCRIPTED,
      usage: mode === "keyed" ? x.upstream?.usage : NOT_OBSERVABLE_SCRIPTED,
    });
    const at = natural >= 0 ? natural : inducedAt;
    const v = at >= 0 ? views[at] : undefined;
    check("r3b-shape", v !== undefined && v.lastRealHasServerToolResult, v === undefined
      ? "no request ends in a provider-executed result: neither the natural flow nor the induced turn produced the shape"
      : `the ${natural >= 0 ? "natural" : "induced"} request #${v.index} must end (before its tail) in a message holding a server tool result (last real kinds [${v.lastRealKinds.join(",")}])`);
    const iv = inducedAt >= 0 ? views[inducedAt] : undefined;
    observed.r3b = {
      serverToolAnswer: { request: first?.index, source: mode === "keyed" ? "real provider" : "scripted front", stopReason: answer?.stopReason, blocks: answered, usage: mode === "keyed" ? answer?.usage : NOT_OBSERVABLE_SCRIPTED },
      // Does any request (not induced) end in a server tool result? Where do the server blocks sit and are they marked?
      realFlow: views.filter((_, i) => i !== inducedAt).map(x => ({ ...placement(x, mode), lastRealHasServerToolResult: x.lastRealHasServerToolResult, serverBlocks: x.serverBlocks })),
      realFlowServerResultLast: views.some((x, i) => i !== inducedAt && x.lastRealHasServerToolResult),
      observation: v === undefined ? { observable: false, reason: "no request ends in a provider-executed result" } : {
        observable: v.lastRealHasServerToolResult, source: natural >= 0 ? "natural flow" : "induced turn",
        ...detail(v, natural >= 0 ? routerByOrder[natural] : routerAtInduction, natural >= 0 ? "recorder record correlated by order" : "recorder record of the induction step"),
      },
      induced: inducedSkipped
        ? `not needed: request #${String(views[natural]?.index)} of the natural flow already ends in a provider-executed result (OMR_CPX_TAILS_FORCE_INDUCTION=1 runs the induced turn anyway)`
        : iv === undefined ? { observable: false, reason: "the marked turn made no wire request" } : {
          observable: induction !== undefined && iv.lastRealHasServerToolResult,
          ...detail(iv, routerAtInduction, "recorder record of the induction step"),
          note: "the induced request's history is cut after turn 1, so the pair into it is no prefix comparison",
        },
    };
  },
};

dk("cpx cache prefix keyed (#189, real provider): tails the keyless runs could not produce", () => {
  it("keyed 1.2-r3-a: a tail with no qualifying router hint: where the host's own cache_control lands", () => runTails(R3A, "keyed"), 600_000);
  it("keyed 1.2-r3-b: a provider-executed (server tool) result as the last real message", () => runTails(R3B, "keyed"), 600_000);
});

ds("cpx cache prefix scripted tails (#189, no key: the front answers)", () => {
  it("scripted 1.2-r3-a: a tail with no qualifying router hint: where the host's own cache_control lands", () => runTails(R3A, "scripted"), 600_000);
  it("scripted 1.2-r3-b: a scripted provider-executed (server tool) result as the last real message", () => runTails(R3B, "scripted"), 600_000);
});
