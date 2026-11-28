/**
 * #108 slice 3: the `gd_` handle store (diff-handles.ts) and the pure parts of an expansion: determinism, per-session handles,
 * both LRU caps, the idle TTL (injected clock), forgetting a session, collisions, the `lines` parser and the line window.
 */
import { describe, expect, it, vi } from "vitest";
import {
  createHandleStore, cutBytes, expandable, forgetHandles, HANDLE_RE, HANDLE_TTL_MS, handleKey, isBlobId, isWellFormedExpansion, lookupHandle,
  MAX_EXPANSION_BYTES, MAX_EXPANSION_LINES,
  MAX_HANDLES, MAX_HANDLES_PER_SESSION, mintHandle, parseLineRange, renderExpansion, sideProblem, splitLines, type HandleSpec, type HandleTarget,
} from "../../src/router/diff-handles";

const A = "a".repeat(40);
const B = "b".repeat(40);
const spec = (overrides: Partial<HandleSpec> = {}): HandleSpec => ({
  sessionID: "s1", via: { kind: "workRoot", workRoot: "/w" }, toplevel: "/w", status: "M",
  old: { path: "src/a.ts", oid: A, mode: "100644" }, new: { path: "src/a.ts", oid: B, mode: "100644", worktree: false }, ...overrides,
});
const nth = (i: number, overrides: Partial<HandleSpec> = {}) => spec({ old: { path: `f${i}.ts`, oid: A, mode: "100644" }, new: { path: `f${i}.ts`, oid: B, mode: "100644", worktree: false }, ...overrides });

