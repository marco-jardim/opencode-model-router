/** `/router-goal` (docs/GOAL.md) on a REAL, isolated OpenCode v2 host with a scripted keyless provider.
 *
 *   RUN_OC_SMOKE_GOAL=1 OPENCODE_V2_BIN=<abs path to opencode 2.x> \
 *     npx vitest run --config vitest.smoke.config.ts test/smoke/router-goal.smoke.test.ts   (npm run smoke:goal)
 *
 * - Without RUN_OC_SMOKE_GOAL=1 every test is skipped (the normal `vitest run` excludes test/smoke anyway). With it, OPENCODE_V2_BIN
 *   must be an absolute path (no `where opencode` guess: a goal smoke must name the host it proves).
 * - Every test starts its OWN isolated host (helpers/routing-host.ts: allow-listed environment, private HOME, keyless scripted
 *   Anthropic provider, the router loaded from THIS checkout next to the probe plugin). The project is a git repository with one
 *   commit (the goal's base ref). A second plugin, `goal-smoke-probe`, asks the built-in goal's rpc (`opencode.goal` method `get`,
 *   the router's own dependency-free definition copy) for every session the host talks about and logs each CHANGE of the answer.
 * - Assertions are on HOST state: the session's synthetic messages and context, the host's `session.step.ended` events, the provider's
 *   wire requests and the rpc answers the probe logged. The router's own log is read only to prove the absence of its fallback warning.
 *
 * The built-in `/goal` judges the session after every turn through the model. Run 1 on OpenCode 2.4.6 showed that the scripted
 * provider's plain reply is "no usable verdict": the built-in goal then PAUSES itself about 0.5 s after it started, and a paused
 * built-in goal is (correctly) not foreign. So scenario 2 recognises the judge request (a request that carries the built-in goal's
 * unique objective and is not the session's own work turn), HOLDS its reply until the router goal's start was answered, and then
 * answers with a `continue` verdict in every field name a reviewer contract could use (`replyRules` of the provider helper). The
 * recognised judge requests are recorded in the observations, so a reviewer contract that differs shows up there.
 *
 * What proves "detected through the rpc, not through the `metadata.source` fallback" (scenario 2):
 *   (a) the probe, a plugin on the same host, got an `active` answer from the rpc for the session (so the host accepts the path);
 *   (b) `/router-goal <objective>` was REFUSED AT START with the foreign-goal reason. The adapter clears the message flag before a
 *       start (`foreignGoals.delete`), so only the rpc can say "foreign" there: the fallback cannot produce this refusal;
 *   (c) the router logged no "could not be read through its rpc" warning (`createBuiltinGoalProbe` warns once whenever it answers
 *       `null`), and the host did not refuse the call: when it does, the test FAILS naming the host's error.
 * Residual assumption: (c) reads the host's stderr/stdout capture (`--print-logs`), where the router's console warning lands.
 *
 * Run 1 also showed that an answer of `/router-goal status` was not observed in 90 s on a quiet session. The router posts it with
 * `ctx.session.synthetic({ resume: false })` (a notice that starts no turn). The helpers below therefore wait for an answer a short
 * while, then WAKE the session with one plain prompt, and record that they had to (`wakes` in the observations and in the failure
 * text): a notice the host only shows at the next wake is a host fact the evidence must state, not hide.
 *
 * Tests 5 and 6 script the goal's two ends (`-t "goal completes when the hard gate"`, `-t "token cap stops the goal"`): the grader answers
 * through a provider reply rule (the goal's grader prompt is plain text, no session), and the worker's replies report a scripted usage
 * (`ReplyOverride.usage`) so that the host's real `session.step.ended` events cross the token cap in three turns. Both also assert the
 * turn the goal's end notice starts (docs/GOAL.md "The end notice starts one more model turn"): the notice is posted with
 * `resume: false` inside the `experimental.idle` hook, the host turns it into exactly one more worker turn whose last user text is the
 * notice, and the goal counts neither its round nor its tokens; after the token-cap stop that turn spends tokens past the cap.
 *
 * Observations of each test are written (redacted) to <OMR_SMOKE_REAL_TMPDIR>/omr-goal-smoke/<test>.json; never into the repository.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ROOT_MODEL, RoutingHost, clip, delay, obj, redact, stopAllHosts, str, waitFor, type Obj, type ReplyOverride, type WireRequest } from "./helpers/routing-host";
import { builtinGoalRpc } from "../../src/goal/builtin-goal";
import { FOREIGN_GOAL_REASON, goalStatusText } from "../../src/goal/loop";
import { MAX_GOAL_TOKENS } from "../../src/goal/state";

const RUN = process.env.RUN_OC_SMOKE_GOAL === "1";
const d = RUN ? describe : describe.skip;
const OUT = path.join(process.env.OMR_SMOKE_REAL_TMPDIR ?? tmpdir(), "omr-goal-smoke");
/** How long an answer is awaited before the session is woken with a plain prompt. */
const WAKE_AFTER_MS = 12_000;
/** A string only the built-in goal's objective carries: it tells the judge request from every other request. */
const BUILTIN_MARK = "GOALSMOKE-BUILTIN-7f3a";

// ----------------------------------------------------------------------------------------------- the rpc probe plugin ----
/**
 * Native v2 plugin loaded after the router. For every session id it learns from a `session.*` event it asks `ctx.rpc` for the
 * built-in goal (the SAME definition object the router sends, serialized from `builtinGoalRpc`) at each event and every 500 ms, and
 * appends a `goalprobe.rpc` / `goalprobe.rpc.error` line to the host's event log whenever the answer for (instance, session) changes.
 */
const GOAL_PROBE_PLUGIN = `import {appendFileSync} from 'node:fs';
const NL=String.fromCharCode(10);
const DEFINITION=${JSON.stringify(builtinGoalRpc)};
const log=(x)=>appendFileSync(process.env.SMOKE_EVENTS,JSON.stringify({...x,__t:Date.now()})+NL);
export default {id:'goal-smoke-probe',async setup(ctx){
 const instance=ctx.location&&ctx.location.directory;
 if(typeof ctx.rpc!=='function'){log({type:'goalprobe.rpc.unavailable',__instance:instance,rpcType:typeof ctx.rpc});return;}
 const known=new Set();
 const lastKey=new Map();
 const ask=async(sessionID)=>{
  let key,record;
  try{
   const answer=await ctx.rpc(DEFINITION).get({sessionID},{signal:AbortSignal.timeout(2000)});
   const value=answer===undefined?null:answer;
   key=JSON.stringify(value);record={type:'goalprobe.rpc',sessionID,answer:value,__instance:instance};
  }catch(error){key='error:'+String(error);record={type:'goalprobe.rpc.error',sessionID,error:String(error),__instance:instance};}
  if(lastKey.get(sessionID)===key)return;
  lastKey.set(sessionID,key);
  log(record);
 };
 setInterval(()=>{for(const id of known)void ask(id);},500).unref();
 (async()=>{
  try{for await(const event of ctx.event.subscribe({})){
   if(typeof event.type!=='string'||!event.type.startsWith('session.')||/(delta|streamed)/.test(event.type))continue;
   const id=event.data&&event.data.sessionID;
   if(typeof id!=='string')continue;
   known.add(id);void ask(id);
  }}catch(error){log({type:'goalprobe.subscription.failed',error:String(error),__instance:instance});}
 })();
}};`;

/** The probe plugin's directory, written by the suite's `beforeAll` (outside any host root, so every host loads the same copy). */
let probeDir = "";

