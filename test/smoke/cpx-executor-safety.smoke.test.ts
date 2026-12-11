/**
 * Real-host smokes for three safety behaviours of the plan executor (2.15.2), each driven through a real `opencode serve`
 * with the scripted CPX front and a one-task `/plan run`:
 *
 *   npm run smoke:cpx:executor-safety                       (sets RUN_OC_SMOKE_CPX=1; needs git, node and OpenCode 2 on PATH)
 *   npm run smoke:cpx:executor-safety -- -t "never opened"  (one test; the -t fragments are listed in each test's name)
 *
 * 1. `.lfsconfig` includes are never opened (src/router/git-tools.ts lfsconfigEntries, win32 only: the observable is a named
 *    pipe the test serves; the credential leak it guards is Windows-specific).
 * 2. A task commit stores what the agent changed, not a line-ending rewrite (src/executor/git.ts lineEndingArgs, wired in
 *    src/executor/create.ts): `core.autocrlf=true` at USER level, not in the repository.
 * 3. Launch resets a new slot that an install left in the middle of a merge (src/executor/slots/pool.ts cleanAt, and the launch
 *    path in src/executor/runtime.ts), with a control that a clean install skips the reset.
 * 4. `router_plan action=gc` removes none of a RUNNING, idle plan's slots (src/executor/runtime.ts gc predicate), and, (win32 only: a
 *    process holds the slot's directory) finishes the removal of a slot that an abort's own collection began and could not complete
 *    (src/executor/slots/pool.ts retireSlot).
 * 5. `compile` with a structured `tasks` list uses the list and not the plan file, and refuses an invalid list whole
 *    (src/executor/compile/structured.ts); the call goes through the host's tool schema.
 * 6. `compile` refuses a prose plan of 21 id-less items with the grammar hint, and compiles the same file at 20 (src/executor/compile/index.ts).
 * 7. `status` without a plan id answers the session's own plan (awaiting approval, then running), and a second root session of the
 *    host gets E_LEDGER_NOT_FOUND for both (src/executor/runtime.ts status and planLine).
 *
 * Every wait fails fast, naming its cause: a paused or aborted plan, an open critical inbox item, an attempt that ended badly, a
 * scripted-provider error, a hook of the scripted child that threw (a precondition that did not hold), or no progress for
 * STALL_MS. On any failure a diagnostic dump (ledger, events, slot markers, scheduler rows, plan-tool results, front requests,
 * host log) is written to $OMR_CPX_PROBE_DIR or the real temp dir, and its path is in the error.
 */
