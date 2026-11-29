// #208/#227: the error and fail-closed paths of the offline Git LFS restore (src/executor/lfs-restore.ts), on real files with a
// scripted git: what each failure leaves (pointer files, a warning, `left`) and that nothing is written where it must not be.
// The main behaviour is in executor-lfs-restore.test.ts; this file adds the `readFile` seam and scripted git answers.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LFS_LEFT_PATHS_MAX, matchesLfsFetchPattern, restoreLocalLfsObjects } from "../../src/executor/lfs-restore";
import type { ProcessResult } from "../../src/executor/types";

vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, rename: vi.fn(actual.rename), rm: vi.fn(actual.rm), readFile: vi.fn(actual.readFile) };
});

const WIN = process.platform === "win32";
const sha256 = (b: string) => createHash("sha256").update(b).digest("hex");
const blobId = (text: string, algo: "sha1" | "sha256") => createHash(algo).update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest("hex");
const pointerText = (content: string) => `version https://git-lfs.github.com/spec/v1\noid sha256:${sha256(content)}\nsize ${Buffer.byteLength(content)}\n`;
const result = (stdout: string, code: number | null = 0, stderr = code === 0 ? "" : "fatal: scripted"): ProcessResult =>
  ({ code, signal: null, stdout, stderr, truncated: false, durationMs: 0 });
const failure = (code: string) => Object.assign(new Error(`${code}: scripted failure`), { code });
const STAY = "its LFS files stay pointer files (`git lfs checkout` there restores them)";

let base = "";
let top = "";
let common = "";
let hooksFile = "";
let prefix: string[] = [];
/** The index: path -> the pointer text git stored (the blob). */
let index: Map<string, string>;
/** The repository's object format: the ids `ls-files -s` prints. */
let objectFormat: "sha1" | "sha256";
/** Config records as `git config -z --get-regexp` prints them: `key\nvalue`, or a bare `key` for a key without a value. */
let config: string[];
let calls: string[][];
/** A scripted answer to one call, before the defaults; `n` counts the calls of the same subcommand (1-based). */
let answer: ((sub: string[], n: number) => ProcessResult | Promise<ProcessResult> | undefined) | undefined;

const listing = (): string => [...index].map(([path, text]) => `100644 ${blobId(text, objectFormat)} 0\t${path}\0`).join("");

function git(args: readonly string[]): Promise<ProcessResult> {
  expect(args.slice(0, prefix.length)).toEqual(prefix);
  const sub = args.slice(prefix.length);
  calls.push(sub);
  const scripted = answer?.(sub, calls.filter(c => c[0] === sub[0]).length);
  if (scripted !== undefined) return Promise.resolve(scripted);
  switch (sub[0]) {
    case "config": return Promise.resolve(config.length === 0 ? result("", 1) : result(config.map(r => `${r}\0`).join("")));
    case "ls-files": return Promise.resolve(result(listing()));
    case "rev-parse": return Promise.resolve(result(`${top}\n${common}\n`));
    case "update-index": return Promise.resolve(result(""));
    default: throw new Error(`unexpected git ${sub.join(" ")}`);
  }
}
const subs = () => calls.map(c => c[0]);
const rehashes = () => calls.filter(c => c[0] === "update-index" && c[1] === "--").map(c => c.slice(2));
const restore = (o = {}) => restoreLocalLfsObjects(git, { prefix, cwd: top }, o);

/** A tracked LFS file whose work tree copy is the pointer git wrote; its object is in the local LFS store unless `store` is false. */
function lfsFile(path: string, content: string, o: { store?: boolean } = {}): string {
  const text = pointerText(content);
  index.set(path, text);
  const target = join(top, ...path.split("/"));
  mkdirSync(join(target, ".."), { recursive: true });
  writeFileSync(target, text);
  if (o.store !== false) {
    const oid = sha256(content);
    const dir = join(common, "lfs", "objects", oid.slice(0, 2), oid.slice(2, 4));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, oid), content);
  }
  return text;
}
const read = (path: string) => readFileSync(join(top, ...path.split("/")), "utf8");
const leftovers = (dir = top) => readdirSync(dir, { recursive: true }).map(String).filter(name => name.includes(".omr-lfs-"));

