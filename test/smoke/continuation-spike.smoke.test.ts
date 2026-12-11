/** Spike: can the PLUGIN continue a background child that already reported to its parent? (go / no-go for "the router continues a
 * held role child once after `NEED MORE: budget`".) A measurement, on a REAL OpenCode 2.x host.
 *
 *   RUN_OC_SMOKE_CONTINUATION_SPIKE=1 OPENCODE_V2_BIN=<abs path to opencode 2> \
 *     npx vitest run --config vitest.smoke.config.ts test/smoke/continuation-spike.smoke.test.ts [-t "<fragment>"]
 *
 * - Without RUN_OC_SMOKE_CONTINUATION_SPIKE=1 every test is skipped. Without OPENCODE_V2_BIN (absolute) the host harness refuses to boot.
 * - Every scenario starts its OWN isolated host (helpers/routing-host.ts: allow-listed environment, private HOME, scripted keyless
 *   provider, THIS checkout loaded as the router plugin, `enforcement.mode = off` and `routing.engine = shadow` as in cpx-host-contract)
 *   plus the continuation probe plugin below, and tears it down.
 * - Each scenario writes ONE evidence record to docs/qa/continuation/<scenario>.json (redacted: home path and user name; strings
 *   clipped at 600 characters), BEFORE it asserts anything. The only assertions are the ones that make the record trustworthy: the
 *   scenario really happened (the child reported R1 to an idle root; the plugin's call or the interrupt was made; for S-D the root and the
 *   child were both running when the interrupt came). What the host did with the continuation is RECORDED, never asserted.
 * - Scenarios (-t fragments): "S-A native" (plugin calls the native `subagent` tool, the product runner's call shape), "S-A2 runner"
 *   (the product's own `childRunner.run({ resumeSessionID })`, imported into the probe plugin), "S-B synthetic" (`session.synthetic`
 *   with `resume: true` posted to the child), "S-C idle-root" (interrupt of an idle root), "S-D active-root" (interrupt of an active
 *   root while a plugin-started continuation runs), "S-E held-role-budget" (the case the feature is for: an `explorer` role child under
 *   roles mode, enforcement enforced and `VERIFY: required`, whose result the router HOLDS, stops on its 3-call budget and answers
 *   `NEED MORE: budget`; the router's verdict reaches the root (the baseline), then the product's runner continues it with
 *   `internal: false`). S-E loads the roles lane's host options (test/smoke/roles.smoke.test.ts:134-155, 1018-1020) next to the probe.
 *
 * How the plugin makes a call OUTSIDE a hook callback: the probe plugin polls its own directory every 100 ms from a `setInterval`
 * created in `setup`; the test drops `cmd-<n>.json` there and the timer runs the call and appends `{ kind: "result" }` to `cont.jsonl`.
 * (The timer is created inside `setup`, so a host that propagates async context into timers would still hand it setup's context: not
 * determined by reading.) The probe also records every tool hook it receives and which plugin command was in flight at that moment.
 *
 * The scripted child answers R1 to its first provider request and R2 to every later one (a `replyRules` entry of the scripted provider,
 * so the continuation's prompt text does not matter). The root's second request after a report is answered CHILD_OK.
 */
