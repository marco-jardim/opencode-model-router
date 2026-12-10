import { describe, expect, it } from "vitest";

import { buildVerifyTimeline, firstWaveRows } from "../smoke/helpers/cpx-verify-timeline";

const at = (ms: number): string => new Date(ms).toISOString();
const line = (value: object): string => JSON.stringify(value);
const ledger = (ms: number, seq: number, tasks: object[]): string =>
  line({ family: "scheduler", planId: "throughput", parentSessionID: "ses_root", action: "ledger", state: { ledgerSeq: seq, tasks }, v: 1, stream: "s1", seq, at: ms });
const span = (ms: number, seq: number, taskId: string, stage: string, operationId: string, action: "start" | "end", durationMs = 0, result: string | null = null): string =>
  line({ planId: "throughput", taskId, attempt: 1, phaseId: null, entryId: null, taskIds: [taskId], component: "verify", candidate: null,
    family: "service", spanKind: stage === "verification-slot" ? "service-wait" : "service-prep", stage, operationId, action,
    clockMs: 0, durationMs, result, v: 1, stream: "s1", seq, at: ms });
const task = (id: string, state: string, slot: string | null): object => ({ id, state, kind: "task", phase: "1.1", slot, attempts: [{ n: 1 }] });

const stream = [
  ledger(1_000, 1, [task("1.1.1", "running", "slot-1"), task("1.2.1", "running", "slot-2")]),
  ledger(2_000, 2, [task("1.1.1", "verifying", "slot-1"), task("1.2.1", "verifying", "slot-2")]),
  span(2_100, 3, "1.1.1", "slot-snapshot", "service-1", "start"),
  span(2_400, 4, "1.1.1", "slot-snapshot", "service-1", "end", 300, "completed"),
  span(2_500, 5, "1.1.1", "verification-slot", "service-2", "start"),
  span(2_600, 6, "1.2.1", "verification-slot", "service-3", "start"),
  span(2_700, 7, "1.2.1", "verification-slot", "service-3", "end", 100, "acquired"),
  span(3_500, 8, "1.1.1", "verification-slot", "service-2", "end", 1_000, "acquired"),
  span(4_000, 9, "1.1.1", "grader-startup", "service-4", "start"),
  span(4_600, 10, "1.1.1", "grader-startup", "service-4", "end", 600, "completed"),
  span(4_600, 11, "1.1.1", "grading", "service-5", "start"),
  "{\"unsealed tail",
  ledger(6_000, 12, [task("1.1.1", "integrated", null), task("1.2.1", "verifying", "slot-2")]),
  line({ family: "scheduler", planId: "throughput", parentSessionID: "ses_root", action: "slot-release-complete",
    state: { detail: { slot: "slot-1", result: "released" } }, v: 1, stream: "s1", seq: 13, at: 6_100 }),
].join("\n");

const timeline = buildVerifyTimeline({
  planId: "throughput",
  observationFiles: [{ file: "1-a.jsonl", text: stream }],
  outcomeTimings: [
    { kind: "dispatch-timing", callID: "executor:throughput:1.1.1#1:abc", endedAt: 1_500 },
    { kind: "dispatch-timing", callID: "executor:throughput:1.2.1#1:def", endedAt: 1_700 },
    { kind: "dispatch-timing", callID: "executor:resilience:1.1.1#1:ghi", endedAt: 1_100 },
  ],
  ledgerEvents: [{ type: "attempt-verdict", taskId: "1.1.1", n: 1, verdict: "pass", ref: "checker:heavy", seq: 20, at: at(5_000) }],
  logicalCores: 16,
});

describe("cpx-e2e verification timeline", () => {
  it("joins every observed point of an attempt that ran through grading, integration and slot release", () => {
    expect(timeline.rows.map(row => `${row.taskId}#${row.attempt}`)).toEqual(["1.1.1#1", "1.2.1#1"]);
    expect(timeline.rows[0]).toEqual({
      taskId: "1.1.1", attempt: 1,
      childEndedAt: at(1_500),
      verifyingAt: at(2_000),
      slotSnapshot: { startAt: at(2_100), durationMs: 300, result: "completed", count: 1 },
      verificationSlot: { startAt: at(2_500), waitedMs: 1_000, result: "acquired", heldMs: null, count: 1 },
      graderStartup: { startAt: at(4_000), durationMs: 600, result: "completed", count: 1 },
      graderDispatchAt: at(4_000),
      gradingStartAt: at(4_600),
      verdictAt: at(5_000), verdict: "pass",
      integratedAt: at(6_000),
      slotReleasedAt: at(6_100),
    });
    expect(timeline.sources).toEqual({ observationFiles: 1, observationRecords: 13, unparsedLines: 1, outcomeTimings: 3, ledgerEvents: 1 });
    expect(timeline.logicalCores).toBe(16);
  });

  it("writes null for a span the run did not emit, and lists the reason once instead of estimating it", () => {
    const row = timeline.rows[1]!;
    expect(row.childEndedAt).toBe(at(1_700));
    expect(row.verifyingAt).toBe(at(2_000));
    expect(row.slotSnapshot).toBeNull();
    expect(row.verificationSlot).toEqual({ startAt: at(2_600), waitedMs: 100, result: "acquired", heldMs: null, count: 1 });
    expect([row.graderStartup, row.graderDispatchAt, row.gradingStartAt, row.verdictAt, row.verdict, row.integratedAt, row.slotReleasedAt])
      .toEqual([null, null, null, null, null, null, null]);
    expect(Object.keys(timeline.nullReasons).sort()).toEqual(["graderDispatchAt", "graderStartup", "gradingStartAt", "integratedAt",
      "maxConcurrentVerifications", "slotReleasedAt", "slotSnapshot", "verdict", "verdictAt", "verificationSlot.heldMs"]);
    expect(timeline.nullReasons.slotSnapshot).toContain("src/verify/plan-task.ts:608");
    expect(timeline.maxConcurrentVerifications).toBeNull();
    expect(firstWaveRows(timeline, 1).map(r => r.taskId)).toEqual(["1.1.1"]);
  });
});