describe("handle store (#108 slice 3)", () => {
  it("mints gd_ + 10 lowercase hex, deterministically, and changes with every part of the file version", () => {
    const store = createHandleStore();
    const handle = store.mint(spec())!;
    expect(handle).toMatch(HANDLE_RE);
    expect(store.mint(spec())).toBe(handle);
    expect(store.size("s1")).toBe(1);
    const variants: Partial<HandleSpec>[] = [
      { new: { path: "src/a.ts", oid: "c".repeat(40), mode: "100644", worktree: false } },
      { old: { path: "src/a.ts", oid: "d".repeat(40), mode: "100644" } },
      { new: { path: "src/a.ts", oid: B, mode: "100755", worktree: false } },
      { status: "R", old: { path: "src/old.ts", oid: A, mode: "100644" } },
      { toplevel: "/other" },
      { scope: "pkg" },
      { via: { kind: "root", value: "lib", root: "/w", repository: "/w", workRoot: "/x" } },
      { new: { path: "src/a.ts", mode: "100644", worktree: true }, worktreeStat: { size: "1", mtimeNs: "2", ino: "3" } },
    ];
    const seen = new Set([handle]);
    for (const variant of variants) seen.add(store.mint(spec(variant))!);
    expect(seen.size).toBe(variants.length + 1);
    // A working-tree side: its lstat is part of the version (an edit with equal counts gets a new handle).
    const edited = store.mint(spec({ new: { path: "src/a.ts", mode: "100644", worktree: true }, worktreeStat: { size: "1", mtimeNs: "9", ino: "3" } }));
    expect(seen.has(edited!)).toBe(false);
    expect(handleKey(spec())).toBe(handleKey(spec()));
  });

  it("handles are per session (a keyed digest of the session too) and looked up by session only", () => {
    const store = createHandleStore();
    const one = store.mint(spec())!;
    const two = store.mint(spec({ sessionID: "s2" }))!;
    expect(two).not.toBe(one);
    expect(store.lookup("s1", one)?.new?.oid).toBe(B);
    expect(store.lookup("s2", one)).toBeUndefined();
    expect(store.lookup("s1", two)).toBeUndefined();
    // Another process (store) has another key: the same version gets another handle.
    expect(createHandleStore().mint(spec())).not.toBe(one);
  });

  it("keeps at most 1024 handles per session, least recently used (minted or expanded) dropped first", () => {
    const store = createHandleStore();
    const first = store.mint(nth(0))!;
    const second = store.mint(nth(1))!;
    for (let i = 2; i < MAX_HANDLES_PER_SESSION; i++) store.mint(nth(i));
    expect(store.size("s1")).toBe(MAX_HANDLES_PER_SESSION);
    expect(store.lookup("s1", first)).toBeDefined(); // an expansion is a use: `first` is now the most recent
    store.mint(nth(MAX_HANDLES_PER_SESSION));
    expect(store.size("s1")).toBe(MAX_HANDLES_PER_SESSION);
    expect(store.lookup("s1", second)).toBeUndefined();
    expect(store.lookup("s1", first)).toBeDefined();
    // Another session is not touched by this one's cap.
    store.mint(nth(0, { sessionID: "s2" }));
    expect(store.size("s2")).toBe(1);
  });

  it("keeps at most 16384 handles overall, across sessions, least recently used first", () => {
    const store = createHandleStore();
    const sessions = MAX_HANDLES / MAX_HANDLES_PER_SESSION;
    let oldest: string | undefined;
    for (let s = 0; s < sessions; s++) {
      for (let i = 0; i < MAX_HANDLES_PER_SESSION; i++) {
        const handle = store.mint(nth(i, { sessionID: `s${s}` }));
        oldest ??= handle;
      }
    }
    expect(store.size()).toBe(MAX_HANDLES);
    store.mint(nth(0, { sessionID: "late" }));
    expect(store.size()).toBe(MAX_HANDLES);
    expect(store.lookup("s0", oldest!)).toBeUndefined();
    expect(store.size("s0")).toBe(MAX_HANDLES_PER_SESSION - 1);
    expect(store.size("late")).toBe(1);
  });

  it("a handle unused for 2 hours is gone (swept lazily); a use restarts its clock", () => {
    let now = 1_000_000;
    const store = createHandleStore({ now: () => now });
    const kept = store.mint(nth(1))!;
    const dropped = store.mint(nth(2))!;
    now += HANDLE_TTL_MS - 1;
    expect(store.lookup("s1", kept)).toBeDefined();
    now += 1;
    expect(store.lookup("s1", dropped)).toBeUndefined();
    expect(store.lookup("s1", kept)).toBeDefined();
    now += HANDLE_TTL_MS;
    expect(store.lookup("s1", kept)).toBeUndefined();
    expect(store.size()).toBe(0);
  });

  it("forget drops one session's handles only; forgetHandles does so in the process store", () => {
    const store = createHandleStore();
    store.mint(nth(1));
    const other = store.mint(nth(1, { sessionID: "s2" }))!;
    store.forget("s1");
    expect(store.size("s1")).toBe(0);
    expect(store.lookup("s2", other)).toBeDefined();
    const id = `forget-${Date.now()}`;
    const handle = mintHandle(spec({ sessionID: id }))!;
    expect(lookupHandle(id, handle)).toBeDefined();
    forgetHandles(id);
    expect(lookupHandle(id, handle)).toBeUndefined();
  });

  it("a handle already held by another file version of the session is never reassigned: the newcomer gets none", () => {
    const log = vi.fn();
    const store = createHandleStore({ digest: () => "0123456789", log });
    const first = store.mint(nth(1));
    expect(first).toBe("gd_0123456789");
    expect(store.mint(nth(2))).toBeUndefined();
    expect(log).toHaveBeenCalledTimes(1);
    expect(store.lookup("s1", "gd_0123456789")?.new?.path).toBe("f1.ts");
    // The same version again is not a collision; another session holds its own.
    expect(store.mint(nth(1))).toBe(first);
    expect(store.mint(nth(2, { sessionID: "s2" }))).toBe("gd_0123456789");
    // A digest that is not 10 lowercase hex characters never becomes a handle.
    expect(createHandleStore({ digest: () => "XYZ" }).mint(spec())).toBeUndefined();
  });

  it("sides: which can be expanded, and only a full non-zero blob id ever counts", () => {
    const target = (overrides: Partial<HandleTarget>): HandleTarget => ({ toplevel: "/w", status: "M", ...overrides });
    expect(isBlobId(A)).toBe(true);
    expect(isBlobId("0".repeat(40))).toBe(false);
    expect(isBlobId("a".repeat(39))).toBe(false);
    expect(isBlobId("e".repeat(64))).toBe(true);
    expect(isBlobId(undefined)).toBe(false);
    const worktree = target({ old: { path: "a", oid: A, mode: "100644" }, new: { path: "a", mode: "100644", worktree: true } });
    expect(sideProblem(worktree, "new")).toBe("worktree");
    expect(sideProblem(worktree, "old")).toBeUndefined();
    expect(expandable(worktree)).toBe(true);
    expect(expandable(target({ status: "A", new: { path: "a", mode: "100644", worktree: true } }))).toBe(false);
    expect(sideProblem(target({ new: { path: "l", oid: B, mode: "120000", worktree: false } }), "new")).toBe("symlink");
    expect(sideProblem(target({ new: { path: "s", oid: B, mode: "160000", worktree: false } }), "new")).toBe("submodule");
    expect(sideProblem(target({ binary: true, new: { path: "b", oid: B, mode: "100644", worktree: false } }), "new")).toBe("binary");
    expect(sideProblem(target({ status: "D", old: { path: "d", oid: A, mode: "100644" } }), "new")).toBe("absent");
  });
});

