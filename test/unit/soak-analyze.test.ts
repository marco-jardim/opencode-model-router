import { afterEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
// The CLI is deliberately plain ESM; vitest resolves its dynamic product/oracle TS imports.
// @ts-expect-error Plain JS CLI has no declaration file.
import { analyze, evidenceStatus, formatReport, main, overallVerdict, reportExitCode, resolveInputs } from "../../scripts/soak-analyze.mjs";
import { parseLogLine } from "../../src/routing/outcomes/persist";
import { resolvePendingJournalDir } from "../../src/verify/pending";

type Row = Record<string, any>;
const fixtures = fileURLToPath(new URL("../fixtures/soak/", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const BASE = Date.parse("2026-10-12T09:00:00.000Z");
const IDS = ["G1", "G2", "G6", "G8", "G9", "G3", "G11"];
const scratch: string[] = [];
const json = async (name: string): Promise<any> => JSON.parse(await readFile(path.join(fixtures, name), "utf8"));
const jsonl = async (file: string, rows: Row[]) => writeFile(file, rows.map(row => JSON.stringify(row) + "\n").join(""));
const vrf = (i: number) => `vrf_${String(i).padStart(24, "0")}`;
const verdict = (outcome = "pass") => ({ pass: outcome === "pass", outcome, method: "deterministic", reasons: [] });
const hold = (i: number) => ({ v: 1, kind: "hold", handle: vrf(i), parent: "parent", child: `child-${i}`, callID: `call-${i}`, at: BASE });
const posted = (i: number, at = BASE + 200) => ({ v: 1, kind: "posted", handle: vrf(i), at });
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(scratch.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});
async function setup() {
  const root = await mkdtemp(path.join(fixtures, ".run-")); scratch.push(root);
  const observations = path.join(root, "observations"), outcomes = path.join(root, "outcomes"), pending = path.join(root, "pending.jsonl");
  await Promise.all([mkdir(observations), mkdir(outcomes), writeFile(pending, "")]);
  return { root, projectRoot: root, observations, outcomes, pending };
}
type Setup = Awaited<ReturnType<typeof setup>>;
async function stream(s: Setup, rows: Row[], name = "123-fixture.jsonl", streamID = "synthetic") {
  const wire = rows.map((row, i) => ({ ...row, v: 1, stream: streamID, seq: i + 1 }));
  const seal = { v: 1, stream: streamID, seq: wire.length + 1, at: rows.at(-1)?.at ?? BASE, kind: "end",
    attempted: wire.length, written: wire.length, dropped: 0, failed: 0 };
  await jsonl(path.join(s.observations, name), [...wire, seal]);
}
const scheduler = (action: string, state: Row, at = BASE, planId = "plan") =>
  ({ at, family: "scheduler", planId, parentSessionID: "parent", action, state });
const effect = (i: number, effectName: string, at: number, extra: Row = {}) => ({
  at, family: "completion-effect", effect: effectName, source: "verify-handles", parentSessionID: "parent",
  childSessionID: `child-${i}`, callID: `call-${i}`, handle: vrf(i), ...extra,
});
async function populate(s: Setup, id: string, n: number, bad = false) {
  if (!n) return;
  if (id === "G1" || id === "G3") {
    const template = await json("decision.json");
    const rows = Array.from({ length: n }, (_, i) => id === "G1"
      ? { ...template, decisionID: `decision-${i}`, mode: ["enforce", "shadow", "advise"][i % 3],
        tier: bad && i === 0 ? "heavy" : "medium", window: { ...template.window, ceiling: "medium" } }
      : { v: 1, kind: "verdict", ts: template.ts, sessionID: "parent", decisionID: `decision-${i}`,
        childSessionID: `child-${i}`, attemptID: `attempt-${i}`, key: template.chosen.key, verdict: "fail", step: "dispatch",
        fallback: { marker: "C15", forced: !(bad && i === 0) } });
    expect(rows.every(row => parseLogLine(JSON.stringify(row)) !== null)).toBe(true);
    await jsonl(path.join(s.outcomes, "decisions.jsonl"), rows);
  } else if (id === "G2" || id === "G9") {
    const template = await json("pending.json"), pendingRows: Row[] = [], effects: Row[] = [];
    for (let i = 1; i <= n; i++) {
      pendingRows.push({ ...template, handle: vrf(i), child: `child-${i}`, callID: `call-${i}`, createdAt: BASE,
        ...(id === "G9" ? { kind: "hold", at: BASE, state: "held" } : {}) });
      if (id === "G9") {
        // Actual restored-hold observations have NO handle; reconcile the product's three-part identity.
        effects.push(effect(i, "finish-dispatch", BASE + 100, { handle: undefined, source: "restored-hold" }));
        effects.push(effect(i, "annotation-delivery", BASE + 200, { source: "held-synthetic" }));
        pendingRows.push({ v: 1, kind: "posted", handle: vrf(i), at: BASE + 200 });
        if (bad && i === 1) pendingRows.push(posted(i, BASE + 201));
      } else {
        pendingRows.push({ v: 1, kind: "state", handle: vrf(i), state: "verifying", at: BASE + 100 },
          { v: 1, kind: "state", handle: vrf(i), state: "verified", verdict: verdict(), at: BASE + 200 });
        effects.push(effect(i, "verification-settle", BASE + 200));
        if (bad && i === 1) {
          pendingRows.push({ v: 1, kind: "state", handle: vrf(i), state: "verifying", at: BASE + 201 },
            { v: 1, kind: "state", handle: vrf(i), state: "verified", verdict: verdict(), at: BASE + 202 });
          effects.push(effect(i, "verification-settle", BASE + 202));
        }
      }
    }
    await jsonl(s.pending, pendingRows);
    await stream(s, effects.sort((a, b) => a.at - b.at));
  } else if (id === "G6") {
    const graph = (await json("idle.json"))[1].state;
    graph.tasks = ["a", "b", "c"].map(id => ({ ...graph.tasks[0], id })); graph.writeConflicts = [["a", "b"]];
    const rows = [scheduler("attach", graph)];
    for (let i = 0; i < n; i++) {
      const taskRef = `plan:${i % 2 ? "b" : "a"}`;
      rows.push(scheduler("lease-acquire", { taskRef, ok: true }));
      if (!bad || i !== 0) rows.push(scheduler("lease-release", { taskRef }));
    }
    await stream(s, rows);
  } else if (id === "G8") {
    const rows: Row[] = [];
    for (let i = 0; i < n; i++) {
      const template: Row[] = await json("idle.json"), start = BASE + i * 20_000;
      const duration = bad && i === 0 ? 10_001 : 1_000;
      rows.push(...template.map((r, j) => {
        const at = start + (j >= 6 ? duration : 0);
        if ("clockMs" in r.state) r.state.clockMs = at;
        return scheduler(r.action, r.state, at, `plan-${i}`);
      }));
    }
    await stream(s, rows);
  } else if (id === "G11") {
    await jsonl(path.join(s.outcomes, "timings.jsonl"), Array.from({ length: n }, (_, i) => ({
      kind: "dispatch-timing", v: 1, ts: new Date(BASE).toISOString(), parentSessionID: "parent", childSessionID: `child-${i}`,
      callID: `call-${i}`, role: "implementer", class: "code", scope: "local", tier: "medium", model: "fixture/model",
      background: true, startedAt: BASE, endedAt: BASE + 1, durationMs: 1, outcome: "failed", capacity: "usage-limit",
      paused: !(bad && i === 0),
    })));
  }
}

async function completeIdleTelemetry(s: Setup, plans = 3) {
  const rows: Row[] = (await readFile(path.join(s.observations, "123-fixture.jsonl"), "utf8"))
    .trimEnd().split("\n").map(line => JSON.parse(line)).filter(row => row.kind !== "end");
  for (let i = 0; i < plans; i++) {
    const planId = `plan-${i}`, from = BASE + i * 20_000, to = from + 1_000;
    const metric = { ...await json("idle-fragment.json"), fromAt: new Date(from).toISOString(), toAt: new Date(to).toISOString() };
    const index = rows.findIndex(row => row.planId === planId && row.action === "ledger");
    rows.splice(index, 0, scheduler("idle-close", { clockMs: to, ledgerSeq: 1, orchIdle: true,
      detail: { fromMs: from, toMs: to, ms: 1_000, metric } }, to, planId));
    const dir = path.join(s.observations, "executor", planId); await mkdir(dir, { recursive: true });
    await jsonl(path.join(dir, "events.2.1.jsonl"), [
      { seq: 2, batch: 2, last: true, at: new Date(to).toISOString(), type: "metric", metric },
    ]);
  }
  await stream(s, rows);
}

async function observableEvidence(s: Setup, workingDays: number) {
  await populate(s, "G1", workingDays);
  const decisions = path.join(s.outcomes, "decisions.jsonl");
  const rows = (await readFile(decisions, "utf8")).trimEnd().split("\n").map((line, i) =>
    ({ ...JSON.parse(line), ts: new Date(BASE + i * 86_400_000).toISOString() }));
  await jsonl(decisions, rows);
  await populate(s, "G9", 3);
  const file = path.join(s.observations, "123-fixture.jsonl");
  const holds = (await readFile(file, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line));
  await stream(s, holds.filter(row => row.kind !== "end"), "holds.jsonl", "holds");
  await rm(file);
  await populate(s, "G8", 3);
  const episodes: Row[] = (await readFile(file, "utf8")).trimEnd().split("\n")
    .map(line => JSON.parse(line)).filter(row => row.kind !== "end");
  // Put conflict-bearing lease facts inside a complete observed plan lifecycle, not
  // a separate incomplete scheduler stream that would invalidate G8's inventory.
  for (const row of episodes) if (row.planId === "plan-0" && ["attach", "ledger"].includes(row.action)) {
    row.state.tasks.push({ ...row.state.tasks[0], id: "b", state: "done" });
    row.state.writeConflicts = [["a", "b"]];
  }
  episodes.splice(2, 0, ...Array.from({ length: 3 }, () => [
    scheduler("lease-acquire", { taskRef: "plan-0:a", ok: true }, BASE, "plan-0"),
    scheduler("lease-release", { taskRef: "plan-0:a" }, BASE, "plan-0"),
  ]).flat());
  await stream(s, episodes); await completeIdleTelemetry(s);
}

describe("offline soak evidence statuses", () => {
  for (const id of IDS) {
    it.each([
      ["not-observed", 0, false], ["insufficient", 1, false], ["ok", 3, false], ["violated", 3, true],
    ] as const)(`${id}: %s`, async (status, n, bad) => {
      const s = await setup(); await populate(s, id, n, bad);
      const report = await analyze(s), c = report.criteria[id];
      if (status === "ok" && ["G6", "G8", "G9"].includes(id)) {
        const primary = { G6: "leaseNonOverlap", G8: "idleEpisodes", G9: "heldPendingAcrossRestart" }[id as "G6" | "G8" | "G9"];
        expect(c.subcases[primary].status).toBe("ok");
        expect(c.status).toBe(id === "G8" ? "insufficient" : "ok");
      } else expect(c.status).toBe(status);
      expect(c.observed).toBe(n);
      expect(c.violationCount > 0).toBe(bad);
      if (n) expect(c.evidence[0].file).toEqual(expect.any(String));
      if (bad) expect(c.violations[0]).toMatchObject({ id: expect.any(String), at: expect.any(String), reason: expect.any(String) });
    });
  }
  it("empty inputs are all not observed, never passing", async () => {
    const report = await analyze(await setup());
    expect(Object.values(report.criteria).map((c: any) => c.status)).toEqual(IDS.map(() => "not-observed"));
    expect(report.unreadable).toBe(0); expect(formatReport(report)).toContain("not observed");
    expect(report.criteria.G8.g8Ratio).toBe("not applicable");
  });
  it("reuses status threshold without treating zero as success", () => {
    expect([0, 1, 2, 3].map(n => evidenceStatus(n, 0))).toEqual(["not-observed", "insufficient", "insufficient", "ok"]);
    expect(evidenceStatus(0, 1)).toBe("violated");
  });
  it("reports the 10,001 ms episode, including when --since cuts across it", async () => {
    const s = await setup(); await populate(s, "G8", 1, true);
    const report = await analyze({ ...s, since: new Date(BASE + 10_000).toISOString() });
    expect(report.criteria.G8.violations[0]).toMatchObject({ ms: 10_001 });
    expect(report.criteria.G8.faultCount).toBe(0);
  });
  it("counts malformed lines unreadable and blocks passing evidence", async () => {
    const s = await setup(); await populate(s, "G1", 3);
    await copyFile(path.join(fixtures, "malformed.jsonl"), s.pending);
    await writeFile(path.join(s.outcomes, "decisions.jsonl"), "broken\n", { flag: "a" });
    const report = await analyze(s);
    expect(report.unreadable).toBe(4); expect(report.criteria.G1.status).toBe("insufficient");
    expect(report.unreadableEvidence[0].line).toEqual(expect.any(Number));
  });
  it("unsealed captures and oracle faults mean insufficient evidence, not violations", async () => {
    const s = await setup(); await populate(s, "G8", 3);
    const file = path.join(s.observations, "123-fixture.jsonl");
    const rows = (await readFile(file, "utf8")).trimEnd().split("\n"); rows.pop();
    await writeFile(file, rows.join("\n") + "\n");
    const report = await analyze(s);
    expect(report.unreadable).toBe(1); expect(report.criteria.G8.observed).toBe(0);
    expect(report.criteria.G8.violationCount).toBe(0); expect(report.criteria.G8.faults[0].reason).toContain("incomplete");
  });
  it("an oracle unknown-eligibility fault is insufficient, never a violation", async () => {
    const s = await setup(); await populate(s, "G8", 1, true);
    const file = path.join(s.observations, "123-fixture.jsonl");
    const rows = (await readFile(file, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line));
    await stream(s, rows.filter(row => row.kind !== "end" && row.action !== "route"));
    const c = (await analyze(s)).criteria.G8;
    expect(c.status).toBe("insufficient"); expect(c.violationCount).toBe(0);
    expect(c.observed).toBe(0); expect(c.faultCount).toBe(1);
    expect(c.faults[0].reason).toContain("unknown eligibility");
  });
  it("repeated posted records are duplicate held delivery evidence", async () => {
    const s = await setup(); await populate(s, "G9", 3);
    const rows = (await readFile(s.pending, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line));
    await jsonl(s.pending, [...rows, ...rows]);
    const report = await analyze(s);
    expect(report.criteria.G2.status).toBe("violated"); expect(report.criteria.G9.status).toBe("violated");
    expect(report.criteria.G2.evidence.every((e: any) => e.deliveries === 2)).toBe(true);
  });
  it("counts real executor event formats, ignores uncommitted batches, and dedupes history", async () => {
    const s = await setup(), dir = path.join(s.observations, "executor", "plan"); await mkdir(dir, { recursive: true });
    const events: Row[] = [
      { type: "metric", metric: { name: "counter", key: "child-process", value: 1, labels: { taskId: "a", n: "1", child: "child", nonce: "nonce" } } },
      { type: "task-integrated", taskId: "a", from: "old", to: "new" },
      { type: "attempt-ended", taskId: "a", n: 1, outcome: "lost", endedAt: new Date(BASE).toISOString(), detail: "restart" },
      { type: "metric", metric: { name: "capacity", provider: "provider", change: "pause", from: 4, to: 4, until: null, errorType: "provider.quota", status: null } },
      { type: "inbox-added", item: { id: "U-1", kind: "usage-limit", createdAt: new Date(BASE).toISOString(), taskId: "a", text: "quota", answer: null } },
    ].map((row, i) => ({ ...row, seq: i + 1, batch: i + 1, last: true, at: new Date(BASE).toISOString() }));
    await jsonl(path.join(dir, "events.1.1.jsonl"), events);
    await jsonl(path.join(dir, "history.jsonl"), events.filter(e => e.type === "metric"));
    const report = await analyze(s);
    expect(report.dogfood).toMatchObject({ plansRun: 1, tasksIntegrated: 1, childProcesses: 1, restartsRecovered: 1 });
    expect(report.criteria.G11.observed).toBe(2); expect(report.criteria.G11.violationCount).toBe(0);
    await jsonl(path.join(dir, "events.6.1.jsonl"), [{ ...events[0], seq: 6, batch: 6, last: false }]);
    expect((await analyze(s)).unreadable).toBe(1);
  });
  it("rejects oversized and torn lines with bounded readers", async () => {
    const s = await setup();
    await writeFile(s.pending, "x".repeat(1024 * 1024 + 1) + "\n{}");
    expect((await analyze(s)).unreadable).toBe(2);
  });
  it("registration and settlement journal snapshots are not duplicate deliveries", async () => {
    const s = await setup(); await populate(s, "G2", 3);
    const rows = (await readFile(s.pending, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line));
    // pending.persistedRecords writes current entry + state, not the history
    // of every verifying transition (src/verify/pending.ts:2355-2362).
    const snapshots = rows.filter(row => row.kind === "entry").flatMap(entry => [
      { ...entry, state: "verified" },
      { v: 1, kind: "state", handle: entry.handle, state: "verified", verdict: verdict(), at: BASE + 500 },
    ]);
    await jsonl(s.pending, [...rows, ...snapshots]);
    expect((await analyze(s)).criteria.G2.status).toBe("ok");
  });
  it("uses a deferred terminal state without observations, and detects an unregistered settlement", async () => {
    const s = await setup(); await populate(s, "G2", 1);
    await rm(path.join(s.observations, "123-fixture.jsonl"));
    const c = (await analyze(s)).criteria.G2;
    expect(c.observed).toBe(1); expect(c.violationCount).toBe(0); expect(c.evidence[0].deliveries).toBe(1);
    await jsonl(s.pending, [{ v: 1, kind: "state", handle: vrf(1), state: "verified", verdict: verdict(), at: BASE + 200 }]);
    expect((await analyze(s)).criteria.G2.violations[0].reason).toContain("without a prior hold/registration");
    await writeFile(s.pending, ""); await stream(s, [effect(1, "verification-settle", BASE)]);
    expect((await analyze(s)).criteria.G2.violations[0].reason).toContain("without a registration");
  });
  it("does not call an open handle lost or passed", async () => {
    const s = await setup(); const pending = await json("pending.json"); pending.createdAt = BASE;
    await jsonl(s.pending, [pending]);
    const report = await analyze(s);
    expect(report.criteria.G2.open).toBe(1); expect(report.criteria.G2.status).toBe("not-observed");
    expect(report.criteria.G9.status).toBe("not-observed");
  });
  it("does not infer omitted historical windows, pauses, or C15 fallbacks", async () => {
    const s = await setup(); await populate(s, "G1", 3);
    const file = path.join(s.outcomes, "decisions.jsonl");
    const rows = (await readFile(file, "utf8")).trimEnd().split("\n").map(line => { const row = JSON.parse(line); delete row.window; return row; });
    await jsonl(file, rows); expect((await analyze(s)).criteria.G1.status).toBe("insufficient");
    await populate(s, "G3", 1);
    const fail = JSON.parse((await readFile(file, "utf8")).trim()); delete fail.fallback; await jsonl(file, [fail]);
    expect((await analyze(s)).criteria.G3.status).toBe("not-observed");
    await populate(s, "G11", 3);
    const timings = path.join(s.outcomes, "timings.jsonl");
    await jsonl(timings, (await readFile(timings, "utf8")).trimEnd().split("\n").map(line => { const row = JSON.parse(line); delete row.paused; return row; }));
    expect((await analyze(s)).criteria.G11.status).toBe("insufficient");
  });
  it("validates dates and keeps registration context before --since", async () => {
    const s = await setup(); await populate(s, "G2", 3);
    expect((await analyze({ ...s, since: new Date(BASE + 100).toISOString() })).criteria.G2.status).toBe("ok");
    expect((await analyze({ ...s, until: new Date(BASE - 1).toISOString() })).criteria.G2.status).toBe("not-observed");
    await expect(analyze({ ...s, since: "invalid" })).rejects.toThrow("interval");
  });
  it("uses product default paths and relative outcome-path semantics", async () => {
    const s = await setup(); const defaults = await resolveInputs({ observations: s.observations });
    expect(defaults.outcomes).toContain("opencode-model-router-trajectory");
    expect((await resolveInputs({ observations: s.observations, outcomes: "nested" })).outcomes).toBe(path.join(defaults.outcomes, "nested"));
    expect(defaults.pending.endsWith(path.join("opencode-model-router", "pending.jsonl"))).toBe(true);
    expect(resolvePendingJournalDir({ homedir: "/home/example", platform: "linux", xdgStateHome: "/state" })).toBe(path.join("/state", "opencode-model-router"));
  });
  it("writes JSON outside inputs without mutating them; refuses overwrite aliases", async () => {
    const s = await setup(); await populate(s, "G2", 3);
    vi.spyOn(process, "cwd").mockReturnValue(s.root);
    const files = [s.pending, ...await readdir(s.observations).then(names => names.map(n => path.join(s.observations, n)))];
    const before = await Promise.all(files.map(file => readFile(file)));
    const args = ["--observations", s.observations, "--outcomes", s.outcomes, "--pending", s.pending];
    const output = path.join(s.root, "report.json"); vi.spyOn(process.stdout, "write").mockReturnValue(true);
    expect(await main([...args, "--json", output])).toBe(2);
    expect(JSON.parse(await readFile(output, "utf8")).criteria.G2.status).toBe("ok");
    expect(await Promise.all(files.map(file => readFile(file)))).toEqual(before);
    await expect(main([...args, "--json", s.pending])).rejects.toThrow("pending journal");
    await expect(main([...args, "--json", path.join(s.observations, "report.json")])).rejects.toThrow("outside");
    await expect(main([...args, "--json", output])).rejects.toThrow();
    await expect(main(["--nonsense"])).rejects.toThrow("invalid argument");
  });
});

describe("MA-2 subcase evidence and overall verdict", () => {
  it("G6 lease acquisitions cannot pass shared-tree guards or deferred plugin verification", async () => {
    const s = await setup(); await populate(s, "G6", 3);
    const c = (await analyze(s)).criteria.G6;
    expect(c).toMatchObject({ status: "ok", observed: 3 });
    expect(c.subcases.leaseNonOverlap).toMatchObject({ status: "ok", observed: 3, violationCount: 0 });
    for (const name of ["sharedTreeRead", "sharedTreeSearch", "sharedTreeRun", "deferredPluginVerification"]) {
      expect(c.subcases[name]).toMatchObject({ status: "not-observable", observed: 0, evidence: [] });
      expect(c.subcases[name].reason).toEqual(expect.any(String));
    }
  });
  it("G6 does not count acquisitions with an empty writeConflicts inventory", async () => {
    const s = await setup(); await populate(s, "G6", 3);
    const rows = (await readFile(path.join(s.observations, "123-fixture.jsonl"), "utf8"))
      .trimEnd().split("\n").map(line => JSON.parse(line)).filter(row => row.kind !== "end");
    rows[0].state.writeConflicts = []; await stream(s, rows);
    const c = (await analyze(s)).criteria.G6;
    expect(c).toMatchObject({ status: "not-observed", observed: 0, violationCount: 0 });
    expect(c.subcases.leaseNonOverlap.status).toBe("not-observed");
  });
  it("G8 episodes without executor fragments do not prove telemetry completeness", async () => {
    const s = await setup(); await populate(s, "G8", 3);
    const report = await analyze(s), c = report.criteria.G8;
    expect(c.status).toBe("insufficient"); expect(report.unreadable).toBe(0);
    expect(c.subcases.idleEpisodes).toMatchObject({ status: "ok", observed: 3 });
    expect(c.subcases.telemetryCompleteness).toMatchObject({ status: "not-observed", observed: 0, missingPlanCount: 3 });
  });
  it("G8 requires matching fragments for every observed plan, not just three episodes elsewhere", async () => {
    const s = await setup(); await populate(s, "G8", 4); await completeIdleTelemetry(s);
    const c = (await analyze(s)).criteria.G8;
    expect(c.subcases.idleEpisodes).toMatchObject({ status: "ok", observed: 4 });
    expect(c.subcases.telemetryCompleteness).toMatchObject({ status: "insufficient", observed: 3, missingPlanCount: 1 });
    expect(c.status).toBe("insufficient");
  });
  it("G8 passes both subcases with three independently matched ledger fragments", async () => {
    const s = await setup(); await populate(s, "G8", 3); await completeIdleTelemetry(s);
    const report = await analyze(s), c = report.criteria.G8;
    expect(report.unreadableEvidence).toEqual([]);
    expect(c).toMatchObject({ status: "ok", observed: 3, faultCount: 0, ledgerFragments: 3 });
    expect(c.subcases.telemetryCompleteness).toMatchObject({ status: "ok", observed: 3, missingPlanCount: 0 });
  });
  it("G9 restored holds do not prove non-held deferred pending survived restart", async () => {
    const s = await setup(); await populate(s, "G9", 3);
    const c = (await analyze(s)).criteria.G9;
    expect(c).toMatchObject({ status: "ok", observed: 3 });
    expect(c.subcases.heldPendingAcrossRestart).toMatchObject({ status: "ok", observed: 3 });
    expect(c.subcases.deferredPendingAcrossRestart).toMatchObject({ status: "not-observable", observed: 0, evidence: [] });
  });
  it("A-6.1-8: has no calendar gate; four working days pass when every observable required subcase is ok", async () => {
    const s = await setup(); await observableEvidence(s, 4);
    const report = await analyze(s);
    expect(report.coverage.workingDays).toBe(4);
    expect(report.verdict.reasons.some((reason: string) => reason.startsWith("working days"))).toBe(false);
    expect(report.verdict.status).toBe("pass");
  });
  it("passes under A-6.1-6 after five working days with observable subcases ok and not-observable subcases declared gaps", async () => {
    const s = await setup(); await observableEvidence(s, 5);
    const report = await analyze(s);
    expect(report.unreadableEvidence).toEqual([]); expect(report.coverage.workingDays).toBe(5);
    for (const id of ["G1", "G2", "G6", "G8", "G9"]) expect(report.criteria[id].status).toBe("ok");
    expect(report.criteria.G6.subcases.leaseNonOverlap.status).toBe("ok");
    expect(report.criteria.G9.subcases.heldPendingAcrossRestart.status).toBe("ok");
    const gaps = [
      ["G6", "sharedTreeRead"], ["G6", "sharedTreeSearch"], ["G6", "sharedTreeRun"],
      ["G6", "deferredPluginVerification"], ["G9", "deferredPendingAcrossRestart"],
    ].map(([criterion, subcase]) => ({ criterion, subcase, reason: "not observable with current log formats (A-6.1-6)" }));
    expect(report.verdict).toEqual({ status: "pass", reasons: [], declaredGaps: [...gaps, "G3", "G11"] });
    for (const gap of gaps) {
      expect(report.criteria[gap.criterion].subcases[gap.subcase]).toMatchObject({ status: "not-observable", observed: 0, evidence: [] });
      expect(formatReport(report)).toContain(`${gap.criterion}.${gap.subcase}: ${gap.reason}`);
    }
    expect(report.criteria.G6.observed).toBe(3); expect(report.criteria.G9.observed).toBe(3);
    expect(reportExitCode(report)).toBe(0);
    expect(formatReport(report)).toContain("Verdict: pass; declared gaps:");
    expect(formatReport(report)).toContain("not-observable");
  });
  it.each(["violated", "insufficient"] as const)("an observable %s subcase still blocks a five-day pass", async status => {
    const s = await setup(); await observableEvidence(s, 5);
    expect((await analyze(s)).verdict.status).toBe("pass");
    const rows: Row[] = (await readFile(path.join(s.observations, "123-fixture.jsonl"), "utf8"))
      .trimEnd().split("\n").map(line => JSON.parse(line)).filter(row => row.kind !== "end");
    const index = rows.findIndex(row => row.action === "lease-acquire");
    if (status === "violated") {
      // Acquire the conflicting writer before releasing a's lease.
      rows.splice(index + 1, 0,
        scheduler("lease-acquire", { taskRef: "plan-0:b", ok: true }, BASE, "plan-0"),
        scheduler("lease-release", { taskRef: "plan-0:b" }, BASE, "plan-0"));
    } else rows[index].state.ok = false; // Only two successful acquisitions remain.
    await stream(s, rows);
    const report = await analyze(s);
    expect(report.coverage.workingDays).toBe(5); expect(report.unreadable).toBe(0);
    for (const id of ["G1", "G2", "G8", "G9"]) expect(report.criteria[id].status).toBe("ok");
    expect(report.criteria.G6.status).toBe(status);
    expect(report.criteria.G6.subcases.leaseNonOverlap.status).toBe(status);
    expect(report.verdict.status).toBe("fail"); expect(report.verdict.reasons).toHaveLength(1);
    expect(report.verdict.reasons[0]).toContain(`leaseNonOverlap=${status}`);
    expect(reportExitCode(report)).toBe(status === "violated" ? 1 : 2);
  });
  it("only returns exit 0 for a passing policy verdict, 1 for any violation, otherwise 2", () => {
    const report = { coverage: { workingDays: 5 }, unreadable: 0, criteria: Object.fromEntries(IDS.map(id =>
      [id, { status: ["G3", "G11"].includes(id) ? "not-observed" : "ok", violationCount: 0 }])) } as Row;
    report.verdict = overallVerdict(report);
    expect(report.verdict).toEqual({ status: "pass", reasons: [], declaredGaps: ["G3", "G11"] });
    expect(reportExitCode(report)).toBe(0);
    report.criteria.G11.status = "insufficient"; report.verdict = overallVerdict(report);
    expect(report.verdict.status).toBe("fail"); expect(reportExitCode(report)).toBe(2);
    report.unreadable = 1; report.verdict = overallVerdict(report);
    expect(report.verdict.reasons).toContain("unreadable inputs: 1"); expect(reportExitCode(report)).toBe(2);
    report.criteria.G3 = { status: "violated", violationCount: 1 }; report.verdict = overallVerdict(report);
    expect(report.verdict.reasons).toContain("G3: violated"); expect(reportExitCode(report)).toBe(1);
  });
  it("lists absent optional outcomes and pending inputs without treating them as unreadable", async () => {
    const s = await setup(); await rm(s.outcomes, { recursive: true }); await rm(s.pending);
    const report = await analyze(s);
    expect(report.missingInputs).toEqual([{ input: "outcomes", file: s.outcomes }, { input: "pending", file: s.pending }]);
    expect(report.unreadable).toBe(0); expect(report.criteria.G1.status).toBe("not-observed");
    expect(report.criteria.G2.status).toBe("not-observed"); expect(report.verdict.status).toBe("fail");
    expect(formatReport(report)).toContain(`Missing inputs: ${JSON.stringify(report.missingInputs)}`);
  });
  it("rejects a missing explicit or environment-resolved observations directory", async () => {
    const s = await setup(); await rm(s.observations, { recursive: true });
    await expect(analyze(s)).rejects.toThrow(`--observations directory does not exist: ${s.observations}`);
    await expect(resolveInputs({}, { MODEL_ROUTER_V2_OBSERVATIONS: s.observations }))
      .rejects.toThrow(`--observations directory does not exist: ${s.observations}`);
  });
});

describe("G2 durable journal deliveries", () => {
  it.each([
    ["hold + posted is ok", 1, "ok"],
    ["hold without posted is violated", 0, "violated"],
    ["hold + posted + posted is violated", 2, "violated"],
  ] as const)("%s", async (_label, deliveries, status) => {
    const s = await setup();
    await jsonl(s.pending, [1, 2, 3].flatMap(i => [hold(i), ...Array.from({ length: deliveries }, (_, n) => posted(i, BASE + 200 + n))]));
    const c = (await analyze(s)).criteria.G2;
    expect(c.status).toBe(status); expect(c.observed).toBe(3);
    expect(c.violationCount).toBe(deliveries === 1 ? 0 : 3);
    expect(c.evidence.every((e: any) => e.deliveries === deliveries && e.deliveryKind === "posted")).toBe(true);
  });
  it("posted without a hold/registration is violated", async () => {
    const s = await setup(); await jsonl(s.pending, [posted(1)]);
    const c = (await analyze(s)).criteria.G2;
    expect(c.status).toBe("violated"); expect(c.observed).toBe(1);
    expect(c.violations[0]).toMatchObject({ id: vrf(1), line: 1 });
    expect(c.violations[0].reason).toContain("without a prior hold/registration");
  });
  it("a later hold does not excuse a posted record lacking a prior registration", async () => {
    const s = await setup(); await jsonl(s.pending, [posted(1), hold(1)]);
    expect((await analyze(s)).criteria.G2.status).toBe("violated");
  });
  it.each([1, 2])("posted plus %i matching held-synthetic observations is one durable delivery", async attempts => {
    const s = await setup(); await jsonl(s.pending, [hold(1), posted(1)]);
    await stream(s, Array.from({ length: attempts }, (_, n) => effect(1, "annotation-delivery", BASE + 100 + n, { source: "held-synthetic" })));
    const c = (await analyze(s)).criteria.G2;
    expect(c.observed).toBe(1); expect(c.violationCount).toBe(0);
    expect(c.evidence[0].deliveries).toBe(1); expect(c.evidence[0].corroboration).toHaveLength(attempts);
    expect(c.heldAnnotationAttempts).toBe(attempts);
  });
  it("an annotation invocation without posted is not durable delivery evidence", async () => {
    const s = await setup(); await jsonl(s.pending, [hold(1)]);
    await stream(s, [effect(1, "annotation-delivery", BASE + 100, { source: "held-synthetic" })]);
    const c = (await analyze(s)).criteria.G2;
    expect(c.status).toBe("violated"); expect(c.evidence[0].deliveries).toBe(0);
  });
  it("regresses the four-line hold/posted history with no observation stream", async () => {
    const s = await setup(); await copyFile(path.join(fixtures, "held-posted.jsonl"), s.pending);
    const report = await analyze(s), c = report.criteria.G2;
    expect(report.unreadable).toBe(0);
    expect(c).toMatchObject({ observed: 2, violationCount: 0, status: "insufficient", faultCount: 0 });
    expect(c.evidence.map((e: any) => e.deliveries)).toEqual([1, 1]);
    expect(c.evidence.map((e: any) => e.line)).toEqual([2, 4]);
  });
  it.each(["pass", "fail", "unverifiable", "legacy"])("a deferred %s verdict settles once without posted or a late notice", async outcome => {
    const s = await setup(), entry = await json("pending.json");
    const terminal: Row = verdict(outcome === "legacy" ? "pass" : outcome);
    if (outcome === "legacy") delete terminal.outcome;
    await jsonl(s.pending, [1, 2, 3].flatMap(i => [
      { ...entry, handle: vrf(i), child: `child-${i}`, callID: `call-${i}`, createdAt: BASE },
      { v: 1, kind: "state", handle: vrf(i), state: "verifying", at: BASE + 100 },
      { v: 1, kind: "state", handle: vrf(i), state: "verified", verdict: terminal, at: BASE + 200 },
    ]));
    const c = (await analyze(s)).criteria.G2;
    expect(c).toMatchObject({ status: "ok", observed: 3, violationCount: 0 });
    expect(c.evidence.every((e: any) => e.deliveryKind === "verified-state" && e.deliveries === 1)).toBe(true);
  });
  it("retryable deferred settle invocations do not duplicate the final terminal verdict", async () => {
    const s = await setup(), entry = await json("pending.json"); entry.createdAt = BASE;
    await jsonl(s.pending, [entry,
      { v: 1, kind: "state", handle: vrf(1), state: "verifying", at: BASE + 10 },
      { v: 1, kind: "state", handle: vrf(1), state: "unverified", at: BASE + 20 },
      { v: 1, kind: "state", handle: vrf(1), state: "verifying", at: BASE + 30 },
      { v: 1, kind: "state", handle: vrf(1), state: "verified", verdict: verdict(), at: BASE + 40 },
    ]);
    await stream(s, [effect(1, "verification-settle", BASE + 20, { source: "claim-error" }), effect(1, "verification-settle", BASE + 40)]);
    const c = (await analyze(s)).criteria.G2;
    expect(c.violationCount).toBe(0); expect(c.evidence[0].deliveries).toBe(1); expect(c.settleInvocations).toBe(2);
  });
  it("processed closes the dispatch, not the deferred verification handle", async () => {
    const s = await setup(), entry = await json("pending.json"); entry.createdAt = BASE;
    await jsonl(s.pending, [entry, { v: 1, kind: "processed", callID: "call-1", child: "child-1", at: BASE + 100 }]);
    const c = (await analyze(s)).criteria.G2;
    expect(c).toMatchObject({ observed: 0, open: 1, violationCount: 0, status: "not-observed" });
  });
  it("an invocation with no terminal state is insufficient to prove deferred settlement", async () => {
    const s = await setup(), entry = await json("pending.json"); entry.createdAt = BASE;
    await jsonl(s.pending, [entry]); await stream(s, [effect(1, "verification-settle", BASE + 100)]);
    const report = await analyze(s), c = report.criteria.G2;
    expect(c.observed).toBe(0); expect(c.violationCount).toBe(0); expect(c.faultCount).toBeGreaterThan(0);
    expect(c.status).not.toBe("ok"); expect(report.unreadable).toBe(0);
  });
  it("a malformed verified state is unreadable, never a successful settlement", async () => {
    const s = await setup(), entry = await json("pending.json"); entry.createdAt = BASE;
    await jsonl(s.pending, [entry, { v: 1, kind: "state", handle: vrf(1), state: "verified", at: BASE + 100 }]);
    const report = await analyze(s);
    expect(report.unreadable).toBe(1); expect(report.criteria.G2.observed).toBe(0);
  });
});

describe("#275 observation-accuracy findings before the soak", () => {
  const capture = async (s: Setup): Promise<Row[]> => (await readFile(path.join(s.observations, "123-fixture.jsonl"), "utf8"))
    .trimEnd().split("\n").map(line => JSON.parse(line)).filter(row => row.kind !== "end");
  it.each([1, 2])("R2-10: %i pre-launch capacity re-init(s) of one plan", async replacements => {
    const s = await setup(); await populate(s, "G8", 3);
    const rows = await capture(s), attach = rows.findIndex(row => row.planId === "plan-0" && row.action === "attach");
    rows.splice(attach + 1, 0, ...Array.from({ length: replacements }, () =>
      scheduler("capacity-init", { maxParallel: 4, providers: [] }, rows[attach].at, "plan-0")));
    await stream(s, rows);
    const c = (await analyze(s)).criteria.G8;
    expect(c.violationCount).toBe(0);
    if (replacements === 1) expect(c.subcases.idleEpisodes).toMatchObject({ status: "ok", observed: 3, faultCount: 0 });
    else {
      // Approval replaces the controller once; a second re-init is insufficient evidence, never a violation.
      expect(c.subcases.idleEpisodes).toMatchObject({ status: "insufficient", observed: 2, faultCount: 1 });
      expect(c.faults[0]).toMatchObject({ id: "plan-0", reason: expect.stringContaining("duplicate capacity-init") });
    }
  });
  it("Oracle-R3-P2-1..3: service spans feed no soak criterion without an authored g8-inputs.jsonl", async () => {
    const s = await setup(); await populate(s, "G8", 3); await completeIdleTelemetry(s);
    const counts = (report: Row) => Object.fromEntries(Object.entries(report.criteria).map(([id, c]: [string, any]) => [id,
      [c.status, c.observed, c.violationCount, c.faultCount,
        Object.entries(c.subcases ?? {}).map(([name, sub]: [string, any]) => [name, sub.status, sub.observed, sub.faultCount])]]));
    const baseline = await analyze(s);
    const rows = await capture(s), at = rows.at(-1)!.at;
    // A verify span whose candidate no check used, and a checks span with no journal step and a long post-exit tail.
    const span = (operationId: string, identity: Row, ms: number) => ["start", "end"].map(action => ({ at, family: "service",
      planId: "plan-0", attempt: null, phaseId: null, ...identity, spanKind: "service", operationId, stage: "command", action,
      clockMs: action === "start" ? 0 : ms, durationMs: action === "start" ? 0 : ms, result: action === "start" ? null : "timed-out" }));
    rows.push(...span("service-1", { taskId: "a", attempt: 1, entryId: null, taskIds: ["a"], component: "verify", candidate: "unchecked" }, 5_000),
      ...span("service-2", { taskId: null, entryId: "i-9", taskIds: ["a"], component: "checks", candidate: "other" }, 60_000));
    await stream(s, rows);
    const report = await analyze(s);
    expect(report.unreadable).toBe(0); expect(report.criteria.G8.g8Ratio).toBe("not applicable");
    expect(counts(report)).toEqual(counts(baseline));
    expect(report.criteria.G8).toMatchObject({ status: "ok", observed: 3 });
  });
  it("R2-2: a stream whose sink dropped rows at its cap is unreadable, never passing or violating evidence", async () => {
    const s = await setup(); await populate(s, "G8", 3);
    const file = path.join(s.observations, "123-fixture.jsonl");
    const lines: Row[] = (await readFile(file, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line));
    Object.assign(lines.at(-1)!, { attempted: lines.length, dropped: 1 }); // One graph row did not fit.
    await jsonl(file, lines);
    const report = await analyze(s);
    expect(report.unreadable).toBe(1); expect(report.unreadableEvidence[0].reason).toContain("incomplete observation stream");
    expect(report.criteria.G8).toMatchObject({ observed: 0, violationCount: 0, status: "insufficient" });
    expect(report.verdict.status).toBe("fail"); expect(report.verdict.reasons).toContain("unreadable inputs: 1");
  });
});

describe("real soak analyzer CLI (without Vitest's TypeScript transforms)", () => {
  it.each(["empty", "fixtures", "passing", "violation", "unreadable", "missing"] as const)("runs on %s inputs from the repository root", async kind => {
    const s = await setup();
    if (kind === "fixtures") {
      await populate(s, "G1", 3);
      await populate(s, "G2", 3);
      await populate(s, "G11", 3);
    }
    if (kind === "passing") await observableEvidence(s, 5);
    if (kind === "violation") await populate(s, "G1", 3, true);
    if (kind === "unreadable") await copyFile(path.join(fixtures, "malformed.jsonl"), s.pending);
    if (kind === "missing") await rm(s.observations, { recursive: true });
    const output = path.join(s.root, "cli-report.json");
    const env = { ...process.env };
    // Inheriting VITEST would skip the CLI loader and hide exactly this regression.
    // No --loader / --import / --experimental-strip-types flags may leak in either.
    for (const key of Object.keys(env)) if (key.startsWith("VITEST") || key === "NODE_OPTIONS") delete env[key];
    const result = spawnSync(process.execPath, ["scripts/soak-analyze.mjs", "--observations", s.observations,
      "--outcomes", s.outcomes, "--pending", s.pending, "--json", output], {
      cwd: repoRoot, env, encoding: "utf8", timeout: 20_000, maxBuffer: 1024 * 1024, windowsHide: true,
    });
    expect(result.error, result.stderr).toBeUndefined();
    expect(result.signal, result.stderr).toBeNull();
    expect(result.status, result.stderr + result.stdout).toBe(kind === "passing" ? 0 : kind === "violation" ? 1 : 2);
    if (kind === "missing") {
      expect(result.stderr).toContain(`--observations directory does not exist: ${s.observations}`);
      await expect(readFile(output)).rejects.toThrow();
      return;
    }
    const report = JSON.parse(await readFile(output, "utf8"));
    expect(report.verdict.status).toBe(kind === "passing" ? "pass" : "fail");
    if (kind === "passing") expect(report.verdict.reasons).toEqual([]);
    else expect(report.verdict.reasons.length).toBeGreaterThan(0);
    expect(result.stdout).toContain(`Verdict: ${report.verdict.status}`);
    expect(Object.keys(report.criteria).sort()).toEqual([...IDS].sort());
    expect(report.unreadable).toBe(kind === "unreadable" ? 3 : 0);
    expect(result.stdout).toContain("Criterion");
    if (kind === "empty") {
      expect(Object.values(report.criteria).map((c: any) => c.status)).toEqual(IDS.map(() => "not-observed"));
      expect(Object.values(report.criteria).every((c: any) => c.observed === 0)).toBe(true);
    } else if (kind === "fixtures") {
      for (const id of ["G1", "G2", "G11"]) expect(report.criteria[id]).toMatchObject({ status: "ok", observed: 3, violationCount: 0 });
    }
  }, 30_000);
});