import { execFile, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { CpxReply, CpxRequest } from "./helpers/cpx-scripted-provider";
import { RoutingHost, ROOT, arr, delay, obj, redact, stopAllHosts, str, waitFor, type HookRecord, type Obj } from "./helpers/routing-host";
import { createLedgerStore } from "../../src/executor/ledger";
import type { LedgerV1 } from "../../src/executor/types";
import { spawnSyncFailure } from "../helpers/spawn-failure";

const RUN = process.env.RUN_OC_SMOKE_CPX === "1";
const WIN = process.platform === "win32";
/** A driver wait that sees no ledger, provider-request, slot-marker or observation progress for this long fails. */
const STALL_MS = 45_000;
/** A command round trip (`/plan run`, `/plan approve`). */
const COMMAND_MS = 30_000;
/** From the approval to the task's integration, a bound for a run that keeps moving; a stalled one fails at STALL_MS. */
const RUN_MS = 300_000;
const TASK = "1.1.1";
const json = (value: unknown): string => JSON.stringify(value) ?? "";
const header = (request: CpxRequest, key: string): string | undefined => {
  const value = request.headers[key];
  return Array.isArray(value) ? value[0] : value;
};

/** The plan child's identity from its prompt (`[plan <id>:<task>#<attempt>] nonce=`), as the e2e smoke reads it. */
function planIdentity(request: CpxRequest): { id: string; attempt: number } | undefined {
  if (header(request, "x-proof-kind") !== "primary") return undefined;
  const match = /\[plan [a-z0-9-]+:([^\]\s]+)#(\d+)\] nonce=/.exec(json(request.body));
  return match ? { id: match[1]!, attempt: Number(match[2]) } : undefined;
}

/** A tool result of the request's history for the `write` the scripted child called last, if any. */
function writeOutcome(request: CpxRequest): { isError: boolean; text: string } | undefined {
  const blocks = arr(obj(request.body).messages).map(obj).flatMap(message => arr(message.content).map(obj));
  const use = blocks.filter(block => block.type === "tool_use" && block.name === "write").at(-1);
  const result = use === undefined ? undefined : blocks.find(block => block.type === "tool_result" && block.tool_use_id === use.id);
  return result === undefined ? undefined : { isError: result.is_error === true, text: json(result.content).slice(0, 600) };
}

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true, timeout: 30_000 });
  if (result.error || result.status !== 0) throw new Error(spawnSyncFailure(`git ${args.join(" ")}`, result));
  return result.stdout.trim();
}
function gitBytes(cwd: string, ...args: string[]): Buffer {
  const result = spawnSync("git", args, { cwd, windowsHide: true, timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.error?.message ?? ""} ${result.stderr.toString()}`);
  return result.stdout;
}

/** Every string of a tool record's result and error, newline-joined: the text the model read, without the JSON escaping a path gets in `planCommand`'s `text`. */
function plainText(hook: HookRecord): string {
  const out: string[] = [];
  const walk = (value: unknown): void => {
    if (typeof value === "string") out.push(value);
    else if (Array.isArray(value)) for (const item of value) walk(item);
    else if (value !== null && typeof value === "object") for (const item of Object.values(value)) walk(item);
  };
  walk(hook.result);
  walk(hook.error);
  return out.join("\n");
}

/** The slot marker the executor keeps under `.git/omr-executor/slots/<planId>/<slot>.json`; undefined once it is deleted. */
async function markerOf(project: string, planId: string, slot: string): Promise<Obj | undefined> {
  const text = await readFile(path.join(project, ".git", "omr-executor", "slots", planId, `${slot}.json`), "utf8").catch(() => undefined);
  if (text === undefined) return undefined;
  try { return obj(JSON.parse(text)); } catch (error) { return { unreadable: String(error) }; } // a marker caught mid-write
}

/** The directories `git worktree list` of the project names, as git spells them. */
function worktreeList(project: string): string[] {
  return git(project, "worktree", "list", "--porcelain").split(/\r?\n/).filter(line => line.startsWith("worktree ")).map(line => line.slice("worktree ".length));
}
function worktreeNames(project: string, directory: string): boolean {
  const key = (value: string): string => { const spelled = path.resolve(value).replaceAll("\\", "/").replace(/\/+$/, ""); return WIN ? spelled.toLowerCase() : spelled; };
  return worktreeList(project).some(listed => key(listed) === key(directory));
}

/** A process whose working directory is `cwd`: on Windows it keeps that directory from being removed until `release`. */
async function holdDirectory(cwd: string): Promise<{ readonly pid: number; release(): Promise<void> }> {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd, stdio: "ignore", windowsHide: true });
  await new Promise<void>((resolve, reject) => { child.once("spawn", () => resolve()); child.once("error", reject); });
  return {
    pid: child.pid ?? -1,
    async release() {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await waitFor(`the process holding ${cwd} to exit`, () => (child.exitCode !== null || child.signalCode !== null ? true : undefined), 10_000, 50);
    },
  };
}

// ------------------------------------------------------------------ the scenario and its driver ----
interface ChildStart {
  readonly taskId: string;
  readonly slotPath: string;
  /** When the child's first provider request arrived (epoch ms); the executor's launch work is complete before it. */
  readonly at: number;
  readonly ledger: LedgerV1;
}
interface Scenario {
  readonly label: string;
  /** Repository files (committed with `core.autocrlf=false` so a user-level setting cannot touch the fixture). */
  readonly files: Record<string, string>;
  /** The isolated HOME's `.gitconfig` (the user's global configuration). */
  readonly userGitConfig?: string;
  /** Merged over the executor configuration. */
  readonly executor?: Obj;
  /** After the fixture repository is committed (its `main` HEAD is the plan base) and before the host starts. */
  readonly setup?: (dirs: { root: string; project: string }) => Promise<void>;
  /** At the first plan-child request, before its first reply: record facts or throw on a precondition that does not hold. */
  readonly atChildStart?: (start: ChildStart) => Promise<void>;
  /** The child's scripted tool calls in order; after the last it answers `DONE:`. */
  readonly steps?: readonly ((start: ChildStart) => Promise<CpxReply> | CpxReply)[];
}

interface Run {
  readonly host: RoutingHost;
  readonly store: ReturnType<typeof createLedgerStore>;
  readonly project: string;
  planId: string | undefined;
  start: ChildStart | undefined;
  readonly notes: string[];
  /** The scripted orchestrator's session: the root `planCommand` speaks as unless it is given another. */
  readonly root: string;
  /** `/plan <text>` through the scripted orchestrator (or, with `sessionID`, another root session of the host); resolves with what the plan tool answered (refusals included). */
  planCommand(text: string, input: Obj, sessionID?: string): Promise<{ text: string; hook: HookRecord }>;
  /** Compile then approve; throws when either is refused. */
  begin(plan: string): Promise<LedgerV1>;
  until<T>(label: string, probe: () => Promise<T | undefined> | T | undefined, timeoutMs?: number, allowPaused?: boolean): Promise<T>;
  integrated(): Promise<LedgerV1>;
}

const scratchParents = new Set<string>();
afterAll(async () => {
  try { await stopAllHosts(); }
  finally { for (const directory of scratchParents) await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
}, 120_000);

const runID = randomUUID();
async function writeDump(label: string, value: unknown): Promise<string> {
  const directory = path.join(process.env.OMR_CPX_PROBE_DIR || process.env.OMR_SMOKE_REAL_TMPDIR || tmpdir(), "omr-cpx-executor-safety", runID);
  await mkdir(directory, { recursive: true });
  const file = path.join(directory, `${label.replace(/[^a-z0-9-]+/gi, "-")}.json`);
  await writeFile(file, `${json(redact(value))}\n`);
  return file;
}

/** What no wait can outlast. `allowPaused`: a scenario that expects the executor to refuse. */
function contradiction(ledger: LedgerV1, allowPaused: boolean): string | undefined {
  if (allowPaused) return undefined; // the scenario expects a refusal, which may pause or abort the plan
  if (ledger.status === "aborted") return "the plan was aborted";
  if (ledger.status === "paused") return "the plan is paused";
  const open = ledger.inbox.filter(item => item.answer === null && (item.kind === "breaker" || item.severity === "critical" || item.severity === "blocking"));
  if (open.length > 0) return `open inbox item: ${json(open)}`;
  const bad = Object.values(ledger.tasks).flatMap(task => task.attempts
    .filter(attempt => (attempt.outcome !== null && attempt.outcome !== "succeeded") || (attempt.verdict !== null && attempt.verdict !== "pass"))
    .map(attempt => `${task.id}#${attempt.n} outcome=${attempt.outcome} verdict=${attempt.verdict}`));
  return bad.length > 0 ? `a plan child ended badly: ${bad.join(", ")}` : undefined;
}

const clipped = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…[${text.length} chars]` : text);
/** Git-directory entries that mean an operation is in progress in a slot (src/executor/slots/pool.ts OPERATION_STATE_ENTRIES). */
const OPERATION_ENTRIES = ["MERGE_HEAD", "MERGE_MODE", "MERGE_MSG", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "rebase-merge", "rebase-apply", "sequencer"];

/**
 * What a failed wait prints about the plan, as cpx-e2e does: the unanswered and answered inbox items, the journal's status
 * changes (with their reason) and its last events, and every slot's marker with its HEAD, `git status` and any operation in
 * progress in its git directory. Never throws.
 */
async function planStateDetail(run: Pick<Run, "store" | "project" | "planId">): Promise<string> {
  const parts: string[] = [];
  try {
    if (run.planId === undefined) return "plan state: no plan id yet";
    const ledger = await run.store.read(run.planId);
    parts.push(`plan ${ledger.planId}: status=${ledger.status}, integration head ${ledger.integration.head}`);
    parts.push(`inbox (${ledger.inbox.length}): ${ledger.inbox.map(item => json({ id: item.id, kind: item.kind, severity: item.severity, taskId: item.taskId, answer: item.answer, text: clipped(item.text, 700) })).join("\n  ") || "none"}`);
    parts.push(`tasks: ${json(Object.values(ledger.tasks).map(task => ({ id: task.id, state: task.state, slot: task.slot, attempts: task.attempts.map(attempt => ({ n: attempt.n, outcome: attempt.outcome, verdict: attempt.verdict })) })))}`);
    try {
      const events = (await run.store.exportPlan(run.planId)).events;
      const changes = events.filter(event => event.type === "status-changed");
      parts.push(`status changes: ${changes.map(event => clipped(json(event), 400)).join("\n  ") || "none"}`);
      parts.push(`last events (${events.length} in all):\n  ${events.slice(-12).map(event => clipped(json(event), 400)).join("\n  ")}`);
    } catch (error) { parts.push(`events unavailable: ${String(error)}`); }
    const markers = path.join(run.project, ".git", "omr-executor", "slots", run.planId);
    for (const file of (await readdir(markers).catch(() => [] as string[])).filter(name => name.endsWith(".json"))) {
      const marker = obj(JSON.parse(await readFile(path.join(markers, file), "utf8").catch(() => "{}")));
      const slotPath = str(marker.path);
      const view: Obj = { slot: marker.slot, state: marker.state, owner: marker.owner, commit: marker.commit, managers: marker.managers };
      if (slotPath !== undefined && existsSync(slotPath)) {
        const read = (...args: string[]): string => {
          const result = spawnSync("git", args, { cwd: slotPath, encoding: "utf8", windowsHide: true, timeout: 15_000 });
          return result.error || result.status !== 0 ? `(git ${args[0]} failed: ${(result.stderr || result.error?.message || "").trim().slice(0, 200)})` : result.stdout.trim();
        };
        const gitdir = read("rev-parse", "--absolute-git-dir");
        view.head = read("rev-parse", "HEAD");
        view.status = read("status", "--porcelain", "--untracked-files=all");
        view.operationInProgress = OPERATION_ENTRIES.filter(entry => existsSync(path.join(gitdir, entry)));
      } else view.path = `${slotPath ?? "?"} (missing)`;
      parts.push(`slot: ${json(view)}`);
    }
  } catch (error) { parts.push(`plan state unavailable: ${String(error)}`); }
  return parts.join("\n");
}

/** Scheduler rows of the host's v2 observation files: `{family:"scheduler",action,state:{clockMs,detail}}` (src/executor/observations.ts). */
interface SchedulerRow { readonly action: string; readonly slot: string | null; readonly taskId: string | null; readonly clockMs: number | null; readonly detail: Obj }
async function schedulerRows(host: RoutingHost): Promise<SchedulerRow[]> {
  const rows: SchedulerRow[] = [];
  const files = (await readdir(host.observationDirectory).catch(() => [] as string[])).filter(file => file.endsWith(".jsonl")).sort();
  for (const file of files) {
    const text = await readFile(path.join(host.observationDirectory, file), "utf8").catch(() => "");
    for (const line of text.split(/\r?\n/)) {
      if (!line.includes('"scheduler"') || !line.includes('"slot-')) continue;
      try {
        const row = obj(JSON.parse(line));
        if (row.family !== "scheduler" || typeof row.action !== "string" || !row.action.startsWith("slot-")) continue;
        const state = obj(row.state);
        const detail = obj(state.detail);
        rows.push({ action: row.action, slot: str(detail.slot) ?? null, taskId: str(detail.taskId) ?? null, clockMs: typeof state.clockMs === "number" ? state.clockMs : null, detail });
      } catch { /* a line cut by a hard stop */ }
    }
  }
  return rows;
}

async function startHost(scenario: Scenario, repoRef: { head: string }): Promise<RoutingHost> {
  // Keep the host's own data below MAX_PATH, as the e2e smoke does.
  const parent = await mkdtemp(path.join(ROOT, ".cpx-smoke-"));
  scratchParents.add(parent);
  const keys = ["TEMP", "TMP", "TMPDIR"] as const;
  const saved = keys.map(key => [key, process.env[key]] as const);
  for (const key of keys) process.env[key] = parent;
  try {
    return await RoutingHost.start("x", {
      longPaths: true,
      v2Observations: true,
      provider: {},
      routing: directory => ({
        engine: "advise", delegation: "roles", repoParents: [directory],
        workRoots: [path.join(directory, "project"), path.join(directory, "slots", "**")],
        leases: { mode: "enforce", run: "refuse" },
        executor: { maxParallel: 1, slotsDir: path.join(directory, "slots"), approve: "ask", land: "manual", capacityCooldownMs: 10_000, wakeDebounceMs: 1_000, phaseSuite: "off", ...scenario.executor },
      }),
      prepare: async ({ root, project }) => {
        await mkdir(path.join(root, "slots"), { recursive: true });
        for (const [name, content] of Object.entries(scenario.files)) {
          await mkdir(path.dirname(path.join(project, name)), { recursive: true });
          await writeFile(path.join(project, name), content);
        }
        git(project, "init", "-q", "-b", "main");
        git(project, "config", "user.name", "CPX safety smoke");
        git(project, "config", "user.email", "cpx-safety@example.invalid");
        git(project, "-c", "core.autocrlf=false", "add", "--all");
        git(project, "-c", "core.autocrlf=false", "-c", "commit.gpgSign=false", "commit", "-q", "--no-verify", "-m", "fixture");
        repoRef.head = git(project, "rev-parse", "HEAD");
        if (scenario.userGitConfig !== undefined) await writeFile(path.join(root, "home", ".gitconfig"), scenario.userGitConfig);
        await scenario.setup?.({ root, project });
      },
    });
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** One real host and one scripted `/plan run`; on any failure the dump is written before the host is stopped. */
async function drive<T>(scenario: Scenario, body: (run: Run, repo: { head: string }) => Promise<T>): Promise<T> {
  const repo = { head: "" };
  const host = await startHost(scenario, repo);
  try {
    const front = host.front;
    if (front === undefined) throw new Error("the host has no scripted front");
    const store = createLedgerStore({ home: path.join(host.project, ".git", "omr-executor") });
    const notes: string[] = [];
    const note = (text: string): void => { notes.push(`+${Date.now() - startedAt} ms ${text}`); };
    const startedAt = Date.now();
    let hookFailure: Error | undefined;
    let progress = { key: "", at: Date.now() };
    const run: Run = {
      host, store, project: host.project, planId: undefined, start: undefined, notes,
      get root() { return root; },
      async planCommand(text, input, sessionID) {
        const action = String(input.action);
        const session = sessionID ?? root;
        const seen = new Set((await host.hooks()).filter(hook => hook.sessionID === session && hook.tool === "router_plan" && hook.hook === "after").map(hook => hook.callID));
        front.replyNext({ tool: "router_plan", input }, { when: request => header(request, "x-proof-session") === session && header(request, "x-proof-kind") === "primary" });
        note(`/plan ${action} sent`);
        await host.client.session.command({ sessionID: session, name: "plan", text });
        const hook = await waitFor(`router_plan ${action} result`, async () => {
          if (front.frontErrors.length || host.provider.errors.length) throw new Error(`/plan ${text}: the scripted provider failed: ${json([front.frontErrors, host.provider.errors])}`);
          return (await host.hooks()).find(h => h.sessionID === session && h.tool === "router_plan" && h.hook === "after" && !seen.has(h.callID));
        }, COMMAND_MS);
        await host.settle(session);
        note(`/plan ${action} answered`);
        return { text: json({ status: hook.status, result: hook.result, error: hook.error }), hook };
      },
      async begin(plan) {
        const compiled = await run.planCommand(`run "${plan}"`, { action: "compile", path: plan });
        if (/refused \(E_|\[router_plan\].* failed/.test(compiled.text)) throw new Error(`/plan run was refused: ${compiled.text.slice(0, 1_200)}`);
        const listed = await store.list();
        if (listed.length !== 1) throw new Error(`/plan run did not create exactly one ledger (${listed.length})`);
        run.planId = listed[0]!.planId;
        const approved = await run.planCommand(`approve ${run.planId}`, { action: "approve", planId: run.planId });
        if (/refused \(E_|\[router_plan\].* failed/.test(approved.text)) throw new Error(`/plan approve was refused: ${approved.text.slice(0, 1_200)}`);
        return store.read(run.planId);
      },
      async until(label, probe, timeoutMs = COMMAND_MS, allowPaused = false) {
        let checkedAt = 0;
        return waitFor(label, async () => {
          if (Date.now() - checkedAt >= 500) {
            checkedAt = Date.now();
            if (hookFailure !== undefined) throw hookFailure;
            if (front.frontErrors.length || host.provider.errors.length) throw new Error(`${label}: the scripted provider failed: ${json([front.frontErrors, host.provider.errors])}`);
            if (run.planId !== undefined) {
              const ledger = await store.read(run.planId).catch(() => undefined);
              if (ledger !== undefined) {
                const reason = contradiction(ledger, allowPaused);
                if (reason !== undefined) throw new Error(`${label}: ${reason} (ledger seq ${ledger.seq}, status ${ledger.status})\n${await planStateDetail(run)}`);
                const markers = await readdir(path.join(host.project, ".git", "omr-executor", "slots", run.planId)).catch(() => [] as string[]);
                const key = `${ledger.seq}|${front.requests.length}|${markers.join(",")}|${(await schedulerRows(host)).length}`;
                if (key !== progress.key) progress = { key, at: Date.now() };
                else if (Date.now() - progress.at > STALL_MS) throw new Error(`${label}: no ledger, provider, slot or observation progress for ${STALL_MS} ms (seq ${ledger.seq}, ${front.requests.length} provider requests)\n${await planStateDetail(run)}`);
              }
            }
          }
          return probe();
        }, timeoutMs, 100);
      },
      async integrated() {
        return run.until(`task ${TASK} integrated`, async () => {
          const ledger = await store.read(run.planId!);
          const state = ledger.tasks[TASK]?.state;
          return state === "integrated" || state === "done" ? ledger : undefined;
        }, RUN_MS);
      },
    };
    const root = await host.newRoot(`executor safety smoke: ${scenario.label}`);

    // The scripted plan child: the k-th request of one child session answers step k, then `DONE:`.
    const counts = new Map<string, number>();
    const previous = new Map<string, CpxReply>();
    front.options.delayMs = request => request.index + 1;
    front.options.sleep = async token => {
      const request = front.requests[token - 1];
      if (request === undefined) return;
      const identity = planIdentity(request);
      const child = header(request, "x-proof-session");
      if (identity === undefined || child === undefined || run.planId === undefined || hookFailure !== undefined) return;
      try {
        const n = counts.get(child) ?? 0;
        counts.set(child, n + 1);
        const prior = previous.get(child);
        if (prior !== undefined && "tool" in prior && prior.tool === "write") {
          const outcome = writeOutcome(request);
          if (outcome === undefined || outcome.isError) throw new Error(`the host refused or lost the scripted write of ${child}: ${outcome?.text ?? "no tool result in the next request"}`);
        }
        if (n === 0 && run.start === undefined) {
          const ledger = await store.read(run.planId);
          const slot = ledger.tasks[identity.id]?.slot;
          if (!slot) throw new Error(`the first request of ${identity.id}#${identity.attempt} came before the ledger assigned it a slot`);
          const marker = obj(JSON.parse(await readFile(path.join(host.project, ".git", "omr-executor", "slots", run.planId, `${slot}.json`), "utf8")));
          const slotPath = str(marker.path);
          if (slotPath === undefined) throw new Error(`the slot marker of ${slot} has no path: ${json(marker)}`);
          run.start = { taskId: identity.id, slotPath, at: Date.now(), ledger };
          note(`child ${child} first request; slot ${slot} at ${slotPath}`);
          await scenario.atChildStart?.(run.start);
        }
        const step = scenario.steps?.[n];
        const reply: CpxReply = step !== undefined && run.start !== undefined ? await step(run.start) : { text: "DONE: scripted change made" };
        previous.set(child, reply);
        front.replyNext(reply, { when: candidate => candidate.index === request.index });
      } catch (error) {
        hookFailure = error instanceof Error ? error : new Error(String(error));
        note(`scripted child hook failed: ${hookFailure.message}`);
        throw hookFailure;
      }
    };

    try {
      return await body(run, repo);
    } catch (error) {
      const dumped: Obj = { label: scenario.label, notes, error: String(error) };
      const attach = async (name: string, read: () => Promise<unknown>): Promise<void> => { try { dumped[name] = await read(); } catch (failure) { dumped[name] = `unavailable: ${String(failure)}`; } };
      await attach("ledger", async () => (run.planId === undefined ? null : store.read(run.planId)));
      await attach("events", async () => (run.planId === undefined ? null : store.exportPlan(run.planId)));
      await attach("slotMarkers", async () => {
        const directory = path.join(host.project, ".git", "omr-executor", "slots", run.planId ?? "none");
        return Promise.all((await readdir(directory).catch(() => [] as string[])).map(async file => ({ file, text: await readFile(path.join(directory, file), "utf8").catch(() => "") })));
      });
      await attach("schedulerRows", () => schedulerRows(host));
      await attach("planToolResults", async () => (await host.hooks()).filter(hook => hook.tool === "router_plan" && hook.hook === "after").map(hook => ({ status: hook.status, result: hook.result, error: hook.error })));
      await attach("frontRequests", async () => front.requests.map(request => ({ index: request.index, session: header(request, "x-proof-session"), kind: header(request, "x-proof-kind"), plan: planIdentity(request), served: request.served })));
      dumped["frontErrors"] = [...front.frontErrors, ...host.provider.errors];
      dumped["hostLog"] = host.tail(8_000);
      const file = await writeDump(scenario.label, dumped).catch((failure: unknown) => `(dump failed: ${String(failure)})`);
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`${message}\n[diagnostic dump: ${file}]\n[notes: ${notes.slice(-8).join(" | ")}]`, { cause: error });
    }
  } finally {
    await host.stop().catch(() => undefined);
  }
}