// -------------------------------------------------------------------------------------------------------- host setup ----
/** The project is a git repository with one commit: the goal's base ref (`HEAD`). Built BEFORE the host starts. */
async function prepareProject(dirs: { readonly root: string; readonly project: string }): Promise<void> {
  const emptyConfig = path.join(dirs.root, "empty.gitconfig");
  await writeFile(emptyConfig, "");
  const env = { ...process.env, GIT_CONFIG_GLOBAL: emptyConfig, GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]): string => execFileSync("git", [
    "-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", "-c", "core.hooksPath=", "-c", "commit.gpgsign=false", ...args,
  ], { cwd: dirs.project, encoding: "utf8", windowsHide: true, env });
  git("init", "-q", "-b", "main");
  await writeFile(path.join(dirs.project, ".gitignore"), ".opencode/\nnode_modules/\n*.log\n");
  await writeFile(path.join(dirs.project, "README.md"), "router goal smoke\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
}
function startHost(name: string): Promise<RoutingHost> {
  return RoutingHost.start(`goal-${name}`, { longPaths: true, prepare: prepareProject, extraPlugins: [probeDir] });
}
async function finish(host: RoutingHost): Promise<void> {
  const teardown = await host.stop();
  expect(teardown.hostPortClosed && teardown.providerStopped && teardown.rootRemoved).toBe(true);
}
async function save(name: string, observed: Obj): Promise<void> {
  await mkdir(OUT, { recursive: true });
  const file = path.join(OUT, `${name}.json`);
  await writeFile(file, `${JSON.stringify(redact(clip({ test: name, recordedAt: new Date().toISOString(), observed }, 4000)), null, 2)}\n`);
  console.log(`[goal-smoke] observations written to ${file}`);
}
function deferred(): { readonly promise: Promise<void>; readonly release: () => void } {
  let release: () => void = () => undefined;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

// ------------------------------------------------------------------------------------------ what the host recorded ----
const strings = (value: unknown, out: string[] = [], depth = 0): string[] => {
  if (typeof value === "string") out.push(value);
  else if (depth < 6 && value !== null && typeof value === "object") for (const inner of Object.values(value)) strings(inner, out, depth + 1);
  return out;
};
const oneLine = (text: string, max = 400): string => text.replace(/\s+/g, " ").trim().slice(0, max);
const norm = (value: string): string => value.replaceAll("\\", "/").toLowerCase();

/** One message of the session as the host recorded it: a `session.synthetic` event, or an entry of `session.context`. */
interface Note { readonly key: string; readonly source: "event" | "context"; readonly text: string; readonly metadata?: unknown }
async function notes(host: RoutingHost, sessionID: string): Promise<Note[]> {
  const fromEvents = (await host.events())
    .filter(e => e.type === "session.synthetic" && obj(e.data).sessionID === sessionID)
    .map((e, index): Note => ({ key: `e:${str(e.id) ?? `#${index}`}`, source: "event", text: strings(e.data).join("\n"), metadata: obj(e.data).metadata }));
  let context: Obj[] = [];
  try { context = await host.client.session.context({ sessionID }); } catch { /* a busy or removed session: the events still answer */ }
  const fromContext = context.map((entry): Note => ({ key: `c:${str(entry.id) ?? JSON.stringify(entry)}`, source: "context", text: strings(entry).join("\n") }));
  return [...fromEvents, ...fromContext];
}

// ---- commands and their answers ----
/** Every time an answer was only seen after the session was woken with a plain prompt (reset by each test). */
const wakes: string[] = [];
interface Sent { readonly seen: ReadonlySet<string>; readonly text: string; readonly done: Promise<string | undefined> }
/** Sends `/router-goal <text>` WITHOUT waiting for the command call to return (a busy session may hold it). `done` resolves to the call's error text, if any. */
async function sendRouterGoal(host: RoutingHost, sessionID: string, text: string): Promise<Sent> {
  const seen = new Set((await notes(host, sessionID)).map(n => n.key));
  const done = host.client.session.command({ sessionID, name: "router-goal", text }).then(() => undefined, (error: unknown) => String(error));
  return { seen, text, done };
}
const findAnswer = async (host: RoutingHost, sessionID: string, sent: Sent, answer: RegExp): Promise<string | undefined> =>
  (await notes(host, sessionID)).find(n => !sent.seen.has(n.key) && answer.test(n.text))?.text;
/** The first NEW message of the session that matches `answer`; with `wake`, one plain prompt wakes the session after {@link WAKE_AFTER_MS}. */
async function awaitAnswer(host: RoutingHost, sessionID: string, sent: Sent, answer: RegExp, timeoutMs = 90_000, wake = true): Promise<string> {
  const started = Date.now();
  let woke = false;
  for (;;) {
    const found = await findAnswer(host, sessionID, sent, answer);
    if (found !== undefined) return found;
    if (wake && !woke && Date.now() - started > WAKE_AFTER_MS) {
      woke = true;
      wakes.push(`/router-goal ${sent.text || "(empty)"}`);
      await host.client.session.prompt({ sessionID, text: "wake: reply with one word" });
    }
    if (Date.now() - started > timeoutMs) {
      const call = await Promise.race([sent.done.then(error => error ?? "returned without error"), delay(0).then(() => "has not returned")]);
      throw new Error(`Timed out waiting for the answer of /router-goal ${sent.text || "(empty)"} after ${timeoutMs} ms (woke the session: ${woke}; the command call ${call})`);
    }
    await delay(250);
  }
}
async function routerGoal(host: RoutingHost, sessionID: string, text: string, answer: RegExp, timeoutMs = 90_000, wake = true): Promise<string> {
  return awaitAnswer(host, sessionID, await sendRouterGoal(host, sessionID, text), answer, timeoutMs, wake);
}
const STATUS_ANSWER = /Router goal \[(?:active|paused|blocked|complete)\] round \d+\/\d+|No router goal\. Start one/;
const START_ANSWER = /Router goal started|Router goal refused/;

interface GoalStatus { readonly status: string; readonly rounds: number; readonly stalls: number; readonly shownTokens?: { readonly value: number; readonly kilo: boolean }; readonly reason?: string; readonly gate?: string; readonly grader?: string }
function parseStatus(text: string): GoalStatus {
  const head = /Router goal \[(active|paused|blocked|complete)\] round (\d+)\/\d+ \u00b7 stalls (\d+)\/\d+/.exec(text);
  if (head === null) throw new Error(`not a goal status answer: ${oneLine(text)}`);
  const usage = /Usage: ([\d.]+)(k?)\/[\d.]+k tokens/.exec(text);
  const result: { -readonly [K in keyof GoalStatus]: GoalStatus[K] } = { status: head[1]!, rounds: Number(head[2]), stalls: Number(head[3]) };
  if (usage !== null) result.shownTokens = { value: Number(usage[1]), kilo: usage[2] === "k" };
  const reason = /^Reason: (.*)$/m.exec(text)?.[1];
  if (reason !== undefined) result.reason = reason;
  const gate = /^Hard gate: (.*)$/m.exec(text)?.[1];
  if (gate !== undefined) result.gate = gate;
  const grader = /^Grader (.*)$/m.exec(text)?.[1];
  if (grader !== undefined) result.grader = grader;
  return result;
}
/** The status line rounds a thousand to one decimal (`12.3k`), so a shown value covers +-50 tokens; below a thousand it is exact. */
const showsTokens = (shown: GoalStatus["shownTokens"], tokens: number): boolean =>
  shown !== undefined && (shown.kilo ? Math.abs(shown.value * 1000 - tokens) <= 50 : shown.value === tokens);

// ---- the built-in goal's rpc, as the probe plugin logged it ----
interface RpcRecord { readonly at: number; readonly instance?: string; readonly answer?: unknown; readonly error?: string }
async function rpcRecords(host: RoutingHost, sessionID: string): Promise<RpcRecord[]> {
  const all = (await host.rawEvents()).filter(e => (e.type === "goalprobe.rpc" || e.type === "goalprobe.rpc.error") && e.sessionID === sessionID);
  const project = norm(host.project);
  const own = all.filter(e => typeof e.__instance === "string" && norm(e.__instance) === project);
  // The rpc answers for the plugin instance of the session's own location; any other instance only knows no goal of this session.
  return (own.length > 0 ? own : all).map((e): RpcRecord => ({ at: e.__t ?? 0, ...(e.__instance !== undefined ? { instance: e.__instance } : {}), ...(e.type === "goalprobe.rpc" ? { answer: e.answer } : { error: String(e.error) }) }));
}
/** `active` / `paused` / `complete` as the built-in goal reports it, `none` for a null answer, `error` when the host refused the call. */
function builtinState(record: RpcRecord): string {
  if (record.error !== undefined) return "error";
  if (record.answer === null || record.answer === undefined) return "none";
  return str(obj(record.answer).status) ?? "unreadable";
}
const rpcLine = (record: RpcRecord): string => (record.error !== undefined ? `error: ${record.error}` : JSON.stringify(record.answer));

// ---- the built-in goal's judge, scripted ----
/** What the scripted provider saw of a request taken for the built-in goal's judge: enough to correct the rule on the next run. */
interface JudgeSeen { readonly seq: number; readonly kind?: string; readonly session?: string; readonly held: boolean; readonly system: string; readonly lastText: string; readonly toolNames: readonly string[]; readonly toolChoice: unknown; readonly payloadKeys: readonly string[] }
/** A `continue` verdict in every field name a reviewer contract could use; the reason changes per review (an identical reason counts as a stall). */
const continueVerdict = (n: number): Obj => ({
  verdict: "continue", decision: "continue", status: "continue", action: "continue", continue: true,
  done: false, complete: false, completed: false, achieved: false, met: false, satisfied: false,
  reason: `Not finished yet (review ${n}): keep working on the objective.`,
});
/**
 * The provider rule for the built-in goal's judge: a request that carries {@link BUILTIN_MARK} and is not the session's work turn
 * (any non-`primary` request, or a primary one that talks of a verdict / judge). A non-primary request is held until `hold`
 * resolves; the answer is the continue verdict, as one call of the request's tool when the request forces or offers one.
 */
function judgeRule(hold: Promise<void>, seen: JudgeSeen[]): (request: WireRequest) => ReplyOverride | undefined {
  return request => {
    if (!JSON.stringify([request.system, request.messages]).includes(BUILTIN_MARK)) return undefined;
    const judge = request.kind !== "primary" || /\b(verdict|judge)\b/i.test(`${request.system}\n${request.lastText}`);
    if (!judge) return undefined;
    const held = request.kind !== "primary";
    const choice = obj(request.payload.tool_choice);
    seen.push({
      seq: request.seq, ...(request.kind !== undefined ? { kind: request.kind } : {}), ...(request.session !== undefined ? { session: request.session } : {}), held,
      system: oneLine(request.system, 700), lastText: oneLine(request.lastText, 900), toolNames: request.toolNames, toolChoice: request.payload.tool_choice, payloadKeys: Object.keys(request.payload),
    });
    const fields = continueVerdict(seen.length);
    const tool = held ? (str(choice.name) ?? request.toolNames[0]) : undefined;
    const reply: ReplyOverride = tool !== undefined ? { tool, input: fields } : { text: JSON.stringify(fields) };
    return held ? { ...reply, hold } : reply;
  };
}

async function diag(host: RoutingHost, sessionID: string, judged: readonly JudgeSeen[] = []): Promise<string> {
  const rpc = (await rpcRecords(host, sessionID)).slice(-6).map(rpcLine);
  const all = await notes(host, sessionID);
  // Both kinds of entry: the host records the router's notices in the session's context, not as `session.synthetic` events.
  const goalNotes = all.filter(n => /router goal|\/goal/i.test(n.text)).slice(-6).map(n => `${n.source}: ${oneLine(n.text, 260)}`);
  // The session's runs as the host ended them (the end notice's turn is one more run after the goal's last round).
  const executionEvents = (await host.events()).filter(e => /^session\.execution\./.test(e.type) && obj(e.data).sessionID === sessionID)
    .map(e => `${e.type} ${e.__t === undefined ? "?" : new Date(e.__t).toISOString()}`);
  const unavailable = (await host.rawEvents()).filter(e => e.type === "goalprobe.rpc.unavailable" || e.type === "goalprobe.subscription.failed").map(e => JSON.stringify(e));
  const requests = host.requestsOf(sessionID);
  return [
    "", `  rpc answers (last 6, as logged by the probe plugin): ${JSON.stringify(rpc)}`,
    `  probe plugin problems: ${JSON.stringify(unavailable)}`, `  goal-related session messages (last 6): ${JSON.stringify(goalNotes)}`,
    `  synthetic events of the session: ${all.filter(n => n.source === "event").length}; context entries: ${all.filter(n => n.source === "context").length}`,
    `  session.execution.* events of the session: ${JSON.stringify(executionEvents)}`,
    `  provider requests of the session: ${requests.length} (kinds ${JSON.stringify([...new Set(requests.map(r => r.kind))])}); sessions seen by the provider: ${JSON.stringify([...new Set(host.provider.requests.map(r => r.session))])}`,
    `  built-in goal judge requests recognised by the rule: ${JSON.stringify(judged)}`, `  sessions woken because an answer was not visible: ${JSON.stringify(wakes)}`,
    `  router log (warn/error): ${JSON.stringify(host.routerLogLines().slice(-5))}`, `  host log tail: ${JSON.stringify(host.tail(1200))}`,
  ].join("\n");
}
/** `expect(condition)` whose failure message carries what the host recorded. */
async function must(host: RoutingHost, sessionID: string, condition: boolean, message: string, judged: readonly JudgeSeen[] = []): Promise<void> {
  if (!condition) throw new Error(message + await diag(host, sessionID, judged));
}
/** Rethrows `error` with the host's record appended. */
async function explain(host: RoutingHost, sessionID: string, error: unknown, context: string, judged: readonly JudgeSeen[] = []): Promise<never> {
  throw new Error(`${context}: ${error instanceof Error ? error.message : String(error)}${await diag(host, sessionID, judged)}`);
}
const FALLBACK_WARNING = "could not be read through its rpc";
const fallbackWarnings = (host: RoutingHost): string[] => host.tail(Number.MAX_SAFE_INTEGER).split(/\r?\n/).filter(line => line.includes(FALLBACK_WARNING));

// ---- the goal's two ends (tests 5 and 6) ----
/** The goal grader's request: `generate.text` of the grader prompt (src/goal/grader.ts), which the worker's history never carries. */
const isGoalGraderRequest = (request: WireRequest): boolean => JSON.stringify(request.messages).includes("You are an independent grader");
/** The provider rule that answers the goal's grader: the n-th grader request gets `answers[n]` (`false` past the end) as a JSON verdict. Every grader request is pushed to `graded`. */
function graderRule(root: string, answers: readonly boolean[], graded: WireRequest[]): (request: WireRequest) => ReplyOverride | undefined {
  return request => {
    if (request.session === root || !isGoalGraderRequest(request)) return undefined;
    const pass = answers[graded.length] ?? false;
    graded.push(request);
    return { text: JSON.stringify({ pass, reasons: pass ? [] : [`scripted grader: not done yet (answer ${graded.length})`] }) };
  };
}
/** The usage the provider reports for the n-th turn (1-based) of the worker: ~800k tokens, input and output, no cache fields; distinct per turn so a prefix sum names the turns counted. */
const scriptedUsage = (turn: number): { readonly input: number; readonly output: number } => ({ input: 790_000 + 1_000 * turn, output: 10_000 + turn });
/**
 * The text of a goal's end notice (loop.ts `endNotice`; the status answer reads `Router goal [blocked] …`, a continuation
 * `[router goal · round …]`): a worker request whose last user text carries one is the turn the notice started. Not anchored, so a
 * host that wraps the steered entry still matches.
 */
const END_NOTICE_TEXT = /Router goal (?:complete after|blocked:|paused:)/;
const CONTINUATION_TEXT = /\[router goal \u00b7 round (\d+)\/\d+\] The hard gate (?:passed|failed)/;
/** The rounds the session was given a continuation for: the host's synthetic messages and what the worker's requests carried, as distinct round numbers. */
async function continuationRounds(host: RoutingHost, sessionID: string): Promise<number[]> {
  const texts = [...(await notes(host, sessionID)).map(n => n.text), ...host.requestsOf(sessionID).map(r => strings(r.messages).join("\n"))];
  const rounds = new Set<number>();
  for (const text of texts) for (const found of text.matchAll(new RegExp(CONTINUATION_TEXT, "g"))) rounds.add(Number(found[1]));
  return [...rounds].sort((a, b) => a - b);
}
/** Failure text: every provider request in order (the worker's by `*`, with the text its last user message carries) and the goal's notices of the session. */
async function turnTrace(host: RoutingHost, sessionID: string): Promise<string> {
  const requests = host.provider.requests.map(r => `#${r.seq} ${r.session === sessionID ? "*" : "-"}${r.kind ?? "?"} ${r.reportedUsage === undefined ? "" : `usage=${r.reportedUsage.input + r.reportedUsage.output} `}"${oneLine(r.lastText, 110)}"`);
  const goalNotes = (await notes(host, sessionID)).filter(n => /router goal/i.test(n.text)).map(n => `${n.source}: ${oneLine(n.text, 140)}`);
  return `\n  provider requests in order (* = the worker's session): ${JSON.stringify(requests)}\n  goal notices of the session (events, then context entries): ${JSON.stringify(goalNotes)}`;
}
/**
 * Waits for the worker turn the goal's end notice starts: the notice is posted with `resume: false` inside the `experimental.idle`
 * hook, and the host steers it into the run as one more turn whose last user text is the notice (docs/GOAL.md). The failure text
 * lists every provider request with its last user text, so a host that shows the notice otherwise, or starts no turn, is visible.
 */
async function awaitNoticeTurn(host: RoutingHost, sessionID: string, notice: RegExp, what: string): Promise<WireRequest> {
  return waitFor(what, () => host.requestsOf(sessionID).find(r => r.kind === "primary" && notice.test(r.lastText)), 60_000, 500)
    .catch(async (error: unknown) => explain(host, sessionID, error, `${what}: no worker request of the session carried ${notice} in its last user text within 60 s${await turnTrace(host, sessionID)}`));
}
/**
 * Where the goal's end notice sits in the notes the host holds. `notes` returns the session's `session.synthetic` events (event-log
 * order, de-duplicated by id) followed by its `session.context` entries (the order the host returns them): two lists with no common
 * order, so each source is searched and read on its own, and what follows the end notice is taken only from a source that holds it.
 */
interface EndNoticeScan {
  /** Index of the first note matching the end notice, per source; -1 when that source does not hold it. */
  readonly endAt: { readonly event: number; readonly context: number };
  /** How many notes each source held. */
  readonly counts: { readonly event: number; readonly context: number };
  readonly bySource: { readonly event: readonly Note[]; readonly context: readonly Note[] };
  /** Per source: the count and the first 100 characters (whitespace collapsed) of every note, for a failure message. */
  readonly listing: string;
}
function scanEndNotice(all: readonly Note[], end: RegExp): EndNoticeScan {
  const event = all.filter(n => n.source === "event");
  const context = all.filter(n => n.source === "context");
  const list = (source: string, sourceNotes: readonly Note[]): string => `${source}: ${sourceNotes.length} note(s) ${JSON.stringify(sourceNotes.map(n => oneLine(n.text, 100)))}`;
  return {
    endAt: { event: event.findIndex(n => end.test(n.text)), context: context.findIndex(n => end.test(n.text)) },
    counts: { event: event.length, context: context.length },
    bySource: { event, context },
    listing: `${list("session.synthetic events", event)}; ${list("session.context entries", context)}`,
  };
}
/** The notes after the end notice, in each source that holds it (empty for a source that does not). */
const notesAfterEnd = (scan: EndNoticeScan): Note[] => [
  ...(scan.endAt.event < 0 ? [] : scan.bySource.event.slice(scan.endAt.event + 1)),
  ...(scan.endAt.context < 0 ? [] : scan.bySource.context.slice(scan.endAt.context + 1)),
];
const hostSteps = async (host: RoutingHost, sessionID: string) => (await host.events()).filter(e => e.type === "session.step.ended" && obj(e.data).sessionID === sessionID);
/** input + output + reasoning of a `session.step.ended` event: what the goal counts (cache excluded). */
const hostStepTokens = (e: { data?: Obj }): number => ["input", "output", "reasoning"].reduce((sum, key) => {
  const value = obj(obj(e.data).tokens)[key];
  return sum + (typeof value === "number" ? value : 0);
}, 0);
/** Waits until every worker request has its `step.ended`, and nothing else reached the provider or the session for `quietMs`: proof that nothing follows. */
async function awaitQuiet(host: RoutingHost, sessionID: string, what: string, quietMs = 4000): Promise<void> {
  let quietSince = Date.now();
  let lastSeen = "";
  await waitFor(what, async () => {
    const asked = host.requestsOf(sessionID).filter(r => r.kind === "primary").length;
    const ended = (await hostSteps(host, sessionID)).length;
    const seen = `${asked}/${ended}/${host.provider.requests.length}/${(await notes(host, sessionID)).length}`;
    if (seen !== lastSeen) { lastSeen = seen; quietSince = Date.now(); return undefined; }
    return asked === ended && Date.now() - quietSince > quietMs ? true : undefined;
  }, 60_000, 500).catch((error: unknown) => explain(host, sessionID, error, what));
}
/** Waits for the goal's end notice; an end other than `expected`, a provider error or `early` throwing fails at once (not after the timeout). */
async function awaitGoalEnd(host: RoutingHost, sessionID: string, expected: RegExp, what: string, early?: () => Promise<void>): Promise<Note> {
  return waitFor(what, async () => {
    if (host.provider.errors.length > 0) throw new Error(`the scripted provider failed: ${JSON.stringify(host.provider.errors)}`);
    if (early !== undefined) await early();
    const end = (await notes(host, sessionID)).find(n => /Router goal (?:blocked|paused|complete)\b/.test(n.text));
    if (end === undefined) return undefined;
    if (!expected.test(end.text)) throw new Error(`the goal ended otherwise than ${expected}: ${oneLine(end.text)}`);
    return end;
  }, 300_000, 1000).catch(async (error: unknown) => {
    // The goal's own state tells a goal that never ended from one that ended without its notice (asked only on failure: it posts an answer).
    const status = await routerGoal(host, sessionID, "status", STATUS_ANSWER, 30_000, false).then(text => oneLine(text, 500), (failure: unknown) => `no status answer: ${String(failure)}`);
    return explain(host, sessionID, error, `${what} (the goal's status after the wait: ${status})`);
  });
}

// --------------------------------------------------------------------------------------------------------- the tests ----
d("/router-goal on the real OpenCode v2 host", () => {
  beforeAll(async () => {
    const executable = process.env.OPENCODE_V2_BIN ?? "";
    if (!path.isAbsolute(executable)) throw new Error("RUN_OC_SMOKE_GOAL=1 needs OPENCODE_V2_BIN: the absolute path of the OpenCode v2 executable under test");
    probeDir = await mkdtemp(path.join(tmpdir(), "omr-goal-probe-"));
    await writeFile(path.join(probeDir, "package.json"), JSON.stringify({ name: "goal-smoke-probe", type: "module", exports: { ".": "./server.mjs", "./server": "./server.mjs" } }));
    await writeFile(path.join(probeDir, "server.mjs"), GOAL_PROBE_PLUGIN);
  });
  afterAll(async () => {
    await stopAllHosts();
    if (probeDir !== "" && path.basename(probeDir).startsWith("omr-goal-probe-")) await rm(probeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }, 60_000);

  it("1: /router-goal is registered; /router-goal status with no goal answers with the empty-status text", async () => {
    wakes.length = 0;
    const host = await startHost("registered");
    try {
      const names = (await host.client.command.list()).data.map(c => c.name);
      expect(names, `the host's command list: ${names.join(", ")}`).toContain("router-goal");
      const root = await host.newRoot("goal registered");
      const empty = goalStatusText(null, Date.now());
      const viaStatus = await routerGoal(host, root, "status", /No router goal\. Start one/).catch((error: unknown) => explain(host, root, error, "status"));
      const viaEmpty = await routerGoal(host, root, "", /No router goal\. Start one/).catch((error: unknown) => explain(host, root, error, "empty"));
      const inContext = (await notes(host, root)).filter(n => n.text.includes(empty));
      await save("1-registered", { names, empty, viaStatus: oneLine(viaStatus), viaEmpty: oneLine(viaEmpty), sources: inContext.map(n => n.source), wakes, routerWarnings: host.routerLogLines() });
      if (wakes.length > 0) console.warn(`[goal-smoke] the host showed the answer only after the session was woken: ${JSON.stringify(wakes)}`);
      expect(viaStatus).toContain(empty);
      expect(viaEmpty).toContain(empty);
      expect(inContext.length, "the empty-status answer is a message of the session the host recorded").toBeGreaterThanOrEqual(2);
      expect(host.routerLogLines().filter(line => line.includes("router goal")), "no router goal warning on a clean host").toEqual([]);
    } finally { await finish(host); }
  }, 300_000);

  it("2: the built-in /goal is detected through its rpc: /router-goal <objective> is refused at start with the foreign-goal reason; after /goal clear it starts and is not blocked", async () => {
    wakes.length = 0;
    const host = await startHost("builtin");
    const gate = deferred();
    const judged: JudgeSeen[] = [];
    try {
      const names = (await host.client.command.list()).data.map(c => c.name);
      expect(names, `this host has no built-in /goal command (commands: ${names.join(", ")})`).toContain("goal");
      expect(names).toContain("router-goal");
      host.provider.replyRules.push(judgeRule(gate.promise, judged));
      const root = await host.newRoot("goal builtin");

      // (1) The built-in goal, started the way a user does. Its judge reply is held, so it stays active while the router is asked.
      //     The command call is not awaited: a host that runs the judge inside the call would otherwise wait for the hold.
      const builtinCall = host.client.session.command({ sessionID: root, name: "goal", text: `${BUILTIN_MARK}: reply with one short sentence about smoke tests.` }).then(() => undefined, (error: unknown) => String(error));
      const firstAskAt = Date.now();
      await waitFor("the rpc to report the built-in goal active", async () => {
        const records = await rpcRecords(host, root);
        if (records.some(r => builtinState(r) === "active")) return true;
        if (records.length > 0 && records.every(r => r.error !== undefined) && Date.now() - firstAskAt > 10_000) {
          throw new Error(`the host REFUSES the opencode.goal rpc path (the router would fall back to the message flag): ${rpcLine(records.at(-1)!)}`);
        }
        return undefined;
      }, 90_000, 250).catch((error: unknown) => explain(host, root, error, "the built-in goal never became active", judged));

      // (2) The router goal: refused at start. The adapter clears the message flag before a start, so only the rpc can say "foreign" here.
      const sent = await sendRouterGoal(host, root, "Router objective: say that the smoke test ran.");
      const quick = Date.now() + 10_000;
      let answer: string | undefined;
      while (answer === undefined && Date.now() < quick) { answer = await findAnswer(host, root, sent, START_ANSWER); if (answer === undefined) await delay(250); }
      const answeredWhileHeld = answer !== undefined;
      const rpcAtStart = (await rpcRecords(host, root)).slice(-3).map(rpcLine);
      gate.release();
      if (answer === undefined) answer = await awaitAnswer(host, root, sent, START_ANSWER).catch((error: unknown) => explain(host, root, error, "no answer to the start of the router goal", judged));
      const builtinCallError = await builtinCall;
      const refused = answer.includes("Router goal refused") && answer.includes(FOREIGN_GOAL_REASON);
      const noGoal = await routerGoal(host, root, "status", STATUS_ANSWER).catch((error: unknown) => explain(host, root, error, "status after the refused start", judged));
      const rpcRecordsNow = await rpcRecords(host, root);
      const flagged = (await notes(host, root)).filter(n => n.source === "event" && obj(n.metadata).source === "goal").length;
      const fallbackLines = fallbackWarnings(host);
      await save("2-builtin-refused", {
        answer: oneLine(answer), answeredWhileHeld, rpcAtStart, statusAfter: oneLine(noGoal), builtinCallError, judgeRequests: judged,
        rpcAnswers: rpcRecordsNow.map(rpcLine), builtinStates: rpcRecordsNow.map(builtinState), builtinSyntheticsWithSourceGoal: flagged, fallbackLines, wakes,
      });
      await must(host, root, judged.length > 0, "no request was taken for the built-in goal's judge: the built-in goal paused itself (a reply it cannot use) before the router was asked, or its judge request is not recognised", judged);
      await must(host, root, refused, `the start of the router goal was not refused with the foreign-goal reason although the rpc reported the built-in goal active (rpc at the start: ${JSON.stringify(rpcAtStart)}): ${oneLine(answer)}`, judged);
      expect(noGoal, "a refused start stores no goal").toContain(goalStatusText(null, Date.now()));
      // (3) From the rpc, not the fallback.
      expect(rpcRecordsNow.map(builtinState), "the host's rpc answered at least once with an active built-in goal").toContain("active");
      expect(rpcRecordsNow.filter(r => r.error !== undefined).map(rpcLine), "the host refused the opencode.goal rpc call").toEqual([]);
      expect(fallbackLines, "the router could not read the built-in goal through its rpc and used the metadata.source fallback: the rpc path is not proven on this host").toEqual([]);

      // (4) `/goal clear` is seen at once through the rpc; a router goal then starts and is not blocked by the built-in goal.
      await host.client.session.command({ sessionID: root, name: "goal", text: "clear" });
      await waitFor("the rpc to report no built-in goal after /goal clear", async () => {
        const last = (await rpcRecords(host, root)).at(-1);
        return last !== undefined && builtinState(last) === "none" ? true : undefined;
      }, 60_000, 500).catch((error: unknown) => explain(host, root, error, "the built-in goal is still reported after /goal clear", judged));
      const restarted = await routerGoal(host, root, "Second router objective: say that the smoke test ran again.", START_ANSWER).catch((error: unknown) => explain(host, root, error, "restart after /goal clear", judged));
      await must(host, root, /Router goal started/.test(restarted), `after /goal clear the router goal did not start: ${oneLine(restarted)}`, judged);
      const afterClear = await waitFor("a round of the restarted router goal", async () => {
        const text = await routerGoal(host, root, "status", STATUS_ANSWER, 150_000);
        const status = parseStatus(text);
        return status.rounds >= 1 || status.status !== "active" ? { text, status } : undefined;
      }, 240_000, 2000).catch((error: unknown) => explain(host, root, error, "no round ran after /goal clear", judged));
      await save("2-builtin-cleared", { restarted: oneLine(restarted), afterClear: afterClear.status, rpcAnswers: (await rpcRecords(host, root)).map(rpcLine), fallbackLines: fallbackWarnings(host), wakes });
      await must(host, root, afterClear.status.reason !== FOREIGN_GOAL_REASON, `the restarted goal is blocked by the built-in goal after /goal clear: ${oneLine(afterClear.text)}`, judged);
      expect(afterClear.status.rounds, `a round ran after /goal clear: ${oneLine(afterClear.text)}`).toBeGreaterThanOrEqual(1);
      expect(fallbackWarnings(host)).toEqual([]);
      await routerGoal(host, root, "clear", /Router goal cleared/);
    } finally { gate.release(); await finish(host); }
  }, 900_000);

  it("3 + 4: the tokens of the goal's own session count once (host step.ended = provider usage = the goal's status); an idle round runs the hard gate and posts a continuation", async () => {
    wakes.length = 0;
    const host = await startHost("tokens");
    try {
      const root = await host.newRoot("goal tokens");
      const started = await routerGoal(host, root, "Write one sentence about smoke tests.", START_ANSWER).catch((error: unknown) => explain(host, root, error, "start"));
      await must(host, root, /Router goal started/.test(started), `the router goal did not start: ${oneLine(started)}`);
      // The scripted grader never answers a JSON verdict, so every round is "not done": the loop posts continuations until the
      // third stalled round blocks the goal. Usage only counts while the goal is active, and every turn of this session ran under it.
      // No command is sent while it runs (a wake would add uncounted-or-counted turns): the end notice is the host's own sign it stopped.
      const endNotice = await waitFor("the notice that the goal stopped", async () =>
        (await notes(host, root)).find(n => /Router goal (?:blocked|paused|complete)\b/.test(n.text)), 300_000, 1000,
      ).catch((error: unknown) => explain(host, root, error, "the goal never stopped"));

      // A turn the host had already started when the goal stopped still ends (and reaches the provider) after the notice: wait until the
      // provider's requests of the session and the host's step.ended events agree and stay still, then snapshot. No command is sent.
      let quietSince = Date.now();
      let lastSeen = "";
      await waitFor("the session's last turn to end", async () => {
        const seen = `${host.requestsOf(root).filter(r => r.kind === "primary").length}/${(await host.events()).filter(e => e.type === "session.step.ended" && obj(e.data).sessionID === root).length}`;
        if (seen !== lastSeen) { lastSeen = seen; quietSince = Date.now(); return undefined; }
        const [asked, ended] = seen.split("/");
        return asked === ended && Date.now() - quietSince > 3000 ? true : undefined;
      }, 60_000, 500).catch((error: unknown) => explain(host, root, error, "the last turn of the goal's session never ended"));

      // Snapshot BEFORE any further command: what the host recorded while the goal was active.
      const requests = host.requestsOf(root).filter(r => r.kind === "primary");
      const providerTokens = requests.reduce((sum, r) => sum + r.inputTokens + 5, 0); // the scripted provider reports input = body/4, output = 5
      const steps = (await host.events()).filter(e => e.type === "session.step.ended" && obj(e.data).sessionID === root);
      const rawSteps = (await host.rawEvents()).filter(e => e.type === "session.step.ended" && obj(e.data).sessionID === root);
      const stepTokens = (e: { data?: Obj }): number => ["input", "output", "reasoning"].reduce((sum, key) => {
        const value = obj(obj(e.data).tokens)[key];
        return sum + (typeof value === "number" ? value : 0);
      }, 0);
      const hostTokens = steps.reduce((sum, e) => sum + stepTokens(e), 0);
      const continuations = (await notes(host, root)).filter(n => /\[router goal \u00b7 round \d+\/\d+\] The hard gate passed, but the independent grader \(([^)]+)\)/.test(n.text));
      const graderModel = /independent grader \(([^)]+)\)/.exec(continuations[0]?.text ?? "")?.[1];
      const gradeRequests = host.provider.requests.filter(r => r.session !== root && JSON.stringify(r.messages).includes("You are an independent grader"));
      const resumedWith = requests.filter(r => JSON.stringify(r.messages).includes("finds the objective not met yet"));

      const finalText = await routerGoal(host, root, "status", STATUS_ANSWER, 90_000).catch((error: unknown) => explain(host, root, error, "status after the goal stopped"));
      const final = parseStatus(finalText);
      await save("3-4-tokens", {
        started: oneLine(started), endNotice: oneLine(endNotice.text), final, finalText: oneLine(finalText, 700), providerTokens, hostTokens, hostSteps: steps.length, rawStepEvents: rawSteps.length,
        providerRequests: requests.map(r => ({ seq: r.seq, inputTokens: r.inputTokens, lastText: oneLine(r.lastText, 120) })), hostStepTokens: steps.map(stepTokens), wakes,
        continuations: continuations.map(n => oneLine(n.text, 300)), graderModel, graderRequests: gradeRequests.map(r => ({ seq: r.seq, model: r.model })), resumedRequests: resumedWith.map(r => r.seq),
      });

      // 3: token accounting.
      expect(requests.length, "the root session reached the provider").toBeGreaterThan(0);
      expect(steps.length, `one host step.ended per provider request (${requests.length}); the goal counts each once`).toBe(requests.length);
      expect(hostTokens, "the host's step.ended tokens are the provider's scripted usage (input + 5 output)").toBe(providerTokens);
      // The goal counts a step only while it is active, and the host posts the end notice BEFORE the turn that follows it has ended (and
      // `session.step.ended` reaches the plugin a few ms after the idle hook): the status therefore shows the sum of a PREFIX of the host's
      // steps, never more, and at least one step per round it ran. A step counted twice would push it past the prefix sums.
      const prefix = (k: number): number => steps.slice(0, k).reduce((sum, e) => sum + stepTokens(e), 0);
      const counted = steps.map((_, i) => i + 1).filter(k => showsTokens(final.shownTokens, prefix(k)));
      expect(counted.length, `the goal's status shows ${JSON.stringify(final.shownTokens)} tokens; the host recorded ${hostTokens} over ${steps.length} step(s) ${JSON.stringify(steps.map(stepTokens))} (${rawSteps.length} raw event line(s)); counted twice would be ${2 * hostTokens}: ${oneLine(finalText)}`).toBeGreaterThanOrEqual(1);
      expect(Math.max(...counted), `the goal counted the turns of its ${final.rounds} round(s) (the later steps ended after it stopped): ${oneLine(finalText)}`).toBeGreaterThanOrEqual(final.rounds);

      // 4: an idle round: the hard gate passed, the grader (another model than the session's) said not done, the loop resumed the session.
      expect(final.rounds, `rounds run: ${oneLine(finalText)}`).toBeGreaterThanOrEqual(1);
      expect(final.gate ?? "", `the hard gate of the last round: ${oneLine(finalText)}`).toMatch(/^pass/);
      expect(final.grader ?? "", `the grader line: ${oneLine(finalText)}`).toMatch(/not done/);
      expect(continuations.length, "a continuation was posted into the session after a round").toBeGreaterThanOrEqual(1);
      expect(graderModel, "the continuation names the grader").toBeDefined();
      expect(graderModel, "the grader is not the session's own model").not.toContain(ROOT_MODEL.id);
      expect(gradeRequests.length, "the grader prompt reached the provider with no session").toBeGreaterThanOrEqual(1);
      for (const r of gradeRequests) expect(r.model, "the grader request ran on another model than the session's").not.toBe(ROOT_MODEL.id);
      expect(resumedWith.length, "the continuation resumed the session: a later turn of the root carries it").toBeGreaterThanOrEqual(1);
      expect(host.provider.errors, "scripted provider errors").toEqual([]);
    } finally { await finish(host); }
  }, 900_000);

  it("5: the goal completes when the hard gate and the independent grader agree (grader: not done, then done): one continuation, a separate grader, nothing posted after; the completion notice starts one more worker turn the goal does not count", async () => {
    wakes.length = 0;
    const host = await startHost("complete");
    try {
      const root = await host.newRoot("goal complete");
      const graded: WireRequest[] = [];
      host.provider.replyRules.push(graderRule(root, [false, true], graded));
      const started = await routerGoal(host, root, "Write one sentence about smoke tests.", START_ANSWER, 90_000, false).catch((error: unknown) => explain(host, root, error, "start"));
      await must(host, root, /Router goal started/.test(started), `the router goal did not start: ${oneLine(started)}`);
      const graderModel = /Grader: (\S+) \(/.exec(started)?.[1];
      await must(host, root, graderModel !== undefined, `the start notice names no grader: ${oneLine(started)}`);

      // The project never changes, so the hard gate passes every round ("no files changed since the goal's base ref"); the grader decides.
      // A second continuation means the loop did not take the grader's "done" (its second answer): fail at once, not after the timeout.
      const endNotice = await awaitGoalEnd(host, root, /Router goal complete after 2 rounds: /, "the notice that the goal is complete after 2 rounds", async () => {
        const rounds = await continuationRounds(host, root);
        if (rounds.some(round => round >= 2)) throw new Error(`a continuation was posted for round ${rounds.at(-1)} (rounds continued: ${JSON.stringify(rounds)}) although the grader's second answer was "done" (grader requests so far: ${graded.length})`);
      });
      // The completion notice, posted inside the idle hook, starts one more worker turn (docs/GOAL.md): wait for it, then for quiet.
      const noticeTurn = await awaitNoticeTurn(host, root, /Router goal complete after 2 rounds: /, "the worker turn the completion notice starts");
      await awaitQuiet(host, root, "the session to stay quiet after the turn the completion notice started");

      // Snapshot BEFORE any further command (the status answer may wake the session with one more turn).
      const primaries = host.requestsOf(root).filter(r => r.kind === "primary");
      const stepTotals = (await hostSteps(host, root)).map(hostStepTokens);
      const stepPrefix = (k: number): number => stepTotals.slice(0, k).reduce((sum, value) => sum + value, 0);
      const gradeRequests = host.provider.requests.filter(isGoalGraderRequest);
      const rounds = await continuationRounds(host, root);
      const continuations = (await notes(host, root)).filter(n => CONTINUATION_TEXT.test(n.text));
      // "Nothing posted after the completion notice" needs the notice among the notes it reads: in at least one source, checked per source.
      const endScan = scanEndNotice(await notes(host, root), /Router goal complete after/);
      await must(host, root, endScan.endAt.event >= 0 || endScan.endAt.context >= 0, `the completion notice is in none of the session's notes, so nothing can be checked after it; ${endScan.listing}`);
      const afterEnd = notesAfterEnd(endScan).filter(n => CONTINUATION_TEXT.test(n.text) || /Router goal (?:blocked|paused|complete)\b/.test(n.text));
      const finalText = await routerGoal(host, root, "status", STATUS_ANSWER, 90_000).catch((error: unknown) => explain(host, root, error, "status after the goal completed"));
      const final = parseStatus(finalText);
      await awaitQuiet(host, root, "the session to stay quiet after the status answer");
      const roundsAfter = await continuationRounds(host, root);
      const gradedAfter = host.provider.requests.filter(isGoalGraderRequest).length;
      // The turns whose step.ended tokens sum to the status total (1-based prefix lengths).
      const shownAt = stepTotals.map((_, i) => i + 1).filter(k => showsTokens(final.shownTokens, stepPrefix(k)));
      await save("5-complete", {
        started: oneLine(started), endNotice: oneLine(endNotice.text), final, finalText: oneLine(finalText, 700), rounds, roundsAfter, wakes,
        noticeTurn: { seq: noticeTurn.seq, lastText: oneLine(noticeTurn.lastText, 200) }, stepTotals, shownAt,
        workerRequests: primaries.map(r => ({ seq: r.seq, model: r.model, agent: r.agent, lastText: oneLine(r.lastText, 120) })),
        graderRequests: gradeRequests.map(r => ({ seq: r.seq, model: r.model, catalogModel: r.catalogModel, session: r.session, agent: r.agent, kind: r.kind })),
        graderAnswers: graded.map(r => r.seq), continuations: continuations.map(n => oneLine(n.text, 300)), graderModel, afterEnd: afterEnd.map(n => oneLine(n.text, 200)),
        endNoticeAt: endScan.endAt, noteCounts: endScan.counts,
      });

      // Agreement: complete after exactly two rounds, the first continued, the second not.
      await must(host, root, JSON.stringify(rounds) === "[1]", `exactly one continuation, for round 1 only, was expected; rounds continued: ${JSON.stringify(rounds)}`);
      await must(host, root, continuations.length >= 1, "the continuation of round 1 is not among the session's messages");
      // The completion notice is posted with resume:false inside the idle hook and starts exactly ONE more worker turn: the last one, whose
      // last user text is the notice. Before it, the goal's own turns: the start prompt and the one continuation.
      const trace = await turnTrace(host, root);
      expect(primaries.filter(r => END_NOTICE_TEXT.test(r.lastText)).map(r => r.seq), `worker turns whose last user text is a goal end notice: exactly one, the turn the completion notice started (#${noticeTurn.seq})${trace}`).toEqual([noticeTurn.seq]);
      expect(primaries.at(-1)?.seq, `the turn the completion notice started is the last worker turn: nothing ran after it${trace}`).toBe(noticeTurn.seq);
      expect(primaries.length, `worker turns: the start prompt, the one continuation and the one turn the completion notice started (requests: ${JSON.stringify(primaries.map(r => r.seq))})${trace}`).toBe(3);
      // The goal does not count that turn: no round (2, checked below), no grader call, and its tokens are not in the goal's usage. The status
      // total is the host's step.ended tokens of the first two turns, or of the first only when the second's usage reached the router after
      // the goal completed (only an active goal counts); never with the notice's turn.
      await must(host, root, stepTotals.length === primaries.length, `one host step.ended per worker turn was expected: ${stepTotals.length} step(s) ${JSON.stringify(stepTotals)} for ${primaries.length} turn(s)`);
      expect(shownAt.length > 0 && shownAt.every(k => k < primaries.length), `the status shows ${JSON.stringify(final.shownTokens)} tokens; the host's step.ended tokens of the worker turns sum to ${JSON.stringify(stepTotals.map((_, i) => stepPrefix(i + 1)))} (turn ${primaries.length} is the notice's); expected the sum of the first 1 or 2 turns, matched ${JSON.stringify(shownAt)}: ${oneLine(finalText)}`).toBe(true);
      expect(gradeRequests.length, "the grader judged twice: round 1 (not done) and round 2 (done)").toBe(2);
      expect(graded.length, "both grader requests were answered by the scripted rule").toBe(2);
      expect(final.status, `the status shows the goal complete: ${oneLine(finalText)}`).toBe("complete");
      expect(final.rounds, `rounds run: ${oneLine(finalText)}`).toBe(2);
      expect(final.gate ?? "", `the hard gate of the last round: ${oneLine(finalText)}`).toMatch(/^pass/);
      expect(final.grader ?? "", `the grader line: ${oneLine(finalText)}`).toMatch(/: done$/);
      expect(final.grader ?? "", "the status names the grader the start notice named").toContain(graderModel ?? "(no grader)");
      // The grader is another session and another model than the worker's.
      const graderId = (graderModel ?? "").split("/").slice(1).join("/");
      for (const r of gradeRequests) {
        expect(r.session, `the grader request #${r.seq} ran in the goal's own session`).not.toBe(root);
        expect(r.model, `the grader request #${r.seq} ran on the session's model`).not.toBe(ROOT_MODEL.id);
        expect(r.model, `the grader request #${r.seq} ran on another model than the one the start notice named (${graderModel})`).toBe(graderId);
      }
      expect(primaries.every(r => r.model === ROOT_MODEL.id), "the worker's turns ran on the session's model").toBe(true);
      expect(primaries.some(r => isGoalGraderRequest(r)), "the grader prompt reached the worker's own session").toBe(false);
      // Nothing after completion: no notice, continuation or grader call, and no turn besides the notice's one (also not after the status answer).
      expect(afterEnd.map(n => oneLine(n.text, 200)), "messages the goal posted after its completion notice").toEqual([]);
      expect(roundsAfter, "a continuation appeared after the goal completed").toEqual([1]);
      expect(host.requestsOf(root).filter(r => r.kind === "primary" && END_NOTICE_TEXT.test(r.lastText)).map(r => r.seq), `the completion notice started one turn only, also after the status answer${await turnTrace(host, root)}`).toEqual([noticeTurn.seq]);
      expect(gradedAfter, "the grader was asked again after the goal completed").toBe(2);
      expect(host.provider.errors, "scripted provider errors").toEqual([]);
    } finally { await finish(host); }
  }, 900_000);

  it("6: the token cap stops the goal: the usage of the host's step.ended events is counted, the cap notice names used and limit, nothing is continued after, the status shows the total; the cap notice starts one more worker turn, past the cap, that the goal does not count", async () => {
    wakes.length = 0;
    const host = await startHost("cap");
    try {
      // The worker reports ~800k tokens per turn: 3 turns cross the 2M cap, and the stall cap (4th round) cannot come first. A host that
      // compacts a session over its context window would answer a different request instead of continuing: refuse to run on such a catalog.
      const catalog = (await host.client.model.list({ location: { directory: host.project } })).data.find(m => m.providerID === ROOT_MODEL.providerID && m.id === ROOT_MODEL.id);
      const room = catalog === undefined ? undefined : (catalog.limit.input ?? catalog.limit.context - catalog.limit.output);
      const biggest = scriptedUsage(6).input + scriptedUsage(6).output;
      if (room !== undefined && room < biggest * 1.05) {
        throw new Error(`the host's catalog gives ${ROOT_MODEL.providerID}/${ROOT_MODEL.id} a usable input of ${room} tokens (limit ${JSON.stringify(catalog?.limit)}): a scripted turn of ${biggest} tokens would make the host compact the session, so the cap cannot be reached by plain continuations here`);
      }
      const root = await host.newRoot("goal cap");
      const graded: WireRequest[] = [];
      host.provider.replyRules.push(graderRule(root, [false], graded));
      let turn = 0;
      host.provider.replyRules.push(request => (request.session === root && request.kind === "primary" ? { usage: scriptedUsage(turn += 1) } : undefined));
      const started = await routerGoal(host, root, "Write one sentence about smoke tests.", START_ANSWER, 90_000, false).catch((error: unknown) => explain(host, root, error, "start"));
      await must(host, root, /Router goal started/.test(started), `the router goal did not start: ${oneLine(started)}`);

      // Fail at once when the host does not report what the provider scripted (a clamp, a compaction), or the goal ends otherwise than at the cap.
      const reportedTotals = (): number[] => host.requestsOf(root).filter(r => r.kind === "primary").flatMap(r => (r.reportedUsage === undefined ? [] : [r.reportedUsage.input + r.reportedUsage.output]));
      const endNotice = await awaitGoalEnd(host, root, /Router goal blocked: token cap reached \(\d+\/\d+ tokens\)/, "the notice that the goal is blocked at the token cap", async () => {
        const sent = reportedTotals();
        const seen = (await hostSteps(host, root)).map(hostStepTokens);
        seen.forEach((tokens, index) => {
          if (sent[index] !== undefined && tokens !== sent[index]) throw new Error(`the host's step.ended #${index + 1} reports ${tokens} tokens, the provider reported ${sent[index]}: the scripted usage does not reach the goal as it is (host steps ${JSON.stringify(seen)}, provider totals ${JSON.stringify(sent)})`);
        });
      });
      // The cap notice, posted inside the idle hook, starts one more worker turn (docs/GOAL.md): wait for it, then for quiet.
      const noticeTurn = await awaitNoticeTurn(host, root, /Router goal blocked: token cap reached \(\d+\/\d+ tokens\)/, "the worker turn the cap notice starts");
      await awaitQuiet(host, root, "the session to stay quiet after the turn the cap notice started");

      // Snapshot BEFORE any further command.
      const primaries = host.requestsOf(root).filter(r => r.kind === "primary");
      const reported = primaries.map(r => r.reportedUsage);
      const totals = reported.map(usage => (usage === undefined ? NaN : usage.input + usage.output));
      const prefix = (k: number): number => totals.slice(0, k).reduce((sum, value) => sum + value, 0);
      const steps = await hostSteps(host, root);
      const stepTotals = steps.map(hostStepTokens);
      const noticed = /token cap reached \((\d+)\/(\d+) tokens\)/.exec(endNotice.text);
      const used = Number(noticed?.[1]);
      const limit = Number(noticed?.[2]);
      const counted = totals.map((_, i) => i + 1).find(k => prefix(k) === used) ?? 0;
      const rounds = await continuationRounds(host, root);
      // "No continuation after the cap notice" needs the notice among the notes it reads: in at least one source, checked per source.
      const endScan = scanEndNotice(await notes(host, root), /Router goal blocked: token cap reached/);
      await must(host, root, endScan.endAt.event >= 0 || endScan.endAt.context >= 0, `the cap notice is in none of the session's notes, so nothing can be checked after it; ${endScan.listing}`);
      const afterEnd = notesAfterEnd(endScan).filter(n => CONTINUATION_TEXT.test(n.text));
      const gradedBefore = host.provider.requests.filter(isGoalGraderRequest).length;
      const finalText = await routerGoal(host, root, "status", STATUS_ANSWER, 90_000).catch((error: unknown) => explain(host, root, error, "status after the goal stopped"));
      const final = parseStatus(finalText);
      await awaitQuiet(host, root, "the session to stay quiet after the status answer");
      const roundsAfter = await continuationRounds(host, root);
      const shownAt = totals.slice(0, steps.length).map((_, i) => i + 1).filter(k => showsTokens(final.shownTokens, prefix(k)));
      await save("6-cap", {
        started: oneLine(started), endNotice: oneLine(endNotice.text), used, limit, counted, final, finalText: oneLine(finalText, 700), rounds, roundsAfter, wakes, shownAt,
        noticeTurn: { seq: noticeTurn.seq, lastText: oneLine(noticeTurn.lastText, 200), reportedUsage: noticeTurn.reportedUsage },
        catalogLimit: catalog?.limit, reported, totals, stepTotals, graderRequests: gradedBefore, afterEnd: afterEnd.map(n => oneLine(n.text, 200)),
        endNoticeAt: endScan.endAt, noteCounts: endScan.counts,
        workerRequests: primaries.map(r => ({ seq: r.seq, model: r.model, kind: r.kind, lastText: oneLine(r.lastText, 120) })),
      });

      // The provider's scripted usage is what the host reports per step, and what the goal counted.
      await must(host, root, reported.every(usage => usage !== undefined) && reported.length >= 4, `every worker turn must carry the scripted usage, and at least 4 turns were expected (3 to cross the cap, then the one the cap notice starts): ${JSON.stringify(reported)}`);
      await must(host, root, JSON.stringify(stepTotals) === JSON.stringify(totals), `the host's step.ended tokens ${JSON.stringify(stepTotals)} are not the provider's scripted totals ${JSON.stringify(totals)}`);
      // The stop: the cap notice names used and limit, used is the sum of the first `counted` reported usages, and it is at or over the cap.
      expect(limit, `the notice's limit: ${oneLine(endNotice.text)}`).toBe(MAX_GOAL_TOKENS);
      expect(used, `tokens used named by the notice: ${oneLine(endNotice.text)}`).toBeGreaterThanOrEqual(MAX_GOAL_TOKENS);
      await must(host, root, counted >= 3, `the notice's used tokens (${used}) are not the sum of the first k>=3 reported totals ${JSON.stringify(totals)} (prefix sums ${JSON.stringify(totals.map((_, i) => prefix(i + 1)))}): the goal counted something else than the host's step.ended usage`);
      // Not vacuous: the goal ran rounds and CONTINUED before the cap stopped it (the round before it was continued), and stopped at the cap, not at a stall.
      expect(rounds.length, `continuations posted before the stop: ${JSON.stringify(rounds)}`).toBeGreaterThanOrEqual(2);
      expect(rounds, "the continued rounds are 1..the goal's recorded rounds").toEqual(Array.from({ length: final.rounds }, (_, i) => i + 1));
      // The cap notice is posted with resume:false inside the idle hook and starts exactly ONE more worker turn: the last one, whose last
      // user text is the cap notice with the same numbers. Before it, the goal's own turns: the start prompt and one per continuation.
      const trace = await turnTrace(host, root);
      const ran = primaries.length;
      const own = ran - 1;
      const noticeTokens = totals.at(-1) ?? NaN;
      expect(primaries.filter(r => END_NOTICE_TEXT.test(r.lastText)).map(r => r.seq), `worker turns whose last user text is a goal end notice: exactly one, the turn the cap notice started (#${noticeTurn.seq})${trace}`).toEqual([noticeTurn.seq]);
      expect(primaries.at(-1)?.seq, `the turn the cap notice started is the last worker turn: nothing ran after it${trace}`).toBe(noticeTurn.seq);
      expect(noticeTurn.lastText, `the turn carries the cap notice the goal posted (${oneLine(endNotice.text, 200)})${trace}`).toContain(`token cap reached (${used}/${MAX_GOAL_TOKENS} tokens)`);
      expect(own, `the goal's own worker turns: one for the start and one per continuation (continued rounds ${JSON.stringify(rounds)}), then the notice's turn${trace}`).toBe(rounds.length + 1);
      // 3 own turns when every turn's usage reached the goal before the round that crosses the cap, 4 when the third's arrived after that
      // round's cap check (the real host's run); the notice's turn comes on top of them, never a second one.
      expect([3, 4], `the goal's own worker turns: ${own} of ${ran}${trace}`).toContain(own);
      // That turn runs past the cap: the goal's own turns had already reached it, so all of the notice turn's tokens (805k on the real
      // host's run) are spent past the cap.
      expect(noticeTurn.reportedUsage, `the notice's turn reports the scripted usage of worker turn ${ran}${trace}`).toEqual(scriptedUsage(ran));
      expect(prefix(own), `the tokens of the goal's own ${own} turns reach the cap (prefix sums ${JSON.stringify(totals.map((_, i) => prefix(i + 1)))})${trace}`).toBeGreaterThanOrEqual(MAX_GOAL_TOKENS);
      expect(prefix(ran) - MAX_GOAL_TOKENS, `the session's tokens past the cap (${prefix(ran)} over ${ran} turns) include the whole turn the cap notice started (${noticeTokens})${trace}`).toBeGreaterThanOrEqual(noticeTokens);
      // The status: blocked at the token cap, with the total of the counted turns (a turn that ended after the stop is not counted).
      expect(final.status, `the status shows the goal blocked: ${oneLine(finalText)}`).toBe("blocked");
      expect(final.reason, `the status reason: ${oneLine(finalText)}`).toBe(`token cap reached (${used}/${MAX_GOAL_TOKENS} tokens)`);
      expect(final.stalls, `the goal stopped at the cap, not at the stall cap: ${oneLine(finalText)}`).toBeLessThan(3);
      // The goal does not count the notice's turn: the status total is the sum of the first k turns, counted <= k <= own. All the goal's own
      // turns when the last one's usage reached the goal before the stop was stored (the real host's run: notice 2406006, status 3210k), all
      // but the last when it arrived after the stop (only an active goal counts). Never with the notice's turn, never a double count.
      expect(shownAt.length > 0 && shownAt.every(k => k >= counted && k <= own), `the status shows ${JSON.stringify(final.shownTokens)} tokens; the reported usage sums to ${JSON.stringify(totals.map((_, i) => prefix(i + 1)))} over ${ran} turns (turn ${ran} is the notice's; the notice named ${used} = the first ${counted}); expected the sum of the first ${counted}..${own} turns, matched ${JSON.stringify(shownAt)}: ${oneLine(finalText)}`).toBe(true);
      // Nothing continued after the stop: no continuation event after the notice, none later (also after the status answer), no grader call for
      // the capped round, and no second turn for the notice.
      expect(afterEnd.map(n => oneLine(n.text, 200)), "continuations posted after the cap notice").toEqual([]);
      expect(roundsAfter, "a continuation appeared after the goal was blocked").toEqual(rounds);
      expect(host.requestsOf(root).filter(r => r.kind === "primary" && END_NOTICE_TEXT.test(r.lastText)).map(r => r.seq), `the cap notice started one turn only, also after the status answer${await turnTrace(host, root)}`).toEqual([noticeTurn.seq]);
      expect(gradedBefore, "the capped round must not run the grader: one grader call per continued round").toBe(rounds.length);
      expect(host.provider.errors, "scripted provider errors").toEqual([]);
    } finally { await finish(host); }
  }, 900_000);
});
