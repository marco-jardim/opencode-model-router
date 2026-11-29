// #208: the executor's offline restore of Git LFS objects already in the local store (src/executor/lfs-restore.ts), on real
// files with a scripted git. The real-git-lfs end-to-end checks are in test/integration/executor-git-lfs.test.ts.
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LFS_LEFT_PATHS_MAX, LFS_LISTING_MAX_BYTES, lfsPointersLeftText, lfsRestoreTarget, matchesLfsFetchPattern, parseLfsPointer,
  restoreLocalLfsObjects,
} from "../../src/executor/lfs-restore";
import type { ProcessResult } from "../../src/executor/types";

vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, rename: vi.fn(actual.rename), writeFile: vi.fn(actual.writeFile), rm: vi.fn(actual.rm) };
});

const WIN = process.platform === "win32";
const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const blobOid = (b: Buffer) => createHash("sha1").update(`blob ${b.length}\0`).update(b).digest("hex");
function pointerOf(content: Buffer, ext = ""): string {
  return `version https://git-lfs.github.com/spec/v1\n${ext}oid sha256:${sha256(content)}\nsize ${content.length}\n`;
}

let base = "";
let top = "";
let common = "";
let hooksFile = "";
let prefix: string[] = [];
/** The index: path -> pointer text git stored (the blob). */
let index: Map<string, { text: string; mode: string }>;
let config: Array<[string, string]>;
let calls: Array<{ sub: string[]; maxOutputBytes?: number }>;
let updateIndexCode = 0;
let listings = 0;
/** Replaces the n-th (1-based) ls-files answer. */
let listingOverride: ((n: number, listed: string) => string) | undefined;
let listingError: Error | undefined;
let onConfig: (() => void) | undefined;

function git(args: readonly string[], o?: { maxOutputBytes?: number }): Promise<ProcessResult> {
  expect(args.slice(0, prefix.length)).toEqual(prefix);
  const sub = args.slice(prefix.length);
  calls.push({ sub, ...(o?.maxOutputBytes === undefined ? {} : { maxOutputBytes: o.maxOutputBytes }) });
  const ok = (stdout: string, code = 0): ProcessResult => ({ code, signal: null, stdout, stderr: code === 0 ? "" : "fatal: scripted", truncated: false, durationMs: 0 });
  switch (sub[0]) {
    case "config": {
      onConfig?.();
      // As git: `--get-regexp` matches the canonical key (section and variable lowercase, subsection as written), case-sensitively.
      const query = new RegExp(sub[sub.indexOf("--get-regexp") + 1] ?? "(?!)");
      const listed = config.filter(([k]) => query.test(k));
      return Promise.resolve(listed.length === 0 ? ok("", 1) : ok(listed.map(([k, v]) => `${k}\n${v}\0`).join("")));
    }
    case "ls-files": {
      if (listingError !== undefined) return Promise.reject(listingError);
      const listed = [...index].map(([path, e]) => `${e.mode} ${blobOid(Buffer.from(e.text))} 0\t${path}\0`).join("");
      return Promise.resolve(ok(listingOverride === undefined ? listed : listingOverride(++listings, listed)));
    }
    case "rev-parse": return Promise.resolve(ok(`${top}\n${common}\n`));
    case "update-index": return Promise.resolve(ok("", sub.includes("--cacheinfo") ? 0 : updateIndexCode));
    default: throw new Error(`unexpected git ${sub.join(" ")}`);
  }
}
const subs = () => calls.map(c => c.sub[0]);
const restore = (o = {}) => restoreLocalLfsObjects(git, { prefix, cwd: top }, o);

