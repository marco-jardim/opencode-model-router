// The cpx e2e G8 oracle reads each v2 observation stream in write order and refuses a service clock that moves backwards.
// An executor git call lists the repository's drivers (one git process, #162/#184) before its own process. Its
// preparation span starts at the call's own clock, so it must be written before that listing: a row another operation
// writes during the listing would otherwise precede it with a later clock (OpenCode 2.4.6 smoke, 2026-12-09).
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createV2Observations, type ServiceIdentity } from "../../src/compat/v2-observations";
import { createGitRunner, withRepositoryDrivers } from "../../src/executor/git";
import { serviceObservation } from "../../src/executor/observations";
import { gitEnvironment, gitExecutable } from "../../src/router/git-tools";
import { servicePairs } from "../helpers/service-observations";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "router-git-service-order-"));
  const git = (...args: string[]) => execFileSync(gitExecutable(), ["-c", "gc.auto=0", "-c", "maintenance.auto=false", ...args],
    { cwd: root, env: gitEnvironment(), encoding: "utf8" });
  git("init", "-q", "-b", "main");
  for (const [key, value] of [["user.email", "test@example.invalid"], ["user.name", "Test"]] as const) git("config", key, value);
  writeFileSync(join(root, "file.txt"), "first\n");
  git("add", "file.txt");
  git("commit", "-qm", "initial");
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const identity: ServiceIdentity = { planId: "p1", taskId: null, attempt: null, phaseId: "1.1", entryId: "i-1",
  taskIds: ["1.1.1"], component: "fast-forward", candidate: null };

describe("executor git service observations", () => {
  it("writes a call's preparation row before its driver listing, so a concurrent row cannot precede it", async () => {
    const lines: string[] = [];
    const sink = createV2Observations({ write: line => { lines.push(line); } });
    let tick = 0;
    const observation = serviceObservation(sink, () => identity, () => ++tick);
    expect(observation).toBeDefined();
    const runner = withRepositoryDrivers(createGitRunner({ mode: "hardened", toplevel: root }), root);
    const service = observation!.execution("merge");
    const pending = runner.run(["rev-parse", "HEAD"], { cwd: root, timeoutMs: 60_000, ...(service === undefined ? {} : { service }) });
    // Another operation of the same plan writes to the sink while this call lists the repository's drivers.
    observation!.start("service-prep", "concurrent")?.end("completed");
    const result = await pending;
    service?.end(result.code === 0 ? "pass" : "fail");
    sink.close();
    expect(result.code).toBe(0);
    const rows = servicePairs(lines);
    const clocks = rows.map(row => row.clockMs);
    expect(clocks, "service clock in write order").toEqual([...clocks].sort((a, b) => a - b));
    const order = rows.map(row => `${row.stage}:${row.action}`);
    expect(order.indexOf("process-preparation:start")).toBe(0);
    expect(order.indexOf("process-preparation:start")).toBeLessThan(order.indexOf("concurrent:start"));
    expect(order.filter(entry => entry === "process-preparation:start"), "one preparation span per call").toHaveLength(1);
    expect(rows.filter(row => row.spanKind === "service" && row.action === "end")).toMatchObject([{ stage: "merge", result: "pass" }]);
  });
});