describe("lines parser (#108 slice 3)", () => {
  it('accepts "a" and "a-b" with 1 <= a <= b <= 9999999, nothing else', () => {
    expect(parseLineRange("1")).toEqual({ start: 1 });
    expect(parseLineRange("10-40")).toEqual({ start: 10, end: 40 });
    expect(parseLineRange("7-7")).toEqual({ start: 7, end: 7 });
    expect(parseLineRange("9999999")).toEqual({ start: 9_999_999 });
    for (const bad of ["", "0", "0-3", "5-4", "-3", "3-", "1-2-3", " 1-2", "1 - 2", "01", "1.5", "a-b", "10000000", "1-10000000", "1,2", "1-2\n"]) {
      expect(parseLineRange(bad), JSON.stringify(bad)).toBeUndefined();
    }
  });

  it("a well-formed expansion: a gd_ handle, lines as parsed, side new or old; anything else is not", () => {
    expect(isWellFormedExpansion({ handle: "gd_3f9a1c2b0e" })).toBe(true);
    expect(isWellFormedExpansion({ handle: "gd_3f9a1c2b0e", lines: "3-9", side: "old", force: true })).toBe(true);
    for (const args of [{}, { handle: "x" }, { handle: `gd_${"a".repeat(100 * 1024)}` }, { handle: "GD_3F9A1C2B0E" }, { handle: 7 },
      { handle: "gd_3f9a1c2b0e", lines: "0-3" }, { handle: "gd_3f9a1c2b0e", lines: 5 }, { handle: "gd_3f9a1c2b0e", side: "both" }]) {
      expect(isWellFormedExpansion(args), JSON.stringify(args).slice(0, 80)).toBe(false);
    }
  });

  it("splits at LF, keeps a CR with its line, and counts a last line without LF", () => {
    expect(splitLines("")).toEqual([]);
    expect(splitLines("a\nb\n")).toEqual(["a", "b"]);
    expect(splitLines("a\r\nb")).toEqual(["a\r", "b"]);
    expect(splitLines("\n")).toEqual([""]);
  });
});