beforeEach(() => {
  // The real path, so a `-C` directory that does not exist resolves under the same spelling as the work tree.
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "omr-lfs-cov-")));
  top = join(base, "wt");
  common = join(base, "common");
  hooksFile = join(base, "hooks-off");
  mkdirSync(top);
  mkdirSync(common);
  writeFileSync(hooksFile, "");
  prefix = ["-c", `core.hooksPath=${hooksFile}`, "--git-dir=/g", "--work-tree=/w"];
  index = new Map();
  objectFormat = "sha1";
  config = ["filter.lfs.process\ngit-lfs filter-process"];
  calls = [];
  answer = undefined;
  vi.mocked(fsp.rename).mockReset();
  vi.mocked(fsp.rm).mockReset();
  vi.mocked(fsp.readFile).mockReset();
});
afterEach(() => { rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

describe("restoreLocalLfsObjects: git calls that fail before any file changes (#208)", () => {
  it("a configuration read that fails or is killed refuses the restore before any listing", async () => {
    const text = lfsFile("a.bin", "alpha content\n");
    for (const [code, exit] of [[128, "128"], [null, "unknown"]] as const) {
      calls = [];
      answer = sub => (sub[0] === "config" ? result("", code) : undefined);
      expect(await restore(), exit).toEqual({ restored: [], warning: `local LFS restore in ${top}: git config failed (exit ${exit}); ${STAY}`,
        left: [{ reason: "error", count: null, paths: [], detail: `git config failed (exit ${exit})` }] });
      expect(subs()).toEqual(["config"]);
    }
    expect(read("a.bin")).toBe(text);
  });

  it("a rev-parse that fails, is killed, or names no absolute work tree and common directory leaves every pointer", async () => {
    const text = lfsFile("a.bin", "alpha content\n");
    const unnamed = "git rev-parse did not name the work tree and the common directory";
    for (const [scripted, detail] of [
      [result("", null, ""), "git rev-parse failed (exit unknown)"],
      [result("", 128, "  fatal: not a git repository  \n"), "git rev-parse failed (exit 128): fatal: not a git repository"],
      [result("wt\n.git\n"), unnamed],
      [result(""), unnamed],
    ] as const) {
      calls = [];
      answer = sub => (sub[0] === "rev-parse" ? scripted : undefined);
      expect(await restore(), detail).toEqual({ restored: [], warning: `local LFS restore in ${top}: ${detail}; ${STAY}`,
        left: [{ reason: "error", count: null, paths: [], detail }] });
      expect(subs()).toEqual(["config", "ls-files", "rev-parse"]);
    }
    expect(read("a.bin")).toBe(text);
  });

  it("a listing rejected with a value that is not an Error is reported by its text (fail closed)", async () => {
    const text = lfsFile("a.bin", "alpha content\n");
    answer = sub => (sub[0] === "ls-files" ? Promise.reject("the index is locked") : undefined);
    expect(await restore()).toEqual({ restored: [], warning: `local LFS restore in ${top}: the index is locked; ${STAY}`,
      left: [{ reason: "error", count: null, paths: [], detail: "the index is locked" }] });
    expect(read("a.bin")).toBe(text);
  });

  it("a key listed without a value reads as empty: alone it is no clean filter, beside one it opts nothing out", async () => {
    const text = lfsFile("a.bin", "alpha content\n");
    config = ["filter.lfs.process", "filter.lfs.smudge\ngit-lfs smudge -- %f"];
    expect(await restore()).toEqual({ restored: [] });
    expect(subs()).toEqual(["config"]);
    expect(read("a.bin")).toBe(text);
    config = ["filter.lfs.process", "filter.lfs.clean\ngit-lfs clean -- %f"];
    calls = [];
    expect(await restore()).toEqual({ restored: ["a.bin"] });
    expect(read("a.bin")).toBe("alpha content\n");
  });

  it("a hooks path that is missing or not empty refuses the restore before git runs at all", async () => {
    const text = lfsFile("a.bin", "alpha content\n");
    const refused = `the hooks path ${hooksFile} is not an empty regular file`;
    rmSync(hooksFile);
    expect(await restore()).toEqual({ restored: [], warning: `local LFS restore in ${top}: ${refused}; ${STAY}`,
      left: [{ reason: "error", count: null, paths: [], detail: refused }] });
    writeFileSync(hooksFile, "#!/bin/sh\necho hook\n");
    expect((await restore()).left).toEqual([{ reason: "error", count: null, paths: [], detail: refused }]);
    expect(calls).toEqual([]);
    expect(read("a.bin")).toBe(text);
  });
});

describe("restoreLocalLfsObjects: entries that are never restored (#208)", () => {
  it("an index path outside the work tree, a missing or oversized work tree file and a file under a link are never written", async () => {
    lfsFile("a.bin", "alpha content\n");
    // `..` and an empty segment: git never lists them, a crafted index could; the pointer outside the work tree stays.
    const escaped = lfsFile("../escaped.bin", "outside the work tree\n");
    lfsFile("d//e.bin", "empty segment\n");
    lfsFile("gone.bin", "deleted by the agent\n");
    rmSync(join(top, "gone.bin"));
    lfsFile("big.bin", "smudged meanwhile\n");
    const big = "x".repeat(2048);
    writeFileSync(join(top, "big.bin"), big);
    // A pointer reached through a directory link: its parent does not resolve to itself.
    const outside = join(base, "outside");
    mkdirSync(outside);
    const linked = pointerText("through a link\n");
    writeFileSync(join(outside, "l.bin"), linked);
    symlinkSync(outside, join(top, "lnk"), "junction");
    lfsFile("lnk/l.bin", "through a link\n");
    // Only a.bin is restored; none of the others is planned, so none is reported as left either.
    expect(await restore()).toEqual({ restored: ["a.bin"] });
    expect(read("a.bin")).toBe("alpha content\n");
    expect(readFileSync(join(base, "escaped.bin"), "utf8")).toBe(escaped);
    expect(read("d/e.bin")).toBe(pointerText("empty segment\n"));
    expect(existsSync(join(top, "gone.bin"))).toBe(false);
    expect(read("big.bin")).toBe(big);
    expect(readFileSync(join(outside, "l.bin"), "utf8")).toBe(linked);
    expect(leftovers(outside)).toEqual([]);
    expect(rehashes()).toEqual([["a.bin"]]);
  });

  it("a SHA-256 repository's index ids are checked with sha256; a live signal is handed to the copy", async () => {
    objectFormat = "sha256";
    lfsFile("a.bin", "alpha content\n");
    const controller = new AbortController();
    expect(await restore({ signal: controller.signal })).toEqual({ restored: ["a.bin"] });
    expect(read("a.bin")).toBe("alpha content\n");
    // The same file listed with a sha1 id in a sha256 listing is no blob of its content: it stays a pointer.
    const text = lfsFile("a.bin", "alpha content\n");
    answer = sub => (sub[0] === "ls-files" ? result(`100644 ${blobId(text, "sha1")}${"0".repeat(24)} 0\ta.bin\0`) : undefined);
    expect(await restore()).toEqual({ restored: [] });
    expect(read("a.bin")).toBe(text);
  });
});

describe("restoreLocalLfsObjects: files that change while it runs (#208, #227)", () => {
  it("a file the agent edits or deletes after it was planned is skipped: nothing is replaced or re-hashed, no warning", async () => {
    lfsFile("a.bin", "alpha content\n");
    lfsFile("b.bin", "beta content\n");
    const real = vi.mocked(fsp.readFile).getMockImplementation();
    if (real === undefined) throw new Error("the readFile seam lost its pass-through");
    // The first read of a file plans it; the second, just before its replacement, sees the agent's change.
    const reads = new Map<string, number>();
    vi.mocked(fsp.readFile).mockImplementation((async (path: Parameters<typeof fsp.readFile>[0], o?: Parameters<typeof fsp.readFile>[1]) => {
      const name = basename(String(path));
      const n = (reads.get(name) ?? 0) + 1;
      reads.set(name, n);
      if (n === 2 && name === "a.bin") writeFileSync(join(top, "a.bin"), "the agent's edit\n");
      if (n === 2 && name === "b.bin") rmSync(join(top, "b.bin"));
      return real(path, o ?? null);
    }) as typeof fsp.readFile);
    expect(await restore()).toEqual({ restored: [] });
    expect(read("a.bin")).toBe("the agent's edit\n");
    expect(existsSync(join(top, "b.bin"))).toBe(false);
    expect(subs()).not.toContain("update-index");
    expect(vi.mocked(fsp.rename)).not.toHaveBeenCalled();
    expect(leftovers()).toEqual([]);
  });

  it("a replaced file whose directory is gone at the rollback is named as not put back, and not counted as a pointer file", async () => {
    lfsFile("d1/a.bin", "alpha content\n");
    const b = lfsFile("d2/b.bin", "beta content\n");
    const real = vi.mocked(fsp.rename).getMockImplementation();
    if (real === undefined) throw new Error("the rename seam lost its pass-through");
    vi.mocked(fsp.rename).mockImplementationOnce(real).mockImplementationOnce(async () => {
      rmSync(join(top, "d1"), { recursive: true, force: true });
      throw failure("EIO");
    });
    expect(await restore()).toEqual({
      restored: [],
      warning: `local LFS restore in ${top}: EIO: scripted failure; ${STAY}; 1 file(s) could not be put back and keep their content: `
        + "d1/a.bin (a link appeared above it)",
      left: [{ reason: "error", count: 1, paths: ["d2/b.bin"], detail: "EIO: scripted failure" }],
    });
    expect(read("d2/b.bin")).toBe(b);
    expect(leftovers()).toEqual([]);
    expect(subs()).not.toContain("update-index");
  });

  it("L2: a removal refused with EPERM or EACCES is retried on Windows only; any other code names the file at once", async () => {
    const real = vi.mocked(fsp.rm).getMockImplementation();
    if (real === undefined) throw new Error("the rm seam lost its pass-through");
    for (const code of ["EPERM", "EACCES", "EIO"]) {
      lfsFile("a.bin", `alpha content ${code}\n`);
      calls = [];
      // The backup kept beside a.bin is refused once, then removable.
      const refused = new Set<string>();
      vi.mocked(fsp.rm).mockImplementation(async (path, o) => {
        const name = basename(String(path));
        if (name.startsWith(".omr-lfs-") && !refused.has(name) && readdirSync(top).includes(name)) {
          refused.add(name);
          throw failure(code);
        }
        return real(path, o);
      });
      const r = await restore();
      expect(r.restored, code).toEqual(["a.bin"]);
      expect(read("a.bin")).toBe(`alpha content ${code}\n`);
      expect(refused.size, code).toBe(1);
      if (WIN && code !== "EIO") {
        expect(r, code).toEqual({ restored: ["a.bin"] });
        expect(leftovers()).toEqual([]);
      } else {
        const left = leftovers();
        expect(left, code).toHaveLength(1);
        expect(r.warning, code).toBe(`local LFS restore in ${top}: restored 1 file(s); 1 temporary file(s) could not be removed: ${join(top, left[0] ?? "")}`);
        rmSync(join(top, left[0] ?? ""));
      }
    }
  });
});

describe("restoreLocalLfsObjects: the re-hash (#208)", () => {
  const names = Array.from({ length: 60 }, (_, n) => `long/${"n".repeat(150)}-${String(n).padStart(2, "0")}.bin`);
  const seed = () => { for (const name of names) lfsFile(name, `content of ${name.slice(-6)}\n`); };

  it("runs in batches of at most 8000 path characters; a failed later batch re-hashes the earlier ones back", async () => {
    seed();
    expect((await restore()).restored).toEqual(names);
    const batches = rehashes();
    expect(batches.length).toBe(2);
    expect(batches.flat()).toEqual(names);
    for (const batch of batches) expect(batch.join(" ").length).toBeLessThanOrEqual(8_000);

    // The second batch fails: every file is put back, and the first batch is re-hashed back to its pointer.
    seed();
    calls = [];
    answer = (sub, n) => (sub[0] === "update-index" && n === 2 ? result("", 128) : undefined);
    const failed = await restore();
    expect(failed).toEqual({ restored: [], warning: `local LFS restore in ${top}: git update-index failed (exit 128): fatal: scripted; ${STAY}`,
      left: [{ reason: "error", count: names.length, paths: names.slice(0, LFS_LEFT_PATHS_MAX), detail: "git update-index failed (exit 128): fatal: scripted" }] });
    expect(rehashes()).toEqual([batches[0], batches[1], batches[0]]);
    for (const name of names) expect(read(name)).toBe(index.get(name));
    expect(leftovers()).toEqual([]);

    // The re-hash back fails too: the warning says the index still records the restored size of the first batch.
    calls = [];
    answer = (sub, n) => (sub[0] === "update-index" && n >= 2 ? result("", 128) : undefined);
    const stuck = await restore();
    expect(stuck.restored).toEqual([]);
    expect(stuck.warning).toBe(`local LFS restore in ${top}: git update-index failed (exit 128): fatal: scripted; ${STAY}; git's index still records `
      + `the restored size of ${(batches[0] ?? []).join(", ")} (git update-index failed (exit 128): fatal: scripted): git status may show them modified`);
    for (const name of names) expect(read(name)).toBe(index.get(name));
  });

  it("from a `-C` directory (also one that does not resolve) update-index gets paths relative to it", async () => {
    for (const dir of ["sub", "gone"]) {
      if (dir === "sub") mkdirSync(join(top, "sub"), { recursive: true });
      lfsFile("d/a.bin", "alpha content\n");
      prefix = ["-C", dir, "-c", `core.hooksPath=${hooksFile}`];
      calls = [];
      expect(await restore(), dir).toEqual({ restored: ["d/a.bin"] });
      expect(rehashes(), dir).toEqual([["../d/a.bin"]]);
      expect(read("d/a.bin")).toBe("alpha content\n");
    }
  });

  it("an index that cannot be read back after the re-hash keeps the restore, with a warning; the backups are removed", async () => {
    lfsFile("a.bin", "alpha content\n");
    answer = (sub, n) => (sub[0] === "ls-files" && n === 2 ? Promise.reject(new Error("index.lock exists")) : undefined);
    expect(await restore()).toEqual({ restored: ["a.bin"],
      warning: `local LFS restore in ${top}: restored 1 file(s), but git's index could not be read back to check them: index.lock exists` });
    expect(read("a.bin")).toBe("alpha content\n");
    expect(leftovers()).toEqual([]);
  });

  it("a changed entry whose --cacheinfo fails and whose pointer cannot be put back: both are named, none is left as a pointer", async () => {
    const a = lfsFile("a.bin", "alpha content\n");
    answer = (sub, n) => {
      if (sub[0] === "ls-files" && n === 2) return result(listing().replace(blobId(a, "sha1"), "f".repeat(40)));
      if (sub[0] === "update-index" && sub[1] === "--cacheinfo") return result("", 1, "error: invalid object");
      return undefined;
    };
    const real = vi.mocked(fsp.rename).getMockImplementation();
    if (real === undefined) throw new Error("the rename seam lost its pass-through");
    vi.mocked(fsp.rename).mockImplementationOnce(real).mockImplementationOnce(async () => { throw failure("EIO"); });
    expect(await restore()).toEqual({
      restored: [],
      warning: `local LFS restore in ${top}: re-hashing changed the index entry of a.bin; ${STAY}; 1 file(s) could not be put back and keep `
        + "their content: a.bin (EIO: scripted failure); the index entry of a.bin could not be restored (git update-index --cacheinfo failed "
        + "(exit 1): error: invalid object)",
    });
    expect(calls.find(c => c.includes("--cacheinfo"))).toEqual(["update-index", "--cacheinfo", `100644,${blobId(a, "sha1")},a.bin`]);
    // It keeps the restored content: the warning names it, and `left` does not count it as a pointer file.
    expect(read("a.bin")).toBe("alpha content\n");
  });
});

describe("restoreLocalLfsObjects: a pointer that cannot be put back (#252)", () => {
  // The file keeps its restored content; its backup holds only the pointer (git's blob of the index entry): it is removed
  // like any temporary file, and named in the warning when it cannot be. Before #252 a failed replacement and a changed
  // entry left it in the work tree, unnamed.
  const stages = ["replacement", "re-hash", "changed entry"] as const;
  const reasons: Record<(typeof stages)[number], string> = {
    "replacement": "EIO: scripted failure",
    "re-hash": "git update-index failed (exit 128): fatal: scripted",
    "changed entry": "re-hashing changed the index entry of a.bin",
  };

  for (const stage of stages) {
    it(`after a failed ${stage}, the backup of a pointer that cannot be put back is removed, else named`, async () => {
      const realRename = vi.mocked(fsp.rename).getMockImplementation();
      const realRm = vi.mocked(fsp.rm).getMockImplementation();
      if (realRename === undefined || realRm === undefined) throw new Error("the rename or rm seam lost its pass-through");
      for (const removable of [true, false]) {
        const a = lfsFile("a.bin", "alpha content\n");
        // A failed replacement needs a second file: its replacement fails after a.bin's succeeded.
        const b = stage === "replacement" ? lfsFile("b.bin", "beta content\n") : undefined;
        calls = [];
        answer = (sub, n) => {
          if (stage === "re-hash" && sub[0] === "update-index") return result("", 128);
          if (stage === "changed entry" && sub[0] === "ls-files" && n === 2) return result(listing().replace(blobId(a, "sha1"), "f".repeat(40)));
          return undefined;
        };
        // a.bin's replacement is the only rename that succeeds: b.bin's replacement and a.bin's put-back fail.
        let renames = 0;
        vi.mocked(fsp.rename).mockImplementation(async (from, to) => {
          if (++renames > 1) throw failure("EIO");
          return realRename(from, to);
        });
        // a.bin's backup (the only file holding its pointer) cannot be removed when `removable` is false.
        const removals: string[] = [];
        vi.mocked(fsp.rm).mockImplementation(async (path, o) => {
          const held = existsSync(path) && readFileSync(path, "utf8") === a;
          if (held) removals.push(String(path));
          if (held && !removable) throw failure("EIO");
          return realRm(path, o);
        });
        const r = await restore();
        const label = `${stage}, removable: ${removable}`;
        const left = leftovers();
        expect(removals, label).toHaveLength(1);
        const backup = removals[0] ?? "";
        expect(basename(backup), label).toMatch(/^\.omr-lfs-[0-9a-f]{12}$/);
        expect(left, label).toEqual(removable ? [] : [basename(backup)]);
        expect(r.restored, label).toEqual([]);
        expect(r.warning, label).toBe(`local LFS restore in ${top}: ${reasons[stage]}; ${STAY}; 1 file(s) could not be put back and keep their `
          + `content: a.bin (EIO: scripted failure)${removable ? "" : `; 1 temporary file(s) could not be removed: ${backup}`}`);
        // a.bin keeps its restored content and is not counted as a pointer file; b.bin was never replaced.
        expect(r.left, label).toEqual(b === undefined ? undefined : [{ reason: "error", count: 1, paths: ["b.bin"], detail: reasons[stage] }]);
        expect(read("a.bin"), label).toBe("alpha content\n");
        if (b !== undefined) expect(read("b.bin"), label).toBe(b);
        for (const name of left) rmSync(join(top, name));
        if (b !== undefined) { rmSync(join(top, "b.bin")); index.delete("b.bin"); }
      }
    });
  }
});

describe("matchesLfsFetchPattern: pattern shapes (#208)", () => {
  it("strips a leading ./, reads a/** as everything below a, and [!x] as a negated class", () => {
    for (const [path, pattern, kind, want] of [
      ["a/b/c.bin", "./a/b", "include", true], ["x/a/b/c.bin", "./a/b", "include", false], ["x/a/b/c.bin", "./a/b", "exclude", true],
      ["a/b/c.bin", "a/**", "include", true], ["b/a/c.bin", "a/**", "include", false], ["b/a/c.bin", "a/**", "exclude", true],
      ["a/b.bin", "[!x].bin", "include", true], ["a/x.bin", "[!x].bin", "include", false], ["a/x.bin", "[!x].bin", "exclude", false],
    ] as const) expect(matchesLfsFetchPattern(path, pattern, kind), `${kind} ${pattern} on ${path}`).toBe(want);
  });
});