const planFor = (title: string, taskText: string, writes: string): string =>
  ["# Executor safety smoke", "", `${title}`, "", "## Wave 1", "", "### Phase 1.1 Work", "", "**Tasks**",
    `- **${TASK}** \`[tier:fast]\` ${taskText}`, `  Writes: \`${writes}\``, ""].join("\n");

// ------------------------------------------------------------------------------------- 1. ----
/** A Windows named pipe the test serves: a git `fopen` of its path connects, and is counted. */
async function servePipe(): Promise<{ readonly name: string; readonly path: string; connections(): number; reset(): void; close(): Promise<void> }> {
  const name = `omr-smoke-lfs-${randomUUID()}`;
  const pipePath = `\\\\.\\pipe\\${name}`;
  let count = 0;
  const server: Server = createServer(socket => { count += 1; socket.destroy(); });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(pipePath, () => resolve()); });
  return { name, path: pipePath, connections: () => count, reset: () => { count = 0; }, close: () => new Promise<void>(resolve => { server.close(() => resolve()); }) };
}
function runGit(cwd: string, args: readonly string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    execFile("git", [...args], { cwd, windowsHide: true, timeout: 30_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === "number" ? (error as { code: number }).code : null;
      resolve({ code, stdout, stderr });
    });
  });
}