describe("line window (#108 slice 3)", () => {
  const text = Array.from({ length: 900 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
  const base = { handle: "gd_3f9a1c2b0e", side: "new" as const, path: "src/a.ts", oid: "1a2b3c4d5e6f".padEnd(40, "0"), text, redact: (line: string) => line };
  const ok = (result: ReturnType<typeof renderExpansion>) => {
    if (!result.ok) throw new Error(result.reason);
    return result.text;
  };

  it("one header line, then exactly lines a..b, each with LF", () => {
    const out = ok(renderExpansion({ ...base, range: { start: 10, end: 40 } }));
    const lines = out.split("\n");
    expect(lines[0]).toBe("[router_git] gd_3f9a1c2b0e new src/a.ts @ 1a2b3c4d5e6f, lines 10-40 of 900");
    expect(lines.slice(1, -1)).toEqual(Array.from({ length: 31 }, (_, i) => `line ${i + 10}`));
    expect(out.endsWith("line 40\n")).toBe(true);
  });

  it("at most 400 lines, then where to continue; without lines it starts at line 1", () => {
    const out = ok(renderExpansion({ ...base, range: { start: 10, end: 900 } }));
    expect(out.split("\n")[0]).toBe("[router_git] gd_3f9a1c2b0e new src/a.ts @ 1a2b3c4d5e6f, lines 10-409 of 900");
    expect(out.trimEnd().split("\n").at(-1)).toBe("[router_git] lines 10-409 of 900 shown; call again with lines 410-900");
    expect(out.split("\n").filter(line => line.startsWith("line "))).toHaveLength(MAX_EXPANSION_LINES);
    const all = ok(renderExpansion(base));
    expect(all.split("\n")[0]).toContain(", lines 1-400 of 900");
    expect(all).toContain("call again with lines 401-900");
  });

  it("at most 16 KiB of whole lines; one longer line is cut there with a marker", () => {
    const wide = Array.from({ length: 50 }, (_, i) => `${i}`.padEnd(1000, "w")).join("\n");
    const out = ok(renderExpansion({ ...base, text: wide }));
    const body = out.split("\n").slice(1, -1).filter(line => !line.startsWith("[router_git]"));
    expect(body.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0)).toBeLessThanOrEqual(MAX_EXPANSION_BYTES);
    expect(body).toHaveLength(16);
    expect(out).toContain("[router_git] lines 1-16 of 50 shown; call again with lines 17-50");
    const long = ok(renderExpansion({ ...base, text: `${"é".repeat(20_000)}\nnext\n` }));
    const [header, first, marker, more] = long.split("\n");
    expect(header).toContain(", lines 1-1 of 2");
    expect(Buffer.byteLength(`${first!}\n`)).toBeLessThanOrEqual(MAX_EXPANSION_BYTES); // with its LF
    expect(first).toBe("é".repeat(8191));
    expect(marker).toBe(`[router_git] line 1 is longer than ${MAX_EXPANSION_BYTES} bytes; cut there`);
    expect(more).toBe("[router_git] lines 1-1 of 2 shown; call again with lines 2-2");
  });

  it("a start past the end is refused; an end past it is clipped and the header says so", () => {
    expect(renderExpansion({ ...base, range: { start: 901, end: 950 } })).toEqual({ ok: false, reason: "gd_3f9a1c2b0e: lines 901-950 start past the end of src/a.ts (it has 900 lines)" });
    expect(renderExpansion({ ...base, text: "one\n", range: { start: 2 } })).toEqual({ ok: false, reason: "gd_3f9a1c2b0e: lines 2 start past the end of src/a.ts (it has 1 line)" });
    const out = ok(renderExpansion({ ...base, range: { start: 899, end: 5000 } }));
    expect(out).toBe("[router_git] gd_3f9a1c2b0e new src/a.ts @ 1a2b3c4d5e6f, lines 899-900 of 900 (5000 is past the end)\nline 899\nline 900\n");
    expect(ok(renderExpansion({ ...base, text: "" }))).toBe("[router_git] gd_3f9a1c2b0e new src/a.ts @ 1a2b3c4d5e6f, empty (0 lines)\n");
  });

  it("a cut never splits a character and keeps a genuine trailing U+FFFD of the content", () => {
    expect(cutBytes("abc", 10)).toBe("abc");
    expect(cutBytes("aé", 2)).toBe("a");
    expect(cutBytes("a\u{1F600}b", 4)).toBe("a");
    expect(cutBytes("a\u{1F600}b", 5)).toBe("a\u{1F600}");
    expect(cutBytes("ab\uFFFD\uFFFD", 5)).toBe("ab\uFFFD");
    const replacement = ok(renderExpansion({ ...base, text: `${"a".repeat(16_380)}${"\uFFFD".repeat(5)}\n` }));
    const line = replacement.split("\n")[1]!;
    expect(line).toBe(`${"a".repeat(16_380)}\uFFFD`);
    expect(Buffer.byteLength(`${line}\n`)).toBe(MAX_EXPANSION_BYTES);
  });

  it("keeps CR, redacts each line before it is measured", () => {
    const out = ok(renderExpansion({ ...base, text: "a\r\nurl https://user:pw@host/x\r\n", redact: line => line.replace("user:pw@", "") }));
    expect(out.split("\n").slice(1)).toEqual(["a\r", "url https://host/x\r", ""]);
  });
});