import { afterAll, describe, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { historyHasEntry, lastAssistantReply, messageText, newestEntryId } from "../../src/compat/child-history";
import { runnerDescription } from "../../src/router/sessions";
import {
  ROOT, RoutingHost, arr, clip, decodeScriptsForEvidence, delay, evidenceHostVersion, jsonl, newReportsIn, obj, ref, reportBlocksIn, reportsIn, runScenario, scriptLine,
  stopAllHosts, str, waitFor,
  type HostOptions, type Obj, type Scenario, type ScriptStep, type WireRequest,
} from "./helpers/routing-host";

const RUN = process.env.RUN_OC_SMOKE_CONTINUATION_SPIKE === "1";
const d = RUN ? describe : describe.skip;
afterAll(async () => { await stopAllHosts(); }, 60_000);

/** Where the records go (the helper's default is docs/qa/cost-aware-routing/evidence-3.2/). */
const EVIDENCE = path.join(ROOT, "docs", "qa", "continuation");
/** A tier agent of the smoke preset (the router registers it; it carries its own model). */
const CHILD_AGENT = "fast";
const FIRST_REPLY = "R1";
const SECOND_REPLY = "R2";
/** The continuation prompt (exactly this text goes to the host; the scripted provider answers R2 whatever it says). */
const CONTINUE_PROMPT = "continue and finish";
/** Marks the root turn S-D holds in the provider so the root is ACTIVE when it is interrupted. */
const ROOT_HOLD_MARKER = "SD_ROOT_HOLD";

// ------------------------------------------------------------------------------- the probe plugin ----
/**
 * Native v2 plugin loaded after the router (HostOptions.extraPlugins). No backtick and no dollar-brace inside: it lives in a template
 * literal. Commands (`cmd-<n>.json`, written atomically by the test) run from the timer, never from a hook callback:
 *  - native-resume: the call `childRunner.run({ resumeSessionID })` makes (src/compat/v2-client.ts:251-340): `ctx.tool.list()` finds the
 *    native `subagent` tool; it is executed with { agent, description, prompt, model, sessionID: child, background: false } and a tool
 *    context rebuilt for the root from a REAL earlier `subagent` call of that root (session, agent, message id, call id; the router's
 *    `hookContext`, v2-hooks.ts:2070, does the same from a hook event). On a `running` answer it waits for the child with
 *    `ctx.session.wait` and reads `ctx.session.context` (v2-client.ts:402-412).
 *  - runner-resume: the product's own runner (`createV2Runtime(ctx).childRunner.run`, imported from this checkout) inside
 *    `withToolContext(context, ..., { retain: false })`, the way the router runs a context it rebuilt (v2-hooks.ts:2051).
 *  - synthetic: `ctx.session.synthetic({ sessionID: child, text, metadata, resume: true })`, the call of the goal loop (v2-hooks.ts:3283).
 */
const CONTINUATION_PROBE = `import {appendFileSync,readFileSync,readdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
const here=path.dirname(fileURLToPath(import.meta.url));
const NL=String.fromCharCode(10);
const out=path.join(here,'cont.jsonl');
const log=(x)=>appendFileSync(out,JSON.stringify({...x,__t:Date.now()})+NL);
const clone=(x)=>{if(x===undefined)return undefined;try{return JSON.parse(JSON.stringify(x));}catch(error){return {unclonable:String(error)};}};
const ser=(error)=>{try{return {string:String(error),name:error&&error.name,message:error&&error.message,props:JSON.parse(JSON.stringify(error,Object.getOwnPropertyNames(error).filter(k=>k!=='stack')))};}catch{return {string:String(error)};}};
export default {id:'continuation-probe',async setup(ctx){
 const captured=new Map();
 const active=new Set();
 let runtime;
 await ctx.tool.hook('execute.before',e=>{
  if(e.tool==='subagent')captured.set(e.sessionID,{agent:e.agent,messageID:e.messageID,id:e.id});
  log({kind:'hook',phase:'before',tool:e.tool,sessionID:e.sessionID,callID:e.id,agent:e.agent,during:[...active]});
 });
 await ctx.tool.hook('execute.after',e=>{
  log({kind:'hook',phase:'after',tool:e.tool,sessionID:e.sessionID,callID:e.id,agent:e.agent,status:e.status,during:[...active]});
 });
 const contextFor=(root)=>{
  const cap=captured.get(root);
  if(!cap)throw new Error('the probe saw no subagent call of '+root+': there is no real call context to rebuild');
  const controller=new AbortController();
  return {sessionID:root,agent:cap.agent,messageID:cap.messageID,id:cap.id,signal:controller.signal,progress:async(update)=>{log({kind:'progress',root,update:clone(update)});}};
 };
 const handlers={
  async 'native-resume'(c){
   const context=contextFor(c.root);
   const started=Date.now();
   const native=(await ctx.tool.list()).find(t=>t.id==='subagent');
   if(!native)throw new Error('the host has no native subagent tool');
   const info=await ctx.session.get({sessionID:c.child});
   const input={agent:c.agent,description:c.description,prompt:c.prompt,...(c.model?{model:c.model}:{}),sessionID:c.child,background:false};
   const res={parentCheck:{parentID:info&&info.parentID,isChildOfRoot:Boolean(info)&&info.parentID===c.root},input:clone(input)};
   let result;
   try{result=await native.execute(input,context);res.accepted=true;res.result=clone(result);}
   catch(error){res.accepted=false;res.error=ser(error);}
   res.executeReturnedAfterMs=Date.now()-started;
   const output=result&&result.output;
   if(res.accepted&&output&&output.status==='running'&&output.sessionID===c.child){
    const waited=Date.now();
    let timer;
    try{
     await Promise.race([ctx.session.wait({sessionID:c.child}),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('session.wait timed out after 90000 ms')),90000);})]);
     res.wait={ok:true};
    }catch(error){res.wait={ok:false,error:ser(error)};}
    finally{clearTimeout(timer);}
    res.wait.afterMs=Date.now()-waited;
    try{res.historyAfterWait=clone(await ctx.session.context({sessionID:c.child}));}catch(error){res.historyError=ser(error);}
   }
   return res;
  },
  async 'runner-resume'(c){
   const context=contextFor(c.root);
   const started=Date.now();
   const mod=await import(c.runnerModuleUrl);
   if(runtime===undefined)runtime=mod.createV2Runtime(ctx);
   const callbacks=[];
   const res={};
   try{
    const done=await runtime.withToolContext(context,()=>runtime.childRunner.run({
     parentSessionID:c.root,agent:c.agent,model:c.model,prompt:c.prompt,resumeSessionID:c.child,
     ...(c.internal===undefined?{}:{internal:c.internal}),
     onCreated:async(id)=>{callbacks.push({at:Date.now(),what:'onCreated',id});},
     onConfirmed:async(id)=>{callbacks.push({at:Date.now(),what:'onConfirmed',id});},
    }),{retain:false});
    res.accepted=true;res.result=clone(done);
   }catch(error){res.accepted=false;res.error=ser(error);}
   res.callbacks=callbacks;res.elapsedMs=Date.now()-started;
   return res;
  },
  async 'synthetic'(c){
   const input={sessionID:c.child,text:c.text,metadata:c.metadata,resume:true};
   const started=Date.now();
   const res={input:clone(input)};
   try{res.result=clone(await ctx.session.synthetic(input));res.accepted=true;}
   catch(error){res.accepted=false;res.error=ser(error);}
   res.elapsedMs=Date.now()-started;
   return res;
  },
 };
 const handled=new Set();
 const timer=setInterval(()=>{
  let names=[];
  try{names=readdirSync(here).filter(n=>/^cmd-[0-9]+[.]json$/.test(n)).sort();}
  catch(error){log({kind:'poll-error',error:ser(error)});return;}
  for(const name of names){
   if(handled.has(name))continue;
   handled.add(name);
   let c;
   try{c=JSON.parse(readFileSync(path.join(here,name),'utf8'));}
   catch(error){log({kind:'result',cmd:name,error:ser(error)});continue;}
   active.add(name);
   log({kind:'command',cmd:name,op:c.op});
   Promise.resolve()
    .then(()=>{const handler=handlers[c.op];if(!handler)throw new Error('unknown op '+c.op);return handler(c);})
    .then(value=>log({kind:'result',cmd:name,op:c.op,value}),error=>log({kind:'result',cmd:name,op:c.op,error:ser(error)}))
    .finally(()=>active.delete(name));
  }
 },100);
 if(typeof timer.unref==='function')timer.unref();
 log({kind:'ready'});
 return ()=>clearInterval(timer);
}};`;

/** The test's side of the probe plugin's command directory. */
class Channel {
  private sequence = 0;
  constructor(readonly dir: string) {}
  async write(): Promise<void> {
    await writeFile(path.join(this.dir, "package.json"), JSON.stringify({ name: "continuation-probe", type: "module", exports: { ".": "./server.mjs", "./server": "./server.mjs" } }));
    await writeFile(path.join(this.dir, "server.mjs"), CONTINUATION_PROBE);
  }
  /** Drops a command (write then rename: the plugin never reads a partial file); returns its name. */
  async send(command: Obj): Promise<string> {
    const name = `cmd-${++this.sequence}.json`;
    const temporary = path.join(this.dir, `${name}.tmp`);
    await writeFile(temporary, JSON.stringify(command));
    await rename(temporary, path.join(this.dir, name));
    return name;
  }
  lines(): Promise<Obj[]> { return jsonl<Obj>(path.join(this.dir, "cont.jsonl")); }
  /** The plugin's `result` line for a command; a timeout names the last lines the plugin logged. */
  async result(name: string, timeoutMs: number): Promise<Obj> {
    try {
      return await waitFor(`the probe plugin's answer to ${name}`, async () => (await this.lines()).find(l => l.kind === "result" && l.cmd === name), timeoutMs, 100);
    } catch (error) {
      const tail = (await this.lines()).slice(-6).map(l => JSON.stringify(clip(l, 300))).join(" | ");
      throw new Error(`${error instanceof Error ? error.message : String(error)}; the plugin's last lines: ${tail || "none (no line at all: the plugin never ran)"}`);
    }
  }
}

// ----------------------------------------------------------------------------------------- rig ----
interface Rig { host: RoutingHost; channel: Channel; timings: Record<string, number>; script: { holdSecondMs: number } }

/** One isolated host + probe plugin per scenario; the record is written by `runScenario` whatever happens (a failure adds the host's own snapshot). */
async function withRig(id: string, expectation: string, body: (rig: Rig, s: Scenario) => Promise<void>, hostExtra: Partial<HostOptions> = {}): Promise<void> {
  await runScenario(id, expectation, async s => {
    const timings: Record<string, number> = {};
    s.observed.timingsMs = timings;
    const pluginDir = await mkdtemp(path.join(tmpdir(), "omr-cont-probe-"));
    const channel = new Channel(pluginDir);
    let host: RoutingHost | undefined;
    const startedAt = Date.now();
    try {
      await channel.write();
      host = await RoutingHost.start(id.toLowerCase(), {
        routing: { engine: "shadow" }, overrides: { enforcement: { mode: "off" } }, extraPlugins: [pluginDir], ...hostExtra,
      });
      timings.hostBoot = Date.now() - startedAt;
      s.observed.hostVersion = evidenceHostVersion();
      await waitFor("the continuation probe plugin to log ready", async () => (await channel.lines()).find(l => l.kind === "ready"), 15_000, 100);
      await body({ host, channel, timings, script: { holdSecondMs: 0 } }, s);
    } catch (error) {
      if (host !== undefined) s.observed.failureSnapshot = decodeScriptsForEvidence(await host.failureSnapshot().catch((snapshotError: unknown) => ({ snapshotFailed: String(snapshotError) })));
      throw error;
    } finally {
      timings.scenarioTotal = Date.now() - startedAt;
      if (host !== undefined) {
        const teardown = await host.stop();
        s.observed.teardown = { hostPortClosed: teardown.hostPortClosed, providerStopped: teardown.providerStopped, rootRemoved: teardown.rootRemoved, method: teardown.method };
      }
      await rm(pluginDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch((error: unknown) => { s.notes.push(`the probe plugin directory was not removed: ${String(error)}`); });
    }
  }, EVIDENCE);
}

/** What a failing wait says it saw: the active set, the provider requests of each named session, the scripted provider's errors. */
function seenOf(host: RoutingHost, ids: Record<string, string>): () => Promise<string> {
  return async () => JSON.stringify({
    active: Object.keys(await host.client.session.active()),
    requests: Object.fromEntries(Object.entries(ids).map(([name, id]) => [name, host.requestsOf(id).map(r => `#${r.seq} ${r.agent ?? "?"} ${r.reply}${r.toolResult ? " (tool result)" : ""}`)])),
    providerErrors: host.provider.errors,
  });
}
async function needed<T>(label: string, probe: () => Promise<T | undefined> | T | undefined, timeoutMs: number, seen: () => Promise<string>): Promise<T> {
  try {
    return await waitFor(label, probe, timeoutMs, 200);
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}; seen: ${await seen()}`);
  }
}
const activeIDs = async (host: RoutingHost): Promise<string[]> => Object.keys(await host.client.session.active());
const isActive = async (host: RoutingHost, id: string): Promise<boolean> => Object.hasOwn(await host.client.session.active(), id);
/** The text blocks of one provider request (string contents and `text` / `content` strings of blocks). */
function textsOf(request: WireRequest): string[] {
  return request.messages.flatMap(m => (typeof m.content === "string" ? [m.content] : arr(m.content).map(obj).map(b => str(b.text) ?? str(b.content) ?? "")));
}
const carriesReply = (request: WireRequest, reply: string): boolean => textsOf(request).some(t => new RegExp(`(^|[\\s>])${reply}([\\s<]|$)`).test(t));
const summarize = (history: readonly unknown[]): Obj[] => history.map(m => {
  const entry = obj(m);
  // A role child's first prompt carries a base64 script (with absolute paths): decoded (and redacted) before it is clipped.
  return { id: entry.id, type: entry.type, finish: entry.finish, outcome: entry.outcome, text: clip(decodeScriptsForEvidence(messageText(m)), 200) };
});

/** Events of the named sessions since `since` (epoch ms the probe received them), oldest first, times relative to `since`. */
async function eventTrail(host: RoutingHost, ids: Record<string, string>, since: number): Promise<Obj[]> {
  const trail: Obj[] = [];
  for (const e of await host.events()) {
    if ((e.__t ?? 0) < since || !e.type.startsWith("session.")) continue;
    const sessionID = str(obj(e.data).sessionID);
    const who = Object.entries(ids).find(([, id]) => id === sessionID)?.[0];
    if (who === undefined) continue;
    trail.push({
      t: (e.__t ?? 0) - since, session: who, type: e.type,
      ...(/execution|fail|interrupt|inbox|synthetic|idle|retry|step\.ended/.test(e.type) ? { data: clip(e.data, 400) } : {}),
    });
  }
  return trail;
}

// ------------------------------------------------------------------ step 1 of every scenario ----
interface Prepared {
  root: string; child: string; agent: string;
  /** `provider/model#variant` and the structured form of the child's own model, as the host stores them. */
  model: string | undefined; modelObject: { providerID: string; modelID: string; variant?: string } | undefined;
  /** The child's newest history entry before the continuation (what the runner reads as its marker). */
  marker: string | undefined;
  rootRequests: number; childRequests: number; knownReports: string[];
}

/**
 * The same setup for every scenario: a root dispatches the child (answers R1); wait until the child's report reached the root, the root
 * answered it and is idle, and the child is not running. Anything else is not the scenario: it throws, saying what was seen.
 */
async function reportedChild(rig: Rig, s: Scenario): Promise<Prepared> {
  const { host } = rig;
  host.awaitBackgroundChildren = true;
  const root = await host.newRoot("continuation spike root");
  // The scripted child: first provider request R1, every later one R2 (held `holdSecondMs` when S-D asks). The root and graders are left alone.
  host.provider.replyRules.push(request => {
    if (request.session === undefined || request.session === root || request.agent !== CHILD_AGENT) return undefined;
    const nth = host.requestsOf(request.session).filter(r => r.agent === CHILD_AGENT).length; // this request is already counted
    const text = nth <= 1 ? FIRST_REPLY : SECOND_REPLY;
    return nth >= 2 && rig.script.holdSecondMs > 0 ? { text, hold: delay(rig.script.holdSecondMs) } : { text };
  });
  const started = Date.now();
  const call = await host.dispatch(root, { agent: CHILD_AGENT, description: "Continuation spike child", prompt: "Continuation spike child: answer R1.", background: false });
  const child = call.childID;
  const output = obj(obj(call.after.result).output);
  s.observed.firstDispatch = { callID: call.callID, status: call.after.status, output: clip(output), child };
  const ids = { root, child };
  if (output.status !== "running") throw new Error(`the first dispatch was not answered with a running acknowledgement (status ${JSON.stringify(output.status)}): this scenario needs a host that backgrounds every child; seen: ${await seenOf(host, ids)()}`);
  await needed(`a root provider request carrying the report of ${child}`, () => (host.requestsOf(root).some(r => reportsIn([r], child).length > 0) ? true : undefined), 60_000, seenOf(host, ids));
  await host.settle(root);
  await delay(1_000); // a wake turn that starts just after the report must be seen as active below
  await host.settle(root);
  rig.timings.firstDispatchToReportedAndIdle = Date.now() - started;
  const reports = host.reportsAbout(root, child);
  const info = await host.client.session.get({ sessionID: child });
  const active = await activeIDs(host);
  const history = await host.client.session.context({ sessionID: child });
  const prepared: Prepared = {
    root, child, agent: str(info.agent) ?? CHILD_AGENT,
    model: info.model === undefined ? undefined : ref(info.model),
    modelObject: info.model === undefined ? undefined : { providerID: info.model.providerID, modelID: info.model.id, ...(info.model.variant === undefined ? {} : { variant: info.model.variant }) },
    marker: newestEntryId(history), rootRequests: host.requestsOf(root).length, childRequests: host.requestsOf(child).length,
    knownReports: reportBlocksIn(host.requestsOf(root), child),
  };
  s.observed.beforeContinuation = {
    root, child, childAgent: prepared.agent, childModel: prepared.model, active, reportsInRoot: reports.map(r => clip(r, 600)),
    childHistory: summarize(history), markerBefore: prepared.marker, childRequests: prepared.childRequests, rootRequests: prepared.rootRequests,
    rootHistoryTypes: (await host.client.session.context({ sessionID: root })).map(m => str(obj(m).type)),
  };
  if (reports.length === 0) throw new Error(`the child's report never reached the root; seen: ${await seenOf(host, ids)()}`);
  if (active.includes(root) || active.includes(child)) throw new Error(`the root or the child was still running after the report (active: ${JSON.stringify(active)}); seen: ${await seenOf(host, ids)()}`);
  const childReplied = host.requestsOf(child).some(r => r.agent === CHILD_AGENT && r.reply === "text");
  if (!childReplied) throw new Error(`the child never made a scripted text request of its own; seen: ${await seenOf(host, ids)()}`);
  return prepared;
}

// ----------------------------------------------------------------- what a continuation did ----
interface Before { issuedAt: number; routerRows: number; routerWarnings: number }
async function beforeCall(host: RoutingHost): Promise<Before> {
  return { issuedAt: Date.now(), routerRows: (await host.logRows()).length, routerWarnings: host.routerLogLines().length };
}

/** Everything the continuation left, read from the host and the probe (no waiting here). `prompt` is the text the continuation carried. */
async function collect(rig: Rig, p: Prepared, before: Before, commandName: string, prompt: string): Promise<Obj> {
  const { host } = rig;
  const ids = { root: p.root, child: p.child };
  const history = await host.client.session.context({ sessionID: p.child });
  const childNow = await host.client.session.get({ sessionID: p.child });
  const rootNow = await host.client.session.get({ sessionID: p.root });
  const strict = p.marker === undefined ? undefined : lastAssistantReply(history, { final: true, after: { id: p.marker, prompt } });
  const newest = lastAssistantReply(history, { final: true });
  const childRequests = host.requestsOf(p.child).slice(p.childRequests).map(r => ({
    seq: r.seq, kind: r.kind, agent: r.agent, catalogModel: r.catalogModel, reply: r.reply, messages: r.messages.length, lastText: clip(decodeScriptsForEvidence(r.lastText), 200),
  }));
  const rootRequests = host.requestsOf(p.root).slice(p.rootRequests).map(r => ({
    seq: r.seq, kind: r.kind, reply: r.reply, toolResult: r.toolResult, messages: r.messages.length, lastText: clip(r.lastText, 300),
    carriesSecondReply: carriesReply(r, SECOND_REPLY), carriesAReportOfTheChild: reportsIn([r], p.child).length > 0,
  }));
  const newReports = newReportsIn(host.requestsOf(p.root), p.child, p.knownReports).map(text => clip(text, 800));
  const hostHooks = (await host.hooks()).filter(h => h.__t >= before.issuedAt).map(h => ({
    t: h.__t - before.issuedAt, phase: h.hook, tool: h.tool, session: h.sessionID === p.root ? "root" : h.sessionID === p.child ? "child" : h.sessionID, callID: h.callID, status: h.status,
  }));
  const pluginHooks = (await rig.channel.lines()).filter(l => l.kind === "hook" && Number(l.__t) >= before.issuedAt).map(l => ({
    t: Number(l.__t) - before.issuedAt, phase: l.phase, tool: l.tool, session: l.sessionID === p.root ? "root" : l.sessionID === p.child ? "child" : l.sessionID, callID: l.callID, status: l.status, duringCommands: l.during,
  }));
  return {
    childRequestsAfterContinuation: childRequests,
    childHistoryAfter: summarize(history),
    childAnswerAfterMarker: { markerStillInHistory: p.marker === undefined ? undefined : historyHasEntry(history, p.marker), answerToThisRunsPrompt: strict ?? null, newestTurnAnswer: newest ?? null },
    root: { requestsAfterContinuation: rootRequests, newReportsAboutTheChild: newReports, activeNow: await isActive(host, p.root) },
    childActiveNow: await isActive(host, p.child),
    toolHooks: {
      hostProbeSinceCall: hostHooks, continuationProbeSinceCall: pluginHooks,
      firedWhileThePluginCallWasInFlight: pluginHooks.filter(h => Array.isArray(h.duringCommands) && h.duringCommands.includes(commandName)),
    },
    events: await eventTrail(host, ids, before.issuedAt),
    sessions: {
      childNow: { agent: childNow.agent, outcome: childNow.outcome },
      rootNow: { outcome: rootNow.outcome },
    },
    hostErrors: host.errorLines(), providerErrors: host.provider.errors,
  };
}

/** Waits (never fails) for the continuation to run its course, then collects. */
async function observeContinuation(rig: Rig, p: Prepared, before: Before, commandName: string, prompt: string, requestWaitMs: number): Promise<Obj> {
  const { host } = rig;
  const requestSeen = await waitFor("a new provider request of the child", () => (host.requestsOf(p.child).length > p.childRequests ? true : undefined), requestWaitMs, 250).then(() => true, () => false);
  const childQuiet = await waitFor("the child to leave the active set", async () => ((await isActive(host, p.child)) ? undefined : true), 90_000, 250).then(() => true, () => false);
  const rootWoke = await waitFor("a new provider request of the root", () => (host.requestsOf(p.root).length > p.rootRequests ? true : undefined), 25_000, 250).then(() => true, () => false);
  const rootSettled = await host.settle(p.root).then(() => ({ ok: true }), (error: unknown) => ({ ok: false, error: String(error) }));
  return { waited: { childMadeANewProviderRequest: requestSeen, childLeftTheActiveSet: childQuiet, rootMadeANewProviderRequest: rootWoke, rootSettled }, ...(await collect(rig, p, before, commandName, prompt)) };
}

/** The router's footprint of a call (whether its execute.before saw it): decision rows written, router warnings. Waits up to 35 s for a row (the store flushes at most every 30 s). */
async function routerFootprint(host: RoutingHost, before: Before): Promise<Obj> {
  const grew = await waitFor("a router decision row", async () => ((await host.logRows()).length > before.routerRows ? true : undefined), 35_000, 500).then(() => true, () => false);
  const rows = (await host.logRows()).slice(before.routerRows).map(row => {
    const r = obj(row);
    return { kind: r.kind, ts: r.ts, sessionID: r.sessionID, childSessionID: r.childSessionID, reason: r.reason, role: r.role, tier: r.tier, resume: r.resume };
  });
  return { decisionRowsBefore: before.routerRows, decisionRowsGrewWithin35s: grew, newRows: rows, routerWarningLines: host.routerLogLines().slice(before.routerWarnings) };
}

// ------------------------------------------------------------- S-A, S-A2, S-B: one continuation ----
type Op = "native-resume" | "runner-resume" | "synthetic";
async function continuationScenario(id: string, expectation: string, op: Op): Promise<void> {
  await withRig(id, expectation, async (rig, s) => {
    const { host } = rig;
    const p = await reportedChild(rig, s);
    const before = await beforeCall(host);
    const command: Obj = op === "synthetic"
      ? { op, child: p.child, text: CONTINUE_PROMPT, metadata: { source: "continuation-spike" } }
      : {
        op, root: p.root, child: p.child, agent: p.agent, prompt: CONTINUE_PROMPT, description: runnerDescription(p.agent),
        ...(op === "native-resume" ? (p.model === undefined ? {} : { model: p.model }) : { model: p.modelObject, runnerModuleUrl: pathToFileURL(path.join(ROOT, "src", "compat", "v2-client.ts")).href }),
      };
    s.observed.call = {
      op, how: op === "native-resume" ? "ctx.tool.list() -> subagent.execute({ agent, description, prompt, model, sessionID: child, background: false }, rebuilt root context) [src/compat/v2-client.ts:251-340]"
        : op === "runner-resume" ? "createV2Runtime(ctx).childRunner.run({ resumeSessionID: child, ... }) inside withToolContext(rebuilt root context, { retain: false }) [src/compat/v2-client.ts:224-449, src/compat/v2-hooks.ts:2051]"
          : "ctx.session.synthetic({ sessionID: child, text, metadata, resume: true }) [src/compat/v2-hooks.ts:3283, src/goal/loop.ts:259]",
      command: { ...command, runnerModuleUrl: command.runnerModuleUrl === undefined ? undefined : "<this checkout>/src/compat/v2-client.ts" },
    };
    const name = await rig.channel.send(command);
    const answer = await rig.channel.result(name, 150_000);
    rig.timings.commandIssuedToPluginAnswer = Date.now() - before.issuedAt;
    s.observed.pluginAnswer = { cmd: answer.cmd, op: answer.op, handlerError: answer.error, value: answer.value };
    if (answer.error !== undefined) throw new Error(`the probe plugin could not make the call at all (not a host answer): ${JSON.stringify(clip(answer.error, 600))}`);
    const value = obj(answer.value);
    const readByRunner = op === "native-resume" && Array.isArray(value.historyAfterWait) && p.marker !== undefined
      ? lastAssistantReply(value.historyAfterWait, { final: true, after: { id: p.marker, prompt: CONTINUE_PROMPT } }) ?? null
      : undefined;
    const observed = await observeContinuation(rig, p, before, name, CONTINUE_PROMPT, op === "synthetic" ? 30_000 : 20_000);
    s.observed.afterContinuation = { ...observed, readRightAfterTheRunnersWait: readByRunner, pluginAnswerWasAccepted: value.accepted };
    if (op !== "synthetic") s.observed.routerFootprint = await routerFootprint(host, before);
    rig.timings.callToEndOfObservation = Date.now() - before.issuedAt;
    s.verdict(true, `the child had reported ${FIRST_REPLY} to an idle root; the plugin made the ${op} call and the host answered (accepted=${String(value.accepted)}); the record holds what followed`);
  });
}

// ------------------------------------------------------------------------ S-E: a held role child ----
const ROLE_AGENT = "explorer";
/** In the child's first answer only; the root must not see it before the router's verdict (the child's result is held). */
const PARTIAL_MARK = "S-E-PARTIAL";
/** In the child's answer to the continuation only. */
const DONE_MARK = "S-E-CONTINUED";
const BUDGET_FINAL = `NEED MORE: budget\n${PARTIAL_MARK} read e0.txt to e2.txt; e3.txt and e4.txt remain`;
const CONTINUED_FINAL = `DONE: ${DONE_MARK} nothing left to read`;

/**
 * The repository the roles lane gives its project (test/smoke/roles.smoke.test.ts:75-121, `makeWorld`), without the worktrees: a git
 * repository with e0.txt..e7.txt, built BEFORE the host starts (the router lists worktrees when it registers the role agents).
 */
async function makeRoleWorld(root: string, project: string): Promise<void> {
  const emptyConfig = path.join(root, "empty.gitconfig");
  await writeFile(emptyConfig, "");
  const env = { ...process.env, GIT_CONFIG_GLOBAL: emptyConfig, GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]) => execFileSync("git", [
    "-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", "-c", "core.hooksPath=", "-c", "commit.gpgsign=false", ...args,
  ], { cwd: project, encoding: "utf8", windowsHide: true, env });
  git("init", "-q", "-b", "main");
  await writeFile(path.join(project, "m.txt"), "main\n");
  await writeFile(path.join(project, "parser.ts"), "export function parse(text: string): string[] {\n  return text.split(' ');\n}\n");
  for (let i = 0; i < 8; i++) await writeFile(path.join(project, `e${i}.txt`), "main\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
}

/** One thing the root's provider requests carried about the child (or from the router), the first time it appeared. */
interface ChildBlock { seq: number; reply: string; toolResult: boolean; kinds: string[]; verdict: string | undefined; full: string }
/** Every text of a provider request, tool-result contents included. */
function blockTexts(request: WireRequest): string[] {
  const texts: string[] = [];
  const add = (value: unknown): void => {
    if (typeof value === "string") { texts.push(value); return; }
    for (const part of arr(value).map(obj)) {
      if (typeof part.text === "string") texts.push(part.text);
      else if (part.content !== undefined) add(part.content);
    }
  };
  for (const message of request.messages) add(message.content);
  return texts;
}
function kindsOf(text: string): string[] {
  const kinds: string[] = [];
  if (/<subagent\b[^>]*state="held"/.test(text)) kinds.push("held-placeholder");
  if (/<router-verdict\b/.test(text)) kinds.push("router-verdict");
  if (/<background-result\b/.test(text) && !/<router-verdict\b/.test(text)) kinds.push("background-result");
  if (/\[router budget\]/.test(text)) kinds.push("budget-notice");
  if (/working in the background/.test(text)) kinds.push("running-acknowledgement");
  if (text.includes(PARTIAL_MARK)) kinds.push("carries-the-childs-first-answer");
  if (text.includes(DONE_MARK)) kinds.push("carries-the-continuation-answer");
  return kinds;
}
/** The root's requests in order; each text about the child (or a router line) once, at the first request that carried it. The router's per-turn `<router-state>` tail is left out. */
function blocksAbout(host: RoutingHost, root: string, child: string): ChildBlock[] {
  const seen = new Set<string>();
  const found: ChildBlock[] = [];
  for (const request of host.requestsOf(root)) {
    for (const text of blockTexts(request)) {
      if (text === "" || seen.has(text) || text.trimStart().startsWith("<router-state>")) continue;
      if (!text.includes(child) && !/\[router|<router-verdict|<background-result/.test(text)) continue;
      seen.add(text);
      found.push({ seq: request.seq, reply: request.reply, toolResult: request.toolResult, kinds: kindsOf(text), verdict: /<router-verdict\b[^>]*\bverdict="([^"]*)"/.exec(text)?.[1], full: text });
    }
  }
  return found;
}
/** A text as lines of at most 500 characters: the record's global 600-character clip then loses nothing. */
const verbatim = (text: string, max = 4_000): string[] => text.slice(0, max).split(/\r?\n/).flatMap(line => line.match(/.{1,500}/gs) ?? [""]);
const blockView = (b: ChildBlock): Obj => ({ seq: b.seq, rootReply: b.reply, afterAToolResult: b.toolResult, kinds: b.kinds, verdict: b.verdict, text: verbatim(b.full) });
const toolStatesOf = (history: readonly unknown[]): Obj[] => history.flatMap(m => arr(obj(m).content).map(obj)).filter(part => part.type === "tool").map(part => {
  const state = obj(part.state);
  return { tool: str(part.tool) ?? str(part.name), status: state.status, errorType: obj(state.error).type, errorMessage: clip(obj(state.error).message, 300) };
});

// ------------------------------------------------------------------------------- the scenarios ----
d("continuation spike: can the plugin continue a background child that already reported? (OpenCode 2.x real host)", () => {
  it("S-A native: the plugin calls the native subagent tool with sessionID=child, like the product runner (record only)", async () => {
    await continuationScenario(
      "S-A-native-resume",
      "RECORD (no hypothesis asserted): after a background child reported R1 to its idle root, a call of the host's native `subagent` tool made by the PLUGIN from a timer, with sessionID=child, the child's agent and model and a tool context rebuilt for the root, is accepted or refused; whether the child makes a new provider request (R2) and ends; whether R2 is readable after the history marker; whether a second report reaches the root and starts a root turn; whether any plugin tool hook fires for the plugin's own call.",
      "native-resume",
    );
  }, 450_000);

  it("S-A2 runner: the product's own childRunner.run({ resumeSessionID }) imported into the probe plugin (record only)", async () => {
    await continuationScenario(
      "S-A2-runner-resume",
      "RECORD (no hypothesis asserted): the same situation as S-A, but the call is the product's own runner (createV2Runtime(ctx).childRunner.run with resumeSessionID, inside withToolContext of a rebuilt root context, retain false): does it return R2 as the child's text, or which error does it raise; the same observations as S-A.",
      "runner-resume",
    );
  }, 450_000);

  it("S-B synthetic: the plugin posts session.synthetic({ sessionID: child, resume: true }) to the child (record only)", async () => {
    await continuationScenario(
      "S-B-synthetic-resume",
      "RECORD (no hypothesis asserted): after a background child reported R1 to its idle root, `ctx.session.synthetic({ sessionID: child, text, metadata, resume: true })` posted to the CHILD is accepted or refused; whether it wakes the child (a new provider request, R2); the child's execution events; whether a second report reaches the root and starts a root turn.",
      "synthetic",
    );
  }, 450_000);

  it("S-C idle-root: interrupt of an idle root whose child has reported (record only)", async () => {
    await withRig("S-C-interrupt-idle-root", "RECORD (no hypothesis asserted): with the root idle and the child's report delivered, session.interrupt({ sessionID: root }) is answered how, and which session / execution events follow for the root and for the child.", async (rig, s) => {
      const { host } = rig;
      const p = await reportedChild(rig, s);
      const ids = { root: p.root, child: p.child };
      const since = Date.now();
      const activeBefore = await activeIDs(host);
      let answer: unknown;
      let failure: string | undefined;
      try { answer = await host.client.session.interrupt({ sessionID: p.root }); } catch (error) { failure = String(error); }
      rig.timings.interruptAnswered = Date.now() - since;
      await delay(3_000);
      const trail = await eventTrail(host, ids, since);
      s.observed.interrupt = {
        api: "host.client.session.interrupt({ sessionID: root }) (the product's ctx.session.interrupt reaches the same host call: cpx-host-contract O6b)",
        activeBefore, answer: clip(answer, 500), error: failure, activeAfter: await activeIDs(host),
        events: trail, rootNow: (await host.client.session.get({ sessionID: p.root })).outcome, childNow: (await host.client.session.get({ sessionID: p.child })).outcome,
        rootRequestsSince: host.requestsOf(p.root).length - p.rootRequests, childRequestsSince: host.requestsOf(p.child).length - p.childRequests,
        hostErrors: host.errorLines(), providerErrors: host.provider.errors,
      };
      s.verdict(true, `the child had reported to an idle root (active before: ${JSON.stringify(activeBefore)}); the interrupt was made and ${failure === undefined ? "answered" : "failed"}; the record holds the events`);
    });
  }, 300_000);

  it("S-D active-root: interrupt of an ACTIVE root while a plugin-started continuation of the child runs (record only)", async () => {
    await withRig("S-D-interrupt-active-root", "RECORD (no hypothesis asserted): a plugin-started continuation of a reported child runs (its second reply is delayed); a root turn is started (its request is held); the root is interrupted while the child still runs: does the child's run survive, which events follow, which event names the interrupt, how does the plugin's own call end.", async (rig, s) => {
      const { host } = rig;
      const holdMs = 25_000;
      const p = await reportedChild(rig, s);
      const ids = { root: p.root, child: p.child };
      rig.script.holdSecondMs = holdMs;
      host.provider.holdMarked(ROOT_HOLD_MARKER, holdMs);
      const before = await beforeCall(host);
      const name = await rig.channel.send({
        op: "native-resume", root: p.root, child: p.child, agent: p.agent, prompt: CONTINUE_PROMPT, description: runnerDescription(p.agent),
        ...(p.model === undefined ? {} : { model: p.model }),
      });
      await needed("the child's second provider request (held)", () => (host.requestsOf(p.child).length > p.childRequests ? true : undefined), 60_000, seenOf(host, ids));
      const childRunningBefore = await isActive(host, p.child);
      const rootRequestsBefore = host.requestsOf(p.root).length;
      await host.client.session.prompt({ sessionID: p.root, text: `${ROOT_HOLD_MARKER} keep the root busy` });
      await needed("the root's held provider request", () => (host.requestsOf(p.root).length > rootRequestsBefore ? true : undefined), 30_000, seenOf(host, ids));
      const activeAtInterrupt = await activeIDs(host);
      const interruptedAt = Date.now();
      let answer: unknown;
      let failure: string | undefined;
      try { answer = await host.client.session.interrupt({ sessionID: p.root }); } catch (error) { failure = String(error); }
      rig.timings.interruptAnswered = Date.now() - interruptedAt;
      s.observed.interrupt = {
        api: "host.client.session.interrupt({ sessionID: root })", childRunningBefore, activeAtInterrupt, answer: clip(answer, 500), error: failure,
        msAfterTheContinuationWasIssued: interruptedAt - before.issuedAt, childSecondReplyHeldMs: holdMs,
      };
      // Does the child survive? Sample the active set until the child leaves it (bounded).
      const samples: Obj[] = [];
      const deadline = Date.now() + 45_000;
      for (;;) {
        const active = await host.client.session.active();
        const elapsed = Date.now() - interruptedAt;
        samples.push({ t: elapsed, rootActive: Object.hasOwn(active, p.root), childActive: Object.hasOwn(active, p.child) });
        if ((!Object.hasOwn(active, p.child) && elapsed > 2_000) || Date.now() > deadline) break;
        await delay(1_000);
      }
      s.observed.activeSamples = samples;
      const answered = await rig.channel.result(name, 60_000).then(line => ({ cmd: line.cmd, error: line.error, value: line.value }), (error: unknown) => ({ notAnsweredWithin60s: String(error) }));
      const observed = await collect(rig, p, before, name, CONTINUE_PROMPT);
      s.observed.afterInterrupt = { ...observed, pluginCallEnded: answered };
      rig.timings.callToEndOfObservation = Date.now() - before.issuedAt;
      const rootWasActive = activeAtInterrupt.includes(p.root);
      const childWasActive = activeAtInterrupt.includes(p.child);
      if (!rootWasActive || !childWasActive) throw new Error(`the scenario did not happen as designed: at the interrupt the root was ${rootWasActive ? "" : "NOT "}active and the child was ${childWasActive ? "" : "NOT "}active (active: ${JSON.stringify(activeAtInterrupt)}); seen: ${await seenOf(host, ids)()}`);
      s.verdict(true, `root and child were both running when the root was interrupted (the interrupt ${failure === undefined ? "was answered" : "failed"}); the record holds the samples and events`);
    });
  }, 450_000);

  it("S-E held-role-budget: a held explorer child stops on its budget (NEED MORE: budget), the router's verdict reaches the root, then the product's runner continues it with internal false (record only)", async () => {
    await withRig(
      "S-E-held-role-budget",
      "RECORD (no hypothesis asserted): under roles mode with enforcement enforced, an explorer role child dispatched with VERIFY: required and a 3-call budget attempts 5 reads and answers NEED MORE: budget; the router holds its result and the root gets the placeholder, then the router's verdict and the budget notice (BASELINE, as today). Then the plugin continues the same child with the product's runner (childRunner.run({ resumeSessionID, agent, model, internal: false })), the child answering DONE with no tool call: accepted or refused; the agent and model of the child's new provider request; the runner's result text; what the root receives about the child afterwards (a raw second report, the placeholder, the router's neutral runner line, a second verdict, an annotation) and which of it starts a root turn; router log lines, warnings and decision rows; tool hooks during the plugin's call.",
      async (rig, s) => {
        const { host } = rig;
        try {
          host.awaitBackgroundChildren = true;
          const root = await host.newRoot("S-E root", undefined, host.project, []);
          // The scripted answer to the continuation: a request of the role agent in a child session whose last user text is the continuation prompt.
          host.provider.replyRules.push(request => (
            request.session !== undefined && request.session !== root && request.agent === ROLE_AGENT && !request.toolResult && request.lastText.includes(CONTINUE_PROMPT)
              ? { text: CONTINUED_FINAL } : undefined));
          const reads: ScriptStep[] = ["e0.txt", "e1.txt", "e2.txt", "e3.txt", "e4.txt"].map(file => ({ tool: "read", input: { path: path.join(host.project, file) } }));
          // The dispatch text of the roles lane for a verified role dispatch (roles.smoke.test.ts:1041: route line, VERIFY: required, TASK, [acceptance] criteria),
          // with the budget script of the lane's budget case (1025-1026).
          const input: Obj = {
            agent: ROLE_AGENT, description: "S-E held role budget", background: false,
            prompt: [
              "[route class=search risk=low scope=single tier=fast]", "VERIFY: required", "TASK: read the five e files",
              scriptLine(reads, BUDGET_FINAL),
              "[acceptance]", "criteria: the reply says which e files were read", "[/acceptance]",
            ].join("\n"),
          };
          const startedAt = Date.now();
          const call = await host.dispatch(root, input);
          const child = call.childID;
          const ids = { root, child };
          const output = obj(obj(call.after.result).output);
          s.observed.dispatch = { callID: call.callID, parentToolStatus: call.after.status, parentToolError: clip(call.after.error, 600), parentToolOutput: clip(output, 600), hookInputAfterTheRouter: call.before.input, child };
          if (output.status !== "running") throw new Error(`the role dispatch was not answered with a running acknowledgement (status ${JSON.stringify(output.status)}; error ${JSON.stringify(clip(call.after.error, 400))}); seen: ${await seenOf(host, ids)()}`);
          await needed("a root provider request carrying the router's verdict about the child", () => (blocksAbout(host, root, child).some(b => b.kinds.includes("router-verdict")) ? true : undefined), 120_000, seenOf(host, ids));
          await host.settle(root);
          await delay(1_000);
          await host.settle(root);
          rig.timings.dispatchToVerdictAndIdle = Date.now() - startedAt;
          await waitFor("the budget signal row", async () => ((await host.decisionRows()).some(r => r.childSessionID === child && r.reason.startsWith("note:signal:budget:")) ? true : undefined), 40_000, 500).then(() => undefined, (error: unknown) => { s.notes.push(`no budget signal row within 40 s before the plugin call: ${String(error)}`); });

          // ---- BASELINE: what the router does today with that result (nothing of the plugin has happened yet) ----
          const info = await host.client.session.get({ sessionID: child });
          const history = await host.client.session.context({ sessionID: child });
          const baseline = blocksAbout(host, root, child);
          const firstAnswer = lastAssistantReply(history, { final: true });
          const rowsBaseline = (await host.decisionRows()).map(r => ({ decisionID: r.decisionID, reason: r.reason, role: r.role, tier: r.tier, binding: r.binding, resume: r.resume, childSessionID: r.childSessionID, signal: r.signal, detection: r.detection }));
          const evaluates = (await host.events()).filter(e => e.type === "probe.lifecycle" && e.point === "evaluate" && e.sessionID === child)
            .map(e => ({ action: e.action, resources: e.resources, effectIn: e.effectIn, effectOut: e.effectOut, messageIn: clip(e.messageIn, 300) }));
          s.observed.baseline = {
            childSession: { agent: info.agent, model: info.model === undefined ? undefined : ref(info.model), outcome: info.outcome, parentID: info.parentID },
            rootSawAboutTheChildInOrder: baseline.map(blockView),
            rootTurns: host.requestsOf(root).filter(r => r.kind === "primary").map(r => ({ seq: r.seq, reply: r.reply, afterAToolResult: r.toolResult, messages: r.messages.length })),
            childToolStates: toolStatesOf(history),
            childPermissionEvaluations: evaluates,
            childFirstAnswer: firstAnswer ?? null,
            childRequests: host.requestsOf(child).map(r => ({ seq: r.seq, kind: r.kind, agent: r.agent, catalogModel: r.catalogModel, reply: r.reply })),
            decisionRows: rowsBaseline,
            gradersThatReachedTheProvider: host.provider.graders,
            routerWarningLines: host.routerLogLines(), hostErrors: host.errorLines(), providerErrors: host.provider.errors,
            childHistory: summarize(history),
            activeNow: await activeIDs(host),
          };
          // The baseline must be the designed scenario, or the continuation measures nothing.
          const verdictBlock = baseline.find(b => b.kinds.includes("router-verdict"));
          const placeholder = baseline.find(b => b.kinds.includes("held-placeholder"));
          const rawBeforeVerdict = baseline.filter(b => verdictBlock !== undefined && b.seq < verdictBlock.seq && b.kinds.includes("carries-the-childs-first-answer"));
          const problems: string[] = [];
          if (info.agent !== ROLE_AGENT) problems.push(`the child's agent is ${JSON.stringify(info.agent)}, not the role agent ${ROLE_AGENT}`);
          if (placeholder === undefined) problems.push("the root never received the router's held placeholder for the child");
          if (verdictBlock === undefined) problems.push("the root never received the router's verdict");
          if (placeholder !== undefined && verdictBlock !== undefined && placeholder.seq > verdictBlock.seq) problems.push(`the placeholder (request #${placeholder.seq}) came after the verdict (#${verdictBlock.seq})`);
          if (rawBeforeVerdict.length > 0) problems.push(`the root received the child's own text before the verdict (request #${rawBeforeVerdict[0]!.seq})`);
          if (!(firstAnswer?.text ?? "").includes("NEED MORE: budget")) problems.push(`the child's first answer was not the budget claim (${JSON.stringify(clip(firstAnswer?.text, 200))})`);
          if (problems.length > 0) throw new Error(`the baseline is not the designed scenario: ${problems.join("; ")}; seen: ${await seenOf(host, ids)()}`);

          // ---- CONTINUATION through the product's runner, internal: false (S-A2 passed no `internal`: the runner then recorded the child as its own) ----
          const p: Prepared = {
            root, child, agent: str(info.agent) ?? ROLE_AGENT,
            model: info.model === undefined ? undefined : ref(info.model),
            modelObject: info.model === undefined ? undefined : { providerID: info.model.providerID, modelID: info.model.id, ...(info.model.variant === undefined ? {} : { variant: info.model.variant }) },
            marker: newestEntryId(history), rootRequests: host.requestsOf(root).length, childRequests: host.requestsOf(child).length,
            knownReports: reportBlocksIn(host.requestsOf(root), child),
          };
          const outputBefore = host.tail(100_000_000).length;
          const before = await beforeCall(host);
          const command: Obj = {
            op: "runner-resume", root, child, agent: p.agent, prompt: CONTINUE_PROMPT, model: p.modelObject, internal: false,
            runnerModuleUrl: pathToFileURL(path.join(ROOT, "src", "compat", "v2-client.ts")).href,
          };
          s.observed.call = {
            op: "runner-resume", internal: false,
            how: "createV2Runtime(ctx).childRunner.run({ resumeSessionID: child, agent, model, prompt, internal: false }) inside withToolContext(rebuilt root context, { retain: false }) [src/compat/v2-client.ts:224-449, src/compat/v2-hooks.ts:2051]",
            command: { ...command, runnerModuleUrl: "<this checkout>/src/compat/v2-client.ts" },
          };
          const name = await rig.channel.send(command);
          const answer = await rig.channel.result(name, 150_000);
          rig.timings.commandIssuedToPluginAnswer = Date.now() - before.issuedAt;
          s.observed.pluginAnswer = { cmd: answer.cmd, op: answer.op, handlerError: answer.error, value: answer.value };
          if (answer.error !== undefined) throw new Error(`the probe plugin could not make the call at all (not a host answer): ${JSON.stringify(clip(answer.error, 600))}`);
          const value = obj(answer.value);

          // ---- what followed ----
          const observed = await observeContinuation(rig, p, before, name, CONTINUE_PROMPT, 30_000);
          const after = blocksAbout(host, root, child);
          const known = new Set(baseline.map(b => b.full));
          const fresh = after.filter(b => !known.has(b.full));
          const newChildRequests = host.requestsOf(child).slice(p.childRequests);
          const childNow = await host.client.session.get({ sessionID: child });
          const rootNow = await host.client.session.get({ sessionID: root });
          s.observed.afterContinuation = {
            ...observed,
            pluginAnswerWasAccepted: value.accepted,
            runnerResult: value.result ?? null,
            childNewProviderRequests: newChildRequests.map(r => ({ seq: r.seq, kind: r.kind, agent: r.agent, catalogModel: r.catalogModel, reply: r.reply })),
            childStillTheRoleAgent: newChildRequests.length === 0 ? undefined : newChildRequests.every(r => r.agent === p.agent),
            childOnTheSameModel: newChildRequests.length === 0 ? undefined : newChildRequests.every(r => r.catalogModel === p.model),
            modelOfTheChildBefore: [...new Set(host.requestsOf(child).slice(0, p.childRequests).map(r => r.catalogModel))],
            newThingsTheRootReceivedAboutTheChild: fresh.map(blockView),
            rootTurnsAfterTheCall: host.requestsOf(root).slice(p.rootRequests).filter(r => r.kind === "primary").map(r => ({ seq: r.seq, reply: r.reply, afterAToolResult: r.toolResult, messages: r.messages.length })),
            finalState: {
              child: { agent: childNow.agent, model: childNow.model === undefined ? undefined : ref(childNow.model), outcome: childNow.outcome, active: await isActive(host, child), toolStates: toolStatesOf(await host.client.session.context({ sessionID: child })) },
              root: { outcome: rootNow.outcome, active: await isActive(host, root) },
            },
            hostLogLinesSinceTheCall: host.tail(100_000_000).slice(outputBefore).split(/\r?\n/).filter(line => /router|budget|verdict|held|complet|resume/i.test(line)).slice(0, 80).map(line => clip(line, 400)),
          };
          s.observed.routerFootprint = await routerFootprint(host, before);
          rig.timings.callToEndOfObservation = Date.now() - before.issuedAt;
          s.verdict(true, `a held explorer child stopped on its budget and the root got the placeholder and then the router's verdict (${verdictBlock!.verdict ?? "no verdict word"}); the plugin made the runner call and it ${value.accepted === true ? "was accepted" : "was refused or failed"}; the record holds the baseline and what followed`);
        } finally {
          // The child's prompt carries a base64 script with absolute paths: decode (and redact) it before the record's clip can cut it.
          for (const key of Object.keys(s.observed)) s.observed[key] = decodeScriptsForEvidence(s.observed[key]);
        }
      },
      {
        longPaths: true,
        prepare: async ({ root, project }) => { await makeRoleWorld(root, project); },
        routing: { engine: "enforce", delegation: "roles" },
        overrides: { roleAgents: { explorer: { budget: { fast: 3 } } }, enforcement: { mode: "enforced", verify: { minGraderTier: "heavy" } } },
        probe: { lifecycle: true },
      },
    );
  }, 450_000);
});
