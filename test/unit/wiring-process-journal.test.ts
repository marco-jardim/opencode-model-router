import { describe, expect, it, vi } from "vitest";
import { createVerificationWiring, journaledOptions, type PreparedVerification } from "../../src/verify/wiring";
import type { RouterConfig } from "../../src/router/config";
import type { ExecOptions, ProcessJournal, SpawnedProcess } from "../../src/verify/types";

// #189 R2-pre-2: buildGateDeps records the roots its check seams spawn when a plan task's prepared verification carries a
// process journal; real processes, so the hooks are the ones exec.ts calls.

const cfg = {
  activePreset: "alpha",
  defaultTier: "medium",
  rules: [],
  presets: { alpha: { fast: { model: "p/fast-m" }, heavy: { model: "p/heavy-m" } } },
} as RouterConfig;

function journal(): { j: ProcessJournal; events: string[] } {
  const events: string[] = [];
  return {
    events,
    j: {
      spawned: (root, command) => { events.push(`spawned ${root.pid} ${command}`); },
      exited: (root) => { events.push(`exited ${root.pid}`); },
      settled: (root) => { events.push(`settled ${root.pid}`); },
    },
  };
}

function prepared(processJournal?: ProcessJournal): PreparedVerification {
  return {
    changedFiles: [], changeBaseline: "unavailable", reference: { kind: "none", reason: "test" }, snapshot: undefined,
    ...(processJournal === undefined ? {} : { processJournal }),
  };
}

const wiring = () => createVerificationWiring({ client: {}, directory: process.cwd(), getConfig: () => cfg, logger: { warn: () => undefined } });
const PID_SCRIPT = "process.stdout.write(String(process.pid))";

describe("#189 R2-pre-2: buildGateDeps journals the roots of its check seams", () => {
  it("with prepared.processJournal, the shell seam records the shell command and the argv seam the executable, each dropped at settle", async () => {
    const { j, events } = journal();
    const deps = wiring().buildGateDeps(undefined, undefined, prepared(j));
    const command = `"${process.execPath}" -e "${PID_SCRIPT}"`;
    expect((await deps.deterministic.exec(command, { timeoutMs: 30_000 })).code).toBe(0);
    expect(events).toHaveLength(3);
    const shellRoot = /^spawned (\d+) (.*)$/.exec(events[0] ?? "");
    expect(shellRoot?.[2]).toBe(command);
    expect(events.slice(1)).toEqual([`exited ${shellRoot?.[1]}`, `settled ${shellRoot?.[1]}`]);
    const argv = deps.deterministic.argv;
    if (argv === undefined) throw new Error("the gate deps carry no argv seam");
    const r = await argv(process.execPath, ["-e", PID_SCRIPT], { timeoutMs: 30_000 });
    expect(events.slice(3)).toEqual([`spawned ${r.stdout} ${process.execPath}`, `exited ${r.stdout}`, `settled ${r.stdout}`]);
  }, 30_000);

  it("without a journal the plain seams still forward a caller's own spawn hooks (and record nothing)", async () => {
    const deps = wiring().buildGateDeps(undefined, undefined, prepared());
    const seen: string[] = [];
    const r = await deps.deterministic.exec(`"${process.execPath}" -e "0"`, {
      timeoutMs: 30_000, onSpawn: () => { seen.push("spawn"); }, onSettle: () => { seen.push("settle"); },
    });
    expect(r.code).toBe(0);
    expect(seen).toEqual(["spawn", "settle"]);
  }, 30_000);

  it("journaledOptions keeps the caller's options and hooks; a throwing caller hook never stops the journal", () => {
    const { j, events } = journal();
    const settle = vi.fn();
    const opts: ExecOptions = { cwd: "/w", timeoutMs: 5, onSpawn: () => { throw new Error("caller hook"); }, onSettle: settle };
    const merged = journaledOptions(opts, j, "npm test");
    expect(merged).toMatchObject({ cwd: "/w", timeoutMs: 5 });
    const root: SpawnedProcess = { pid: 7, startedAtMs: 1, pgid: null, deadlineMs: 5 };
    merged.onSpawn?.(root);
    merged.onExit?.(root, 3);
    merged.onSettle?.(root);
    expect(settle).toHaveBeenCalledWith(root);
    expect(events).toEqual(["spawned 7 npm test", "exited 7", "settled 7"]);
    const bare = journaledOptions(undefined, j, "x");
    bare.onSpawn?.(root);
    bare.onSettle?.({ ...root, pid: 8 });
    expect(events.slice(3)).toEqual(["spawned 7 x", "settled 8"]);
    const throwing = (): void => { throw new Error("caller hook"); };
    const callerThrows = journaledOptions({ onSettle: throwing, onExit: throwing }, j, "y");
    callerThrows.onExit?.(root, 4);
    callerThrows.onSettle?.(root);
    expect(events.slice(5)).toEqual(["exited 7", "settled 7"]);
  });
});