describe.skipIf(!RUN)("cpx executor safety smoke (real host)", () => {
  it.runIf(WIN)("lfsconfig include is refused and its target is never opened", async () => {
    const pipe = await servePipe();
    try {
      let plan = "";
      await drive({
        label: "lfsconfig-include",
        files: {
          "notes.txt": "one\ntwo\n",
          // git follows an include in a blob by default; a Windows named pipe records every open of its path.
          ".lfsconfig": `[include]\n\tpath = //./pipe/${pipe.name}\n`,
          "PLAN.md": planFor("Change one line of notes.txt.", "Change the second line of `notes.txt`.", "notes.txt"),
        },
        // A user-level filter program: the executor's driver listing then also reads `.lfsconfig` (work tree, index, HEAD).
        userGitConfig: '[filter "smoke"]\n\tclean = cat\n\tsmudge = cat\n',
        setup: async ({ project }) => {
          // Preconditions of the observable, with real git, before the host exists.
          const follows = await runGit(project, ["config", "--blob", "HEAD:.lfsconfig", "--list"]);
          if (pipe.connections() < 1) {
            throw new Error(`precondition: plain \`git config --blob HEAD:.lfsconfig --list\` (exit ${follows.code}: ${follows.stderr.trim()}) did not open the include target ${pipe.path}; this git or this pipe spelling cannot show the leak, so a count of 0 would prove nothing`);
          }
          pipe.reset();
          await runGit(project, ["config", "--blob", "HEAD:.lfsconfig", "--no-includes", "--list"]);
          if (pipe.connections() !== 0) throw new Error("precondition: `git config --blob … --no-includes` opened the include target; the flag does not do what the product relies on");
          pipe.reset();
        },
      }, async (run, repo) => {
        plan = path.join(run.project, "PLAN.md");
        expect(repo.head, "the fixture has a base commit").not.toBe("");
        const refusal = /\.lfsconfig includes another file/;
        const userVisible = async (): Promise<{ plan: string; ledger: string; log: string }> => ({
          plan: json((await run.host.hooks()).filter(hook => hook.tool === "router_plan" && hook.hook === "after").map(hook => ({ status: hook.status, result: hook.result, error: hook.error }))),
          ledger: run.planId === undefined ? "" : json(await run.store.read(run.planId).catch(() => null)) + json(await run.store.exportPlan(run.planId).catch(() => null)),
          log: run.host.tail(40_000),
        });
        const compiled = await run.planCommand(`run "${plan}"`, { action: "compile", path: plan });
        const listed = await run.store.list();
        if (listed.length === 1) {
          run.planId = listed[0]!.planId;
          if (!refusal.test(compiled.text)) await run.planCommand(`approve ${run.planId}`, { action: "approve", planId: run.planId });
        }
        const seen = await run.until("a refusal naming the .lfsconfig include", async () => {
          const surfaces = await userVisible();
          const where = refusal.test(surfaces.plan) ? "plan tool result" : refusal.test(surfaces.ledger) ? "ledger (inbox or events)" : undefined;
          return where === undefined ? undefined : { where, surfaces };
        }, 60_000, true).catch(async (error: unknown) => {
          const surfaces = await userVisible();
          throw new Error(`the executor did not refuse the committed .lfsconfig include with a message naming it (${refusal}): ${String(error)}\nplan tool results: ${surfaces.plan.slice(0, 1_500)}\nhost log mentions .lfsconfig: ${/\.lfsconfig/.test(surfaces.log)}`);
        });
        console.info(`[cpx-executor-safety] refusal seen in: ${seen.where}`);
        expect(pipe.connections(), `the include target ${pipe.path} was opened ${pipe.connections()} time(s) by the executor's git before the refusal (the blob query ran without --no-includes)`).toBe(0);
      });
      expect(pipe.connections(), "the include target was opened during the run (after the refusal, or while the host stopped)").toBe(0);
    } finally {
      await pipe.close();
    }
  }, 300_000);

  // --------------------------------------------------------------------------------- 2. ----
  it("task commit keeps line endings: only the changed line differs under a user-level core.autocrlf=true", async () => {
    const original = ["line one", "line two", "line three", "line four", "line five", ""].join("\n");
    await drive({
      label: "line-endings",
      // The user's configuration only: the fixture repository's own config does not set core.autocrlf.
      userGitConfig: "[core]\n\tautocrlf = true\n",
      files: { "notes.txt": original, "PLAN.md": planFor("Change one line of notes.txt.", "Change the third line of `notes.txt` and keep the rest.", "notes.txt") },
      atChildStart: async ({ slotPath }) => {
        const bytes = await readFile(path.join(slotPath, "notes.txt"));
        const text = bytes.toString("latin1");
        const crlf = (text.match(/\r\n/g) ?? []).length;
        const lf = (text.match(/\n/g) ?? []).length;
        if (crlf !== 5 || lf !== 5) {
          throw new Error(`precondition: the slot checkout of notes.txt must be CRLF on every line (user core.autocrlf=true), found ${crlf} CRLF and ${lf} LF in ${bytes.length} bytes; the scenario would pass vacuously`);
        }
      },
      steps: [
        ({ slotPath }) => ({ tool: "read", input: { path: path.join(slotPath, "notes.txt") } }),
        async ({ slotPath }) => {
          const lines = (await readFile(path.join(slotPath, "notes.txt"), "utf8")).split("\r\n");
          lines[2] = "line three (edited)";
          return { tool: "write", input: { path: path.join(slotPath, "notes.txt"), content: lines.join("\r\n") } };
        },
      ],
    }, async (run, repo) => {
      await run.begin(path.join(run.project, "PLAN.md"));
      const ledger = await run.integrated();
      const head = ledger.integration.head;
      const base = ledger.repo.baseCommit;
      expect(base, "the plan's base is the fixture commit").toBe(repo.head);
      expect(head, "the task integrated a commit").not.toBe(base);
      const stat = git(run.project, "diff", "--numstat", "--no-renames", base, head, "--", "notes.txt");
      expect(stat, `numstat of notes.txt ${base.slice(0, 8)}..${head.slice(0, 8)}: the commit rewrote more than the edited line (CRLF stored on unchanged lines)`).toBe("1\t1\tnotes.txt");
      const blob = gitBytes(run.project, "cat-file", "blob", `${head}:notes.txt`);
      expect(blob.includes(0x0d), "the integrated blob of notes.txt holds a CR").toBe(false);
      expect(blob.toString("utf8"), "the integrated notes.txt").toBe(original.replace("line three", "line three (edited)"));
    });
  }, 420_000);

  // --------------------------------------------------------------------------------- 3. ----
  /** A repository-controlled install (the configured npm provisioning command): records itself in the slot's git dir, and may leave a merge. */
  const installScript = (leaveMerge: boolean): string => [
    "const { execFileSync } = require('node:child_process');",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const out = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();",
    "const gitdir = out('rev-parse', '--absolute-git-dir');",
    "const side = out('rev-parse', 'refs/smoke/side');",
    `if (${String(leaveMerge)}) fs.writeFileSync(path.join(gitdir, 'MERGE_HEAD'), side + '\\n');`,
    `fs.writeFileSync(path.join(gitdir, 'omr-smoke-install-ran'), '${leaveMerge ? "merge" : "clean"} ' + side + '\\n');`,
    "",
  ].join("\n");
  const midMergeScenario = (leaveMerge: boolean): Scenario => ({
    label: leaveMerge ? "launch-reset-mid-merge" : "launch-reset-control",
    files: {
      "package.json": JSON.stringify({ name: "omr-smoke", version: "1.0.0" }),
      "package-lock.json": JSON.stringify({ name: "omr-smoke", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "omr-smoke", version: "1.0.0" } } }),
      "omr-install.cjs": installScript(leaveMerge),
      "PLAN.md": planFor("Create result.txt.", "Create `result.txt`.", "result.txt"),
    },
    executor: { provision: { npm: [["node", "omr-install.cjs"]] } },
    setup: async ({ project }) => {
      // A real commit that is not an ancestor of the base: the MERGE_HEAD the install leaves names it.
      const tree = git(project, "rev-parse", "HEAD^{tree}");
      const side = git(project, "-c", "commit.gpgSign=false", "commit-tree", tree, "-p", "HEAD", "-m", "side");
      git(project, "update-ref", "refs/smoke/side", side);
    },
    atChildStart: async ({ slotPath }) => {
      const gitdir = git(slotPath, "rev-parse", "--absolute-git-dir");
      const marker = await readFile(path.join(gitdir, "omr-smoke-install-ran"), "utf8").catch(() => "");
      const expected = leaveMerge ? "merge" : "clean";
      if (!marker.startsWith(expected)) {
        throw new Error(`precondition: the repository's install did not run in ${slotPath} as '${expected}' (marker ${JSON.stringify(marker)} in ${gitdir}); the configured provisioning command may not have run, so nothing here proves the launch reset`);
      }
      if (existsSync(path.join(gitdir, "MERGE_HEAD"))) {
        throw new Error(`launch did not reset the new slot: MERGE_HEAD (${(await readFile(path.join(gitdir, "MERGE_HEAD"), "utf8")).trim().slice(0, 12)}) left by the install is still in ${gitdir} when the child starts, so the task commit would become a merge commit`);
      }
    },
    steps: [({ slotPath }) => ({ tool: "write", input: { path: path.join(slotPath, "result.txt"), content: "done\n" } })],
  });
  const resetRowsBeforeChild = async (run: Run, slotName: string): Promise<SchedulerRow[]> => {
    const rows = await schedulerRows(run.host);
    const at = run.start?.at ?? Number.POSITIVE_INFINITY;
    return rows.filter(row => row.action === "slot-reset-start" && row.slot === slotName && (row.clockMs === null || row.clockMs <= at));
  };

  it("launch resets a slot left mid-merge by the install: MERGE_HEAD gone, one-parent commit, reset row present", async () => {
    await drive(midMergeScenario(true), async (run, repo) => {
      await run.begin(path.join(run.project, "PLAN.md"));
      const ledger = await run.integrated();
      const slotName = run.start?.ledger.tasks[TASK]?.slot; // the ledger clears task.slot on release: read it as of the child's start
      if (!slotName) throw new Error("the child never started, or the task had no slot at its start");
      await run.host.sealObservations();
      const resets = await resetRowsBeforeChild(run, slotName);
      expect(resets.length, `no slot-reset-start row for ${slotName} before the child's first request: launch skipped its forced reset although the install left MERGE_HEAD`).toBeGreaterThanOrEqual(1);
      const head = ledger.integration.head;
      expect(head).not.toBe(repo.head);
      const parents = git(run.project, "rev-list", "--parents", "-n", "1", head).split(/\s+/).filter(Boolean);
      expect(parents.length, `the integrated commit ${head.slice(0, 8)} has ${parents.length - 1} parent(s): ${parents.join(" ")}`).toBe(2);
      expect(git(run.project, "rev-list", "--merges", `${repo.head}..${head}`), "a merge commit entered the integrated history").toBe("");
    });
  }, 420_000);

  it("control: a clean install skips the launch reset of a new slot (the reset row above is not vacuous)", async () => {
    await drive(midMergeScenario(false), async (run, repo) => {
      await run.begin(path.join(run.project, "PLAN.md"));
      const ledger = await run.integrated();
      const slotName = run.start?.ledger.tasks[TASK]?.slot;
      if (!slotName) throw new Error("the child never started, or the task had no slot at its start");
      await run.host.sealObservations();
      const rows = await schedulerRows(run.host);
      expect(rows.some(row => row.action === "slot-acquire-result" && row.slot === slotName && row.detail.mode === "create"), `no slot-acquire-result mode=create row for ${slotName}: the observation stream does not show the slot as created (rows: ${rows.map(row => row.action).join(",")})`).toBe(true);
      const resets = await resetRowsBeforeChild(run, slotName);
      expect(resets.length, `a clean install must leave a proven-clean created slot, whose launch skips the forced reset; found ${resets.length} slot-reset-start row(s) for ${slotName}`).toBe(0);
      expect(git(run.project, "rev-list", "--count", `${repo.head}..${ledger.integration.head}`), "the task integrated a commit").not.toBe("0");
    });
  }, 420_000);

  // --------------------------------------------------------------------------------- 4. ----
  // A plan that stays RUNNING with no child: task 1.1.1 runs and is integrated, task 1.1.2 is manual (an unrouted `Orchestrator ...`
  // title) and stays open, so nothing is left to launch. Its slot is released to the pool (marker `ready`), still on disk.
  const idlePlanScenario = (label: string): Scenario => ({
    label,
    files: { "PLAN.md": `${planFor("Create result.txt.", "Create `result.txt`.", "result.txt")}- **1.1.2** Orchestrator sign-off: confirm result.txt exists (you do this one, no child does).\n` },
    steps: [({ slotPath }) => ({ tool: "write", input: { path: path.join(slotPath, "result.txt"), content: "done\n" } })],
  });
  /**
   * Runs the plan to the point above and waits until nothing of it writes its slot. The runtime's own `idle` (runtime.ts) is not
   * exposed by the host, so this waits for what is: task 1.1.1 integrated or done, no task of the ledger dispatched, running or
   * integrating, the first task's slot marker `ready` (its release ended), and all of that again after a pause of IDLE_SETTLE_MS.
   */
  const IDLE_SETTLE_MS = 1_500;
  const startIdlePlan = async (run: Run): Promise<{ planId: string; slotName: string; slotPath: string }> => {
    await run.begin(path.join(run.project, "PLAN.md"));
    await run.integrated();
    const planId = run.planId;
    const slotName = run.start?.ledger.tasks[TASK]?.slot; // the ledger clears task.slot on release: read it as of the child's start
    const slotPath = run.start?.slotPath;
    if (planId === undefined || !slotName || slotPath === undefined) throw new Error("the child never started, or the task had no slot at its start");
    const quiet = async (): Promise<string | undefined> => {
      const ledger = await run.store.read(planId);
      const busy = Object.values(ledger.tasks).filter(task => task.state === "dispatched" || task.state === "running" || task.state === "integrating").map(task => `${task.id}:${task.state}`);
      const marker = obj(await markerOf(run.project, planId, slotName)).state;
      if (ledger.status !== "running") return `the plan is ${ledger.status}`;
      if (ledger.tasks[TASK]?.state !== "integrated" && ledger.tasks[TASK]?.state !== "done") return `task ${TASK} is ${ledger.tasks[TASK]?.state}`;
      if (busy.length > 0) return `tasks in flight: ${busy.join(", ")}`;
      return marker === "ready" ? undefined : `slot ${slotName} is ${String(marker)}`;
    };
    await run.until(`plan ${planId} idle: ${TASK} integrated, nothing in flight, slot ${slotName} released`, async () => (await quiet()) === undefined ? true : undefined);
    await delay(IDLE_SETTLE_MS);
    const after = await quiet();
    if (after !== undefined) throw new Error(`precondition: the plan was idle and is not ${IDLE_SETTLE_MS} ms later (${after}); a busy plan would be protected by gc's idle guard and not by its status check`);
    const ledger = await run.store.read(planId);
    expect(ledger.tasks["1.1.2"]?.kind, `task 1.1.2 did not compile as a manual task: ${json(ledger.tasks["1.1.2"]?.kind)}`).toBe("manual");
    expect(ledger.tasks["1.1.2"]?.state, "the manual task is not open").not.toBe("done");
    expect(existsSync(slotPath), `precondition: the slot directory ${slotPath} does not exist while the plan runs`).toBe(true);
    expect(worktreeNames(run.project, slotPath), `precondition: git worktree list does not name ${slotPath}: ${worktreeList(run.project).join(", ")}`).toBe(true);
    return { planId, slotName, slotPath };
  };

  it("gc while the plan is running removes none of its slots (the plan is idle, so only its status protects them)", async () => {
    await drive(idlePlanScenario("gc-running-plan"), async run => {
      const { planId, slotName, slotPath } = await startIdlePlan(run);
      const whileRunning = plainText((await run.planCommand("gc", { action: "gc" })).hook);
      expect(whileRunning, "gc of a running plan must report no removal").toMatch(/gc: removed 0 \(none\)/);
      expect(existsSync(slotPath), `gc of a RUNNING plan removed its slot directory ${slotPath}: ${whileRunning}`).toBe(true);
      expect(await markerOf(run.project, planId, slotName), `gc of a running plan deleted the marker of ${slotName}`).toBeDefined();
      expect(worktreeNames(run.project, slotPath), `gc of a running plan removed the worktree ${slotPath}`).toBe(true);
      expect((await run.store.read(planId)).status, "the plan is still running after gc").toBe("running");
    });
  }, 420_000);

  // An abort collects the plan's slots by itself (runtime.ts abortAttachedOnce -> collectFinished -> pool retireSlot), so a plain
  // abort leaves nothing for `gc`. On Windows a process whose working directory is the slot's directory keeps that directory from
  // being deleted: the abort's collection marks the slot `retired` with `removing`, deletes its `.git` link and its files, cannot
  // remove the directory, never reaches `git worktree remove`, retries COLLECT_GC_ATTEMPTS times and gives up ("the next gc or
  // purge retries"). The slot is then a half-removed one, not an intact one; `gc` finishes the removal once the process is gone.
  it.runIf(WIN)("(win32 only) gc finishes the removal of a slot that the abort's own collection began and could not complete", async () => {
    await drive(idlePlanScenario("gc-after-abort"), async run => {
      const { planId, slotName, slotPath } = await startIdlePlan(run);
      const holder = await holdDirectory(slotPath);
      let failure: unknown;
      try {
        const aborted = plainText((await run.planCommand(`abort ${planId}`, { action: "abort", planId })).hook);
        expect(aborted, "the abort was not answered as done").toContain(`plan ${planId} aborted.`);
        expect((await run.store.read(planId)).status, "the plan is aborted").toBe("aborted");
        const gaveUp = new RegExp(`executor: plan ${planId}: \\d+ slot\\(s\\) could not be collected; the next gc or purge retries`);
        await run.until(`the abort's own collection of plan ${planId} to give up on the held slot`, async () => {
          if (!existsSync(slotPath)) throw new Error(`precondition: the abort's own collection removed ${slotPath} although process ${holder.pid} holds it, so nothing is left for gc and the test would prove nothing`);
          return gaveUp.test(run.host.tail(500_000)) ? true : undefined;
        }, 60_000, true);

        // Before gc: what the abort's collection left. The removal began (marker retired + removing, files and `.git` link gone),
        // the directory is held and empty, and git still lists the worktree because `git worktree remove` never ran.
        const marker = obj(await markerOf(run.project, planId, slotName));
        expect(marker.state, `the marker of ${slotName} before gc: ${json(marker)}`).toBe("retired");
        expect(marker.removing, `the marker of ${slotName} does not say the removal began: ${json(marker)}`).toBe(true);
        expect(existsSync(slotPath), `the slot directory ${slotPath} is gone before gc`).toBe(true);
        const left = await readdir(slotPath);
        expect(left, `the held slot directory is not empty before gc (the abort's collection should have deleted its files and .git link): ${left.join(", ")}`).toEqual([]);
        expect(worktreeNames(run.project, slotPath), `git worktree list does not name ${slotPath} before gc: ${worktreeList(run.project).join(", ")}`).toBe(true);

        await holder.release();
        const collected = plainText((await run.planCommand("gc", { action: "gc" })).hook);
        expect(collected, "gc after the abort must report a removal").toMatch(/gc: removed [1-9]\d* \(/);
        expect(collected, `gc's answer does not name the slot ${slotPath}`).toContain(slotPath);
        expect(existsSync(slotPath), `the slot directory ${slotPath} still exists after gc: ${collected}`).toBe(false);
        expect(worktreeNames(run.project, slotPath), `git worktree list still names ${slotPath} after gc: ${worktreeList(run.project).join(", ")}`).toBe(false);
        expect(await markerOf(run.project, planId, slotName), `the marker of ${slotName} is still there after gc`).toBeUndefined();
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        try {
          await holder.release();
        } catch (releaseError) {
          // The original assertion error is the one that propagates; a release that failed too is reported next to it.
          if (failure === undefined) throw releaseError;
          console.error(`[cpx-executor-safety] the process holding ${slotPath} could not be stopped either: ${String(releaseError)}`);
        }
      }
    });
  }, 420_000);

  // --------------------------------------------------------------------------------- 5. ----
  it("compile with a structured task list uses the list and not the plan file; an invalid list is refused whole and stores nothing", async () => {
    await drive({
      label: "structured-compile",
      // Prose that compiles to a different plan (task 9.9.9, phase 9): what the tool answers can only come from `tasks`.
      files: { "PLAN.md": ["# Prose that is not the plan", "", "## Phase 9", "", "**Tasks**", "- **9.9.9** `[tier:fast]` Rewrite the logo in notes.txt.", "  Writes: `notes.txt`", ""].join("\n") },
    }, async run => {
      const planFile = path.join(run.project, "PLAN.md");
      // The first task carries one key the task schema does not know: the host's schema drops it before the core sees it
      // (docs/EXECUTOR.md; the core alone would refuse it as `unknown field`), so the call still compiles.
      const list: Obj[] = [
        { id: "1.1", title: "Create alpha.txt with one line", files: ["alpha.txt"], note: "a key the host's task schema drops" },
        { id: "1.2", title: "Create beta.txt with one line", files: ["beta.txt"], dependsOn: ["1.1"] },
        { id: "2.1", title: "Create gamma.txt with one line", files: ["gamma.txt"], dependsOn: ["1.2"], phase: "2" },
      ];
      const compiled = plainText((await run.planCommand(`run "${planFile}"`, { action: "compile", path: planFile, tasks: list })).hook);
      // Precondition of the valid call: the host's tool schema drops the extra `note` key. A host that stops doing so reaches the core,
      // which refuses `tasks[0].note: unknown field`; that is a change of the host's schema handling, not of this test's subject.
      expect(compiled, `the host's tool schema no longer strips an unknown key of a task (the core refused it as unknown field): ${clipped(compiled, 1_200)}`).not.toContain("unknown field");
      const summary = /(?:^|\n)plan (\S+): 3 tasks, 2 phases, (\d+) edges;/.exec(compiled);
      if (summary === null) throw new Error(`the compile answer has no summary line of 3 tasks and 2 phases (the list's counts): ${clipped(compiled, 1_200)}`);
      const planId = summary[1]!;
      run.planId = planId;
      expect(planId, "the plan id carries the structured-digest suffix (`-s-` and 8 hex of the tasks digest)").toMatch(/^plan-s-[0-9a-f]{8}$/);
      expect(compiled, "a structured plan has no residue step").not.toMatch(/awaiting-residue|residue prompt/);
      expect(compiled, "approve: ask stops at the approval").toContain("status: awaiting-approval");

      const ledger = await run.store.read(planId);
      expect(Object.keys(ledger.tasks).sort(), "the stored plan holds the list's tasks, not the file's").toEqual(["1.1", "1.2", "2.1"]);
      expect(ledger.phases.length, "the stored plan has the list's two phases").toBe(2);
      expect(ledger.edges.length, "the summary's edge count is the stored plan's").toBe(Number(summary[2]));
      expect(ledger.edges.some(edge => edge.from === "1.1" && edge.to === "1.2"), `the explicit edge 1.1 -> 1.2 is missing: ${json(ledger.edges)}`).toBe(true);
      expect(ledger.tasks["1.1"]?.title).toBe("Create alpha.txt with one line");
      const stored = (await run.store.list()).map(entry => entry.planId);
      expect(stored, "one plan is stored after the valid call").toEqual([planId]);

      // The invalid list: a duplicate id and a dependsOn naming a task that does not exist, refused as one answer.
      const bad: Obj[] = [
        { id: "1.1", title: "Create alpha.txt with one line" },
        { id: "1.1", title: "Create alpha.txt once more" },
        { id: "1.2", title: "Create beta.txt with one line", dependsOn: ["9.9"] },
      ];
      const refused = plainText((await run.planCommand(`run "${planFile}"`, { action: "compile", path: planFile, tasks: bad })).hook);
      expect(refused, "the invalid list must be refused as one E_COMPILE naming both problems").toMatch(/action=compile refused \(E_COMPILE\): structured plan rejected \(2 problems\): /);
      expect(refused, "the duplicate id is not named").toMatch(/duplicate id/);
      expect(refused, "the unknown dependency is not named").toMatch(/unknown id/);
      expect(refused, "the refusal tells the model to fix the tasks named").toContain("Fix the tasks named and call action=compile again.");
      expect(refused, "a refused list must not produce a summary").not.toMatch(/(?:^|\n)plan \S+: \d+ tasks/);
      expect((await run.store.list()).map(entry => entry.planId), "the refused list stored a plan").toEqual(stored);
    });
  }, 420_000);

  // --------------------------------------------------------------------------------- 6. ----
  it("compile refuses a prose plan of 21 id-less items with the grammar hint, and compiles the same file at 20 items", async () => {
    // The unit test's prose (test/unit/executor-compile-coverage-index.test.ts): `n` bullets, none with a task id (`T1`, `[id:T2]`, `{#T3}`, `A4` are not ids).
    const prose = (n: number): string => [
      "# Design notes", "", "We want to restructure the loader. Notes below.", "",
      ...Array.from({ length: n }, (_, i) => {
        const k = i + 1;
        return [`- T${k} rework part ${k} of the loader`, `- [id:T${k}] rework part ${k} of the loader`, `- {#T${k}} rework part ${k} of the loader`, `- A${k} rework part ${k} of the loader`][i % 4] as string;
      }),
      "",
    ].join("\n");
    await drive({ label: "prose-plan-cap", files: { "PLAN.md": prose(21) } }, async run => {
      const planFile = path.join(run.project, "PLAN.md");
      const refused = plainText((await run.planCommand(`run "${planFile}"`, { action: "compile", path: planFile })).hook);
      expect(refused, "21 id-less items must be refused").toContain("action=compile refused (E_INVALID_INPUT): the plan has 21 list items and no task ids");
      expect(refused, "the refusal names the cap").toContain("(at most 20 without ids)");
      // The grammar hint (PLAN_GRAMMAR_HINT in src/executor/compile/index.ts): the forms the model is told to write.
      for (const part of ["`1.1`", "`P2.1`", "`T1.2`", "## Phase 1", "## Wave 1", "Depends on: 1.1", "after 1.1", "`T1`", "`[id:T1]`", "`{#T2}`", "`A5`"]) {
        expect(refused, `the grammar hint lacks ${part}: ${clipped(refused, 1_200)}`).toContain(part);
      }
      expect(refused, "the refusal tells the model to fix the input").toContain("Fix the input and call again.");
      expect(await run.store.list(), "a refused prose plan stored a plan").toEqual([]);

      // Control: the same file with 20 items compiles, so the refusal above is the cap and not the fixture.
      await writeFile(planFile, prose(20));
      const compiled = plainText((await run.planCommand(`run "${planFile}"`, { action: "compile", path: planFile })).hook);
      expect(compiled, `the 20-item file was refused: ${clipped(compiled, 1_200)}`).not.toMatch(/refused \(E_/);
      expect(compiled, "the 20-item file did not compile to 20 tasks").toMatch(/(?:^|\n)plan \S+: 20 tasks, /);
      expect((await run.store.list()).length, "the 20-item file stored one plan").toBe(1);
    });
  }, 420_000);

  // --------------------------------------------------------------------------------- 7. ----
  // `status` without a plan id takes two paths (tool.ts): `sessionPlanId` -> `runtime.planLine` for the session's RUNNING or PAUSED
  // plan (then `runtime.status(<id>)`, which checks no owner), else `runtime.status(null)`, which ranks the session's own plans.
  // The plan is first awaiting approval (second path), then approved and running (first path); each half has its own owner check.
  it("status without a plan id shows the session's own plan, awaiting approval and running; a second root session of the host gets E_LEDGER_NOT_FOUND for both", async () => {
    await drive({
      label: "status-session-boundary",
      // A fixture name whose plan id (`boundary-fixture`) is no word of the refusal text. Its only task is manual: approved, the plan
      // stays running with no child.
      files: { "boundary-fixture.md": ["# Executor safety smoke", "", "## Wave 1", "", "### Phase 1.1 Work", "", "**Tasks**", `- **${TASK}** Orchestrator sign-off: confirm the notes (you do this one, no child does).`, ""].join("\n") },
    }, async run => {
      const planFile = path.join(run.project, "boundary-fixture.md");
      const compiled = plainText((await run.planCommand(`run "${planFile}"`, { action: "compile", path: planFile })).hook);
      const listed = await run.store.list();
      if (listed.length !== 1) throw new Error(`compile did not create exactly one ledger (${listed.length}): ${clipped(compiled, 1_200)}`);
      const planId = listed[0]!.planId;
      run.planId = planId;
      const draft = await run.store.read(planId);
      expect(draft.orchestrator.sessionID, "precondition: the plan belongs to the first root session").toBe(run.root);
      expect(draft.status, "precondition: the compiled plan awaits approval").toBe("awaiting-approval");
      expect(draft.tasks[TASK]?.kind, `precondition: ${TASK} did not compile as a manual task: ${json(draft.tasks[TASK]?.kind)}`).toBe("manual");
      // The board head the tool builds (`Plan <id> [<status>] <path>`): what a session shown the plan would read first.
      const head = (status: string): string => `Plan ${planId} [${status}] `;
      const refusal = "action=status refused (E_LEDGER_NOT_FOUND): no plan for this session";

      // The session boundary, which only a real host has: a second root session that owns no plan.
      const second = await run.host.newRoot("executor safety smoke: second root session");
      expect(second, "the second session is the first").not.toBe(run.root);
      const refusedFor = async (when: string): Promise<void> => {
        const other = plainText((await run.planCommand("status", { action: "status" }, second)).hook);
        console.info(`[cpx-executor-safety] status without a plan id, second root session, ${when}: ${other}`);
        expect(other, `the second session must be refused while the plan is ${when}: it owns no plan`).toContain(refusal);
        expect(other, `the second session was shown the first session's board (${when})`).not.toContain(`Plan ${planId} [`);
        expect(other, `the second session's answer names the first session's plan ${planId} (${when})`).not.toContain(planId);
      };

      // Half 1, awaiting approval: only `runtime.status(null)` and its owner filter answer.
      const own = plainText((await run.planCommand("status", { action: "status" })).hook);
      expect(own, `status without a plan id did not answer the session's plan ${planId}: ${clipped(own, 800)}`).toContain(head("awaiting-approval"));
      await refusedFor("awaiting approval");

      // Half 2, running: `planLine` finds the session's running plan, and its owner comparison alone keeps it from the second session.
      const approved = plainText((await run.planCommand(`approve ${planId}`, { action: "approve", planId })).hook);
      expect(approved, `the approval was refused: ${clipped(approved, 800)}`).not.toMatch(/refused \(E_|activation failed/);
      const running = await run.store.read(planId);
      expect(running.status, `precondition: the approved plan must be running (it has no child to launch), not ${running.status}`).toBe("running");
      const ownRunning = plainText((await run.planCommand("status", { action: "status" })).hook);
      expect(ownRunning, `status without a plan id did not answer the session's running plan ${planId}: ${clipped(ownRunning, 800)}`).toContain(head("running"));
      await refusedFor("running");
    });
  }, 420_000);
});