/** A tracked LFS file whose work tree copy is the pointer git wrote; `store` puts its object in the local LFS store. */
function lfsFile(path: string, content: string, o: { store?: boolean | string; ext?: string; mode?: string } = {}): string {
  const bytes = Buffer.from(content);
  const text = pointerOf(bytes, o.ext);
  index.set(path, { text, mode: o.mode ?? "100644" });
  const target = join(top, ...path.split("/"));
  mkdirSync(join(target, ".."), { recursive: true });
  writeFileSync(target, text);
  if (o.store !== undefined && o.store !== false) {
    const oid = sha256(bytes);
    const dir = join(common, "lfs", "objects", oid.slice(0, 2), oid.slice(2, 4));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, oid), typeof o.store === "string" ? o.store : bytes);
  }
  return text;
}
const read = (path: string) => readFileSync(join(top, ...path.split("/")), "utf8");
const leftovers = (dir = top) => readdirSync(dir, { recursive: true }).map(String).filter(name => name.includes(".omr-lfs-"));
const failure = (code: string) => Object.assign(new Error(`${code}: scripted rename failure`), { code });

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "omr-lfs-restore-"));
  top = join(base, "wt");
  common = join(base, "common");
  hooksFile = join(base, "hooks-off");
  mkdirSync(top);
  mkdirSync(common);
  writeFileSync(hooksFile, "");
  prefix = ["-c", `core.hooksPath=${hooksFile}`, "--git-dir=/g", "--work-tree=/w"];
  index = new Map();
  config = [["filter.lfs.process", "git-lfs filter-process"]];
  calls = [];
  updateIndexCode = 0;
  listings = 0;
  listingOverride = undefined;
  listingError = undefined;
  onConfig = undefined;
  // mockReset drops any unconsumed once-implementation and restores the pass-through given to vi.fn.
  vi.mocked(fsp.rename).mockReset();
  vi.mocked(fsp.writeFile).mockReset();
  vi.mocked(fsp.rm).mockReset();
});
afterEach(() => { rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

describe("restoreLocalLfsObjects (#208)", () => {
  it("restores verified local objects only; missing, extension, changed and non-canonical pointers stay; git re-hashes the restored paths", async () => {
    lfsFile("a.bin", "alpha content\n", { store: true });
    lfsFile("d/b.bin", "#!/bin/sh\necho beta\n", { store: true, mode: "100755" });
    if (!WIN) chmodSync(join(top, "d", "b.bin"), 0o755);
    const missing = lfsFile("missing.bin", "not in the store\n");
    const ext = lfsFile("ext.bin", "with extension\n", { store: true, ext: `ext-0-foo sha256:${sha256("original")}\n` });
    lfsFile("changed.bin", "changed content\n", { store: true });
    writeFileSync(join(top, "changed.bin"), "the agent's own edit\n");
    const crlfText = lfsFile("crlf.bin", "crlf pointer\n", { store: true }).replaceAll("\n", "\r\n");
    index.set("crlf.bin", { text: crlfText, mode: "100644" });
    writeFileSync(join(top, "crlf.bin"), crlfText);
    const result = await restore();
    expect(result.warning).toBeUndefined();
    expect(result.restored.sort()).toEqual(["a.bin", "d/b.bin"]);
    // #227: only the pointer whose object is not local is reported as left; extension, changed and CRLF pointers are not.
    expect(result.left).toEqual([{ reason: "missing", count: 1, paths: ["missing.bin"] }]);
    expect(read("a.bin")).toBe("alpha content\n");
    expect(read("d/b.bin")).toBe("#!/bin/sh\necho beta\n");
    if (!WIN) expect(statSync(join(top, "d", "b.bin")).mode & 0o777).toBe(0o755);
    expect([read("missing.bin"), read("ext.bin"), read("changed.bin"), read("crlf.bin")]).toEqual([missing, ext, "the agent's own edit\n", crlfText]);
    expect(leftovers()).toEqual([]);
    // M2: the configuration first, then the listings with their own output bound.
    expect(subs()).toEqual(["config", "ls-files", "rev-parse", "update-index", "ls-files"]);
    expect(calls.filter(c => c.sub[0] === "ls-files").map(c => c.maxOutputBytes)).toEqual([LFS_LISTING_MAX_BYTES, LFS_LISTING_MAX_BYTES]);
    expect(LFS_LISTING_MAX_BYTES).toBeGreaterThanOrEqual(64 * 1024 * 1024);
    expect(calls[3]?.sub.slice(0, 2)).toEqual(["update-index", "--"]);
    expect(calls[3]?.sub.slice(2).sort()).toEqual(["a.bin", "d/b.bin"]);
    // L1: temp files are `.omr-lfs-<12 hex>`, not derived from the file name.
    const temps = vi.mocked(fsp.rename).mock.calls.map(([from]) => basename(String(from)));
    expect(temps.length).toBe(2);
    for (const name of temps) expect(name).toMatch(/^\.omr-lfs-[0-9a-f]{12}$/);
  });

  it("M2/L2: without a Git LFS clean filter, or with a `--skip` opt-out, only the configuration is read", async () => {
    const text = lfsFile("a.bin", "alpha content\n", { store: true });
    for (const c of [[], [["filter.lfs.smudge", "git-lfs smudge -- %f"]], [["filter.lfs.process", "git-lfs filter-process --skip"]],
      [["filter.lfs.clean", "git-lfs clean -- %f"], ["filter.lfs.smudge", "git-lfs smudge --skip -- %f"]]] as Array<Array<[string, string]>>) {
      config = c;
      calls = [];
      await expect(restore()).resolves.toEqual({ restored: [] });
      expect(subs(), JSON.stringify(c)).toEqual(["config"]);
      expect(read("a.bin")).toBe(text);
    }
  });

  it("M1: any lfs.extension.* key leaves every pointer, never re-hashes (clean would run the extension) and warns", async () => {
    const text = lfsFile("a.bin", "alpha content\n", { store: true });
    config.push(["lfs.extension.Sentinel.clean", "sentinel clean %f"], ["lfs.extension.sentinel.priority", "0"]);
    const result = await restore();
    expect(result.restored).toEqual([]);
    expect(result.warning).toMatch(/names Git LFS extensions \(sentinel\).*stay pointer files \(`git lfs checkout` there restores them\)/);
    // #227: refused before the listing, so how many stay pointer files is unknown.
    expect(result.left).toEqual([{ reason: "error", count: null, paths: [], detail: expect.stringMatching(/names Git LFS extensions \(sentinel\)/) }]);
    expect(subs()).toEqual(["config"]);
    expect(read("a.bin")).toBe(text);
  });

  it("review L1: an extension key whose subsection is not lowercase is caught as a lowercase one is (git keeps the subsection's case)", async () => {
    // git lists `git config lfs.Extension.x.clean …` as `lfs.Extension.x.clean`: a lowercase-only `--get-regexp` misses it, and
    // Git LFS (which folds keys) would then run its clean command during the re-hash. Each spelling must leave the pointers,
    // warn, and never reach update-index; U+0130 folds to `i` as Go's strings.ToLower folds it.
    const text = lfsFile("a.bin", "alpha content\n", { store: true });
    for (const [key, name] of [["lfs.extension.sentinel.clean", "sentinel"], ["lfs.Extension.Sentinel.clean", "sentinel"],
      ["lfs.EXTENSION.SENTINEL.smudge", "sentinel"], ["lfs.extens\u0130on.sentinel.clean", "sentinel"]] as const) {
      config = [["filter.lfs.process", "git-lfs filter-process"], [key, "sentinel clean %f"]];
      calls = [];
      const result = await restore();
      expect(result.restored, key).toEqual([]);
      expect(result.warning, key).toMatch(new RegExp(`names Git LFS extensions \\(${name}\\).*stay pointer files`));
      expect(subs(), key).toEqual(["config"]);
      expect(read("a.bin"), key).toBe(text);
    }
  });

  it("L2: lfs.fetchinclude and lfs.fetchexclude select the files restored", async () => {
    lfsFile("a/x.bin", "x content\n", { store: true });
    const y = lfsFile("b/y.bin", "y content\n", { store: true });
    const z = lfsFile("c/z.bin", "z content\n", { store: true });
    config.push(["lfs.fetchinclude", "a, b"], ["lfs.fetchexclude", "b/y.bin"]);
    expect((await restore()).restored).toEqual(["a/x.bin"]);
    expect([read("a/x.bin"), read("b/y.bin"), read("c/z.bin")]).toEqual(["x content\n", y, z]);
  });

  it("matches fetch exclude patterns as gitignore-style patterns, generously", () => {
    for (const [path, pattern, want] of [
      ["a/b/c.bin", "*.bin", true], ["a/b/c.bin", "b", true], ["a/b/c.bin", "a/b", true], ["a/b/c.bin", "/a", true], ["a/b/c.bin", "/b", false],
      ["a/b/c.bin", "**/c.bin", true], ["c.bin", "**/c.bin", true], ["a/b/c.bin", "x", false], ["a/b/c.bin", "*.txt", false],
      ["a/b/c.bin", "a/*/c.bin", true], ["a/b/c.bin", "*", true], ["a/b/c.bin", "a/b/", true], ["a/b/c.bin", "c.bi?", true], ["a/b/c.bin", "[ab]", true],
      // Generous on purpose: an exclude that matches more only leaves more pointer files.
      ["x/a/b/c.bin", "a/b", true], ["a/b/c.bin", "A/b", WIN],
    ] as const) expect(matchesLfsFetchPattern(path, pattern, "exclude"), `${pattern} on ${path}`).toBe(want);
  });

  it("review L3: matches fetch include patterns conservatively: never more than Git LFS would smudge", () => {
    for (const [path, pattern, want] of [
      // A pattern with a slash is anchored at the root; matching is case-sensitive on every platform.
      ["x/a/b/c.bin", "a/b", false], ["a/b/c.bin", "A/b", false], ["a/b/c.bin", "a/b", true], ["a/b/c.bin", "a/b/", true],
      ["a/b/c.bin", "/a", true], ["a/b/c.bin", "/b", false], ["a/b/c.bin", "a/*/c.bin", true], ["x/a/b/c.bin", "a/*/c.bin", false],
      ["a/b/c.bin", "**/c.bin", true], ["c.bin", "**/c.bin", true], ["x/a/b/c.bin", "**/b", true],
      // Without a slash: one component, at any depth.
      ["a/b/c.bin", "b", true], ["a/b/c.bin", "B", false], ["a/b/c.bin", "*.bin", true], ["a/b/c.bin", "*.BIN", false], ["a/b/c.bin", "[ab]", true],
      ["a/b/c.bin", "c.bi?", true], ["a/b/c.bin", "x", false], ["a/b/c.bin", "*", true],
      // A trailing slash names a directory, never the file itself.
      ["a/b/c.bin", "c.bin/", false], ["a/b/c.bin", "b/", true],
    ] as const) expect(matchesLfsFetchPattern(path, pattern, "include"), `${pattern} on ${path}`).toBe(want);
  });

  it("review L3: an include restores only what it anchors, case-sensitively; an exclude still matches generously", async () => {
    lfsFile("a/b/c.bin", "under a/b\n", { store: true });
    const deep = lfsFile("x/a/b/c.bin", "under x/a/b\n", { store: true });
    const upper = lfsFile("A/b/d.bin", "under A/b\n", { store: true });
    config.push(["lfs.fetchinclude", "a/b"]);
    expect((await restore()).restored).toEqual(["a/b/c.bin"]);
    expect([read("a/b/c.bin"), read("x/a/b/c.bin"), read("A/b/d.bin")]).toEqual(["under a/b\n", deep, upper]);
  });

  it("M2: over its bounds the pointers stay, with a warning; the call is never failed", async () => {
    const a = lfsFile("a.bin", "alpha content\n", { store: true });
    const b = lfsFile("b.bin", "beta content\n", { store: true });
    lfsFile("missing.bin", "not in the store\n");
    for (const limits of [{ maxFiles: 1 }, { maxBytes: 20 }]) {
      const result = await restore(limits);
      expect(result.restored).toEqual([]);
      expect(result.warning).toMatch(/2 file\(s\) \(27 bytes\) exceed its bound of .*stay pointer files/);
      // #227: the bound's files first, then the one whose object is not local.
      expect(result.left).toEqual([
        { reason: "bound", count: 2, paths: ["a.bin", "b.bin"], detail: expect.stringMatching(/^2 file\(s\) \(27 bytes\) exceed its bound of /) },
        { reason: "missing", count: 1, paths: ["missing.bin"] },
      ]);
    }
    expect([read("a.bin"), read("b.bin")]).toEqual([a, b]);
    expect(subs().includes("update-index")).toBe(false);
  });

  it("M2: a listing over its output bound leaves the pointers, with a warning", async () => {
    const text = lfsFile("a.bin", "alpha content\n", { store: true });
    listingError = Object.assign(new Error("git output exceeds 67108864 bytes"), { code: "EOUTPUT" });
    const result = await restore();
    expect(result).toEqual({ restored: [], warning: expect.stringMatching(/LFS file listing exceeds 67108864 bytes/),
      left: [{ reason: "bound", count: null, paths: [], detail: "its LFS file listing exceeds 67108864 bytes" }] });
    expect(read("a.bin")).toBe(text);
  });

  it("an object that fails verification leaves every pointer, with a warning", async () => {
    const a = lfsFile("a.bin", "alpha content\n", { store: true });
    lfsFile("c.bin", "gamma content\n", { store: "GAMMA CONTENT\n" }); // same size, other bytes
    const result = await restore();
    expect(result).toEqual({ restored: [], warning: expect.stringMatching(/the local object of c\.bin does not match its oid/),
      left: [{ reason: "error", count: 2, paths: ["a.bin", "c.bin"], detail: "the local object of c.bin does not match its oid" }] });
    expect(read("a.bin")).toBe(a);
    expect(leftovers()).toEqual([]);
    expect(subs().includes("update-index")).toBe(false);
  });

  it("M3: a rename refused by a transient lock (EBUSY) is retried", async () => {
    lfsFile("a.bin", "alpha content\n", { store: true });
    vi.mocked(fsp.rename).mockRejectedValueOnce(failure("EBUSY")).mockRejectedValueOnce(failure("EBUSY"));
    expect(await restore()).toEqual({ restored: ["a.bin"] });
    expect(read("a.bin")).toBe("alpha content\n");
    expect(vi.mocked(fsp.rename)).toHaveBeenCalledTimes(3);
  });

  it("review L2: a removal refused by a transient lock is retried; a file still there after the retries is named in the warning", async () => {
    lfsFile("a.bin", "alpha content\n", { store: true });
    const real = vi.mocked(fsp.rm).getMockImplementation();
    if (real === undefined) throw new Error("the rm seam lost its pass-through");
    // Twice EBUSY, then the real removal: the backup of a.bin is removed and nothing is reported.
    let refused = 0;
    vi.mocked(fsp.rm).mockImplementation(async (path, o) => {
      if (basename(String(path)).startsWith(".omr-lfs-") && readdirSync(top).includes(basename(String(path))) && refused < 2) {
        refused++;
        throw failure("EBUSY");
      }
      return real(path, o);
    });
    expect(await restore()).toEqual({ restored: ["a.bin"] });
    expect(refused).toBe(2);
    expect(leftovers()).toEqual([]);

    // Refused every time: retried after each of the rename delays (6 attempts), then named, and the restore still stands.
    lfsFile("b.bin", "beta content\n", { store: true });
    const attempts = new Map<string, number>();
    vi.mocked(fsp.rm).mockImplementation(async (path, o) => {
      const name = basename(String(path));
      if (name.startsWith(".omr-lfs-") && readdirSync(top).includes(name)) {
        attempts.set(name, (attempts.get(name) ?? 0) + 1);
        throw failure("EBUSY");
      }
      return real(path, o);
    });
    const result = await restore();
    expect(result.restored).toEqual(["b.bin"]);
    expect(read("b.bin")).toBe("beta content\n");
    const left = leftovers();
    expect(left).toHaveLength(1);
    expect([...attempts]).toEqual([[left[0], 6]]);
    expect(result.warning).toBe(`local LFS restore in ${top}: restored 1 file(s); 1 temporary file(s) could not be removed: ${join(top, left[0] ?? "")}`);
  }, 15_000);

  it("M3/L3: a replacement that fails puts back, by rename, only the pointers this restore replaced; a warning, no throw", async () => {
    const a = lfsFile("a.bin", "alpha content\n", { store: true });
    const b = lfsFile("b.bin", "beta content\n", { store: true });
    const real = vi.mocked(fsp.rename).getMockImplementation();
    if (real === undefined) throw new Error("the rename seam lost its pass-through");
    vi.mocked(fsp.rename).mockImplementationOnce(real).mockImplementationOnce(async () => { throw failure("EIO"); });
    const result = await restore();
    expect(result).toEqual({ restored: [], warning: expect.stringMatching(/EIO: scripted rename failure; its LFS files stay pointer files/),
      left: [{ reason: "error", count: 2, paths: ["a.bin", "b.bin"], detail: "EIO: scripted rename failure" }] });
    expect([read("a.bin"), read("b.bin")]).toEqual([a, b]);
    expect(leftovers()).toEqual([]);
    // The rollback was a rename of the kept pointer over a.bin; nothing was ever written in place.
    const renames = vi.mocked(fsp.rename).mock.calls.map(([from, to]) => [basename(String(from)), basename(String(to))]);
    expect(renames[2]?.[1]).toBe("a.bin");
    expect(renames[2]?.[0]).toMatch(/^\.omr-lfs-[0-9a-f]{12}$/);
    const targets = new Set([join(top, "a.bin"), join(top, "b.bin")]);
    expect(vi.mocked(fsp.writeFile).mock.calls.filter(([path]) => targets.has(String(path)))).toEqual([]);
  });

  it("L3: a link that appears above a file before its rename: nothing is written through it, the replaced pointers are put back", async () => {
    const a = lfsFile("d1/a.bin", "alpha content\n", { store: true });
    const b = lfsFile("d2/b.bin", "beta content\n", { store: true });
    const outside = join(base, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "b.bin"), b);
    const real = vi.mocked(fsp.rename).getMockImplementation();
    if (real === undefined) throw new Error("the rename seam lost its pass-through");
    vi.mocked(fsp.rename).mockImplementationOnce(async (from, to) => {
      await real(from, to);
      renameSync(join(top, "d2"), join(base, "d2-moved"));
      symlinkSync(outside, join(top, "d2"), "junction");
      // The staged copy is reachable through the link too, so an unchecked rename would really write outside.
      for (const name of readdirSync(join(base, "d2-moved"))) {
        if (name.startsWith(".omr-lfs-")) writeFileSync(join(outside, name), readFileSync(join(base, "d2-moved", name)));
      }
    });
    const result = await restore();
    expect(result).toEqual({ restored: [], warning: expect.stringMatching(/a link appeared above d2\/b\.bin/),
      left: [{ reason: "error", count: 2, paths: ["d1/a.bin", "d2/b.bin"], detail: "a link appeared above d2/b.bin" }] });
    expect(readFileSync(join(outside, "b.bin"), "utf8")).toBe(b);
    expect(leftovers(outside)).toEqual([]);
    expect(read("d1/a.bin")).toBe(a);
  });

  it.runIf(WIN)("L4: a path with a `:` (an NTFS stream) or a `\\` segment is never restored", async () => {
    writeFileSync(join(top, "ads.bin"), "host file\n");
    const stream = lfsFile("ads.bin:evil", "stream content\n", { store: true });
    const nested = lfsFile("d\\x.bin", "nested content\n", { store: true });
    expect(await restore()).toEqual({ restored: [] });
    expect(readFileSync(join(top, "ads.bin:evil"), "utf8")).toBe(stream);
    expect(readFileSync(join(top, "d", "x.bin"), "utf8")).toBe(nested);
  });

  it("L6: a failed re-hash puts the pointers back and reports it", async () => {
    const a = lfsFile("a.bin", "alpha content\n", { store: true });
    updateIndexCode = 128;
    const result = await restore();
    expect(result).toEqual({ restored: [], warning: expect.stringMatching(/git update-index failed \(exit 128\).*stay pointer files/),
      left: [{ reason: "error", count: 1, paths: ["a.bin"], detail: expect.stringMatching(/^git update-index failed \(exit 128\)/) }] });
    expect(read("a.bin")).toBe(a);
    expect(leftovers()).toEqual([]);
  });

  it("L6: a re-hash that changed an index entry restores that entry and its pointer; the others stay restored", async () => {
    const a = lfsFile("a.bin", "alpha content\n", { store: true });
    lfsFile("b.bin", "beta content\n", { store: true });
    const oldOid = blobOid(Buffer.from(a));
    listingOverride = (n, listed) => (n === 2 ? listed.replace(oldOid, "f".repeat(40)) : listed);
    const result = await restore();
    expect(result).toEqual({ restored: ["b.bin"], warning: expect.stringMatching(/re-hashing changed the index entry of a\.bin/),
      left: [{ reason: "error", count: 1, paths: ["a.bin"], detail: "re-hashing changed the index entry of a.bin" }] });
    expect(calls.find(c => c.sub.includes("--cacheinfo"))?.sub).toEqual(["update-index", "--cacheinfo", `100644,${oldOid},a.bin`]);
    expect([read("a.bin"), read("b.bin")]).toEqual([a, "beta content\n"]);
    expect(leftovers()).toEqual([]);
  });

  it("review nit: from a subdirectory, update-index gets cwd-relative paths but --cacheinfo the work tree's top-relative one", async () => {
    const a = lfsFile("d/a.bin", "alpha content\n", { store: true });
    mkdirSync(join(top, "sub"));
    const oldOid = blobOid(Buffer.from(a));
    listingOverride = (n, listed) => (n === 2 ? listed.replace(oldOid, "f".repeat(40)) : listed);
    const result = await restoreLocalLfsObjects(git, { prefix, cwd: join(top, "sub") });
    expect(result).toEqual({ restored: [], warning: expect.stringMatching(/re-hashing changed the index entry of d\/a\.bin/),
      left: [{ reason: "error", count: 1, paths: ["d/a.bin"], detail: "re-hashing changed the index entry of d/a.bin" }] });
    expect(calls.find(c => c.sub[0] === "update-index" && c.sub[1] === "--")?.sub).toEqual(["update-index", "--", "../d/a.bin"]);
    expect(calls.find(c => c.sub.includes("--cacheinfo"))?.sub).toEqual(["update-index", "--cacheinfo", `100644,${oldOid},d/a.bin`]);
    expect(read("d/a.bin")).toBe(a);
  });

  it("review nit: a size-0 pointer is never restored or re-hashed (Git LFS cleans an empty file to an empty blob), and gives no warning", async () => {
    const empty = lfsFile("empty.bin", "", { store: true });
    expect(empty).toMatch(/\nsize 0\n$/);
    expect(await restore()).toEqual({ restored: [] });
    expect(subs()).not.toContain("update-index");
    expect(read("empty.bin")).toBe(empty);
  });

  it("L6: an aborted call restores nothing", async () => {
    const a = lfsFile("a.bin", "alpha content\n", { store: true });
    const controller = new AbortController();
    controller.abort();
    expect(await restore({ signal: controller.signal })).toEqual({ restored: [], warning: expect.stringMatching(/aborted/),
      left: [{ reason: "error", count: 1, paths: ["a.bin"], detail: "aborted" }] });
    expect(read("a.bin")).toBe(a);
  });

  it("every restore git call is preceded by the hooks check (as GitOps' assertHooksOff)", async () => {
    const a = lfsFile("a.bin", "alpha content\n", { store: true });
    onConfig = () => { rmSync(hooksFile); mkdirSync(hooksFile); }; // replaced by a directory after the first call
    const result = await restore();
    expect(result).toEqual({ restored: [], warning: expect.stringMatching(/hooks path .* is not an empty regular file/),
      left: [{ reason: "error", count: null, paths: [], detail: expect.stringMatching(/hooks path .* is not an empty regular file/) }] });
    expect(subs()).toEqual(["config"]);
    expect(read("a.bin")).toBe(a);
  });

  it("#227: pointers whose object is not local are counted and the first LFS_LEFT_PATHS_MAX named, also beside a full restore", async () => {
    expect(LFS_LEFT_PATHS_MAX).toBe(10);
    lfsFile("a.bin", "alpha content\n", { store: true });
    const names = Array.from({ length: LFS_LEFT_PATHS_MAX + 3 }, (_, n) => `m/${String(n).padStart(2, "0")}.bin`);
    for (const name of names) lfsFile(name, `only on the server ${name}\n`);
    const result = await restore();
    expect(result.restored).toEqual(["a.bin"]);
    expect(result.warning).toBeUndefined();
    expect(result.left).toEqual([{ reason: "missing", count: LFS_LEFT_PATHS_MAX + 3, paths: names.slice(0, LFS_LEFT_PATHS_MAX) }]);
    // Nothing is planned when no object is local: the pointers are reported all the same.
    rmSync(join(common, "lfs"), { recursive: true, force: true });
    lfsFile("a.bin", "alpha content\n");
    calls = [];
    expect((await restore()).left).toEqual([{ reason: "missing", count: LFS_LEFT_PATHS_MAX + 4, paths: ["a.bin", ...names.slice(0, LFS_LEFT_PATHS_MAX - 1)] }]);
    expect(subs()).not.toContain("update-index");
  });

  it("#227: a restore that restores every LFS file leaves nothing to report", async () => {
    lfsFile("a.bin", "alpha content\n", { store: true });
    lfsFile("d/b.bin", "beta content\n", { store: true });
    const result = await restore();
    expect(result).toEqual({ restored: ["a.bin", "d/b.bin"] });
    expect("left" in result).toBe(false);
  });
});

describe("lfsPointersLeftText (#227)", () => {
  it("counts the pointer files, names each reason with its first paths, the rest as a count, and the command that fixes it", () => {
    const paths = Array.from({ length: LFS_LEFT_PATHS_MAX }, (_, n) => `m/${n}.bin`);
    expect(lfsPointersLeftText("/repo", [
      { reason: "error", count: 2, paths: ["a.bin", "b.bin"], detail: "git update-index failed (exit 128)" },
      { reason: "missing", count: 12, paths },
    ])).toBe([
      "14 LFS file(s) in /repo are still pointer files:",
      "- 2 not restored, the local restore failed (git update-index failed (exit 128)): a.bin, b.bin; "
        + "`git -C \"/repo\" lfs checkout` restores them from the local LFS store.",
      `- 12 whose object is not in the local LFS store (the executor never downloads one): ${paths.join(", ")} and 2 more; `
        + "`git -C \"/repo\" lfs pull` fetches them.",
    ].join("\n"));
  });

  it("says when the number is unknown, names the bound, and clips a long detail", () => {
    const text = lfsPointersLeftText("/repo", [{ reason: "bound", count: null, paths: [], detail: `x${"y".repeat(400)}` }]);
    expect(text.split("\n")[0]).toBe("LFS files in /repo may still be pointer files:");
    expect(text).toMatch(/^- an unknown number not restored, over the local restore's bound \(xy+\u2026\); `git -C "\/repo" lfs checkout`/m);
    expect(text.length).toBeLessThan(500);
  });
});

describe("lfsRestoreTarget and parseLfsPointer (#208)", () => {
  it("names the calls that can write a work tree, keeping their global options; worktree add is GitOps' (L5)", () => {
    const g = ["-c", "a=b", "--git-dir=/g", "--work-tree=/w"];
    for (const sub of [["checkout", "--detach", "x"], ["cherry-pick", "x"], ["rebase", "--onto", "a", "b"], ["revert", "--no-commit", "x"],
      ["merge", "--ff-only", "x"], ["reset", "--hard", "x"], ["reset", "--keep", "x"], ["switch", "x"], ["restore", "."], ["stash", "pop"]]) {
      expect(lfsRestoreTarget([...g, ...sub], "/w"), sub.join(" ")).toEqual({ prefix: g, cwd: "/w" });
    }
    for (const sub of [["reset", "--mixed", "x"], ["reset", "-q", "x"], ["status"], ["ls-files"], ["update-index", "--", "a"], ["worktree", "list"],
      ["worktree", "add", "--detach", "/slots/s1", "c".repeat(40)], ["commit", "-m", "x"]]) {
      expect(lfsRestoreTarget([...g, ...sub], "/w"), sub.join(" ")).toBeUndefined();
    }
    expect(lfsRestoreTarget(["-c", "x=y"], "/w")).toBeUndefined();
  });

  it("reads only canonical v1 pointers without extensions", () => {
    const oid = "a".repeat(64);
    expect(parseLfsPointer(`version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize 12\n`)).toEqual({ oid, size: 12 });
    for (const text of [
      `version https://git-lfs.github.com/spec/v1\next-0-foo sha256:${oid}\noid sha256:${oid}\nsize 12\n`,
      `version https://hawser.github.com/spec/v1\noid sha256:${oid}\nsize 12\n`,
      `version https://git-lfs.github.com/spec/v1\r\noid sha256:${oid}\r\nsize 12\r\n`,
      `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize 012\n`,
      `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize 12`,
      `version https://git-lfs.github.com/spec/v1\noid sha256:${oid.toUpperCase()}\nsize 12\n`,
      `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize 0\n`,
    ]) expect(parseLfsPointer(text)).toBeUndefined();
  });
});
