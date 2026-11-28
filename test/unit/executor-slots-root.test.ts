// #192: the one default slots root (src/executor/slots/root.ts), for both platform rules on every host.
import { realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, posix } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultSlotsRoot, privateDirProblem, SLOTS_ROOT_DIRNAME } from "../../src/executor/slots/root";
import type { FileSystem, FsStat } from "../../src/executor/types";

afterEach(() => vi.unstubAllEnvs());

describe("defaultSlotsRoot on win32", () => {
  it("is .omr-slots on the repository's drive, as written", () => {
    expect(SLOTS_ROOT_DIRNAME).toBe(".omr-slots");
    expect(defaultSlotsRoot({ platform: "win32", toplevel: "D:\\git\\repo" })).toBe("D:\\.omr-slots");
    expect(defaultSlotsRoot({ platform: "win32", toplevel: "c:/repo" })).toBe("c:\\.omr-slots");
  });

  it.each([
    ["a POSIX path", "/home/a/repo"],
    ["a UNC path", "\\\\server\\share\\repo"],
    ["a drive-relative path", "C:repo"],
    ["no toplevel", undefined],
  ])("has no default for %s", (_label, toplevel) => {
    let thrown: unknown;
    try {
      defaultSlotsRoot({ platform: "win32", ...(toplevel === undefined ? {} : { toplevel }) });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({
      code: "E_INVALID_INPUT", message: "the repository is not on a drive-letter path; set executor.slotsDir",
      detail: { toplevel: toplevel ?? "" },
    });
  });

  it("selects the Windows rule for a drive-letter toplevel when no platform is named, on every host", () => {
    expect(defaultSlotsRoot({ toplevel: "E:\\work\\repo", homedir: "/home/a" })).toBe("E:\\.omr-slots");
  });
});

describe("defaultSlotsRoot on POSIX", () => {
  it("is .omr-slots under the home directory", () => {
    expect(defaultSlotsRoot({ platform: "linux", homedir: "/home/a", toplevel: "/home/a/git/repo" })).toBe("/home/a/.omr-slots");
    expect(defaultSlotsRoot({ platform: "darwin", homedir: "/Users/a", toplevel: "/Volumes/work/repo" })).toBe("/Users/a/.omr-slots");
  });

  it("has no default for an unknown toplevel, as on win32 (it cannot be checked against the home)", () => {
    for (const toplevel of [undefined, ""]) {
      let thrown: unknown;
      try {
        defaultSlotsRoot({ platform: "linux", homedir: "/home/a", ...(toplevel === undefined ? {} : { toplevel }) });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toMatchObject({ code: "E_INVALID_INPUT", message: "the repository toplevel is unknown; set executor.slotsDir" });
    }
  });

  it.each([
    ["the home directory itself", "/home/a"],
    ["the home directory with a trailing slash", "/home/a/"],
    ["an ancestor of the home directory", "/home"],
    ["the filesystem root", "/"],
  ])("refuses a repository that is %s, naming slotsDir", (_label, toplevel) => {
    expect(() => defaultSlotsRoot({ platform: "linux", homedir: "/home/a", toplevel }))
      .toThrow(/is or contains the home directory \/home\/a, which holds the default slots root; set executor\.slotsDir/);
  });

  it("keeps a sibling whose name extends the home's (no prefix match)", () => {
    expect(defaultSlotsRoot({ platform: "linux", homedir: "/home/a", toplevel: "/home/ab" })).toBe("/home/a/.omr-slots");
    expect(defaultSlotsRoot({ platform: "linux", homedir: "/home/ab", toplevel: "/home/a" })).toBe("/home/ab/.omr-slots");
  });

  it("canonicalises the process's home directory by default", () => {
    expect(defaultSlotsRoot({ platform: "linux", toplevel: "/nowhere/repo" })).toBe(posix.join(realpathSync.native(homedir()), ".omr-slots"));
  });

  it("refuses a home directory that does not resolve, naming slotsDir", () => {
    const missing = join(tmpdir(), "omr-slots-root-missing-home-0d6f");
    vi.stubEnv("HOME", missing);
    vi.stubEnv("USERPROFILE", missing);
    expect(homedir()).toBe(missing);
    expect(() => defaultSlotsRoot({ platform: "linux", toplevel: "/nowhere/repo" })).toThrow(/does not resolve; set executor\.slotsDir/);
  });

  it("uses the host's rule for a toplevel without a drive letter when no platform is named (POSIX: below)", () => {
    if (process.platform === "win32") {
      expect(() => defaultSlotsRoot({ toplevel: "/home/a/repo", homedir: "/home/a" })).toThrow(/drive-letter/);
    } else {
      expect(defaultSlotsRoot({ toplevel: "/srv/repo", homedir: "/home/a" })).toBe("/home/a/.omr-slots");
    }
  });
});

describe("privateDirProblem (POSIX slots root and lock directory)", () => {
  /** A port that knows one directory's owner and mode, recording chmod calls. */
  function portWith(stat: Partial<FsStat> | null, withChmod = true) {
    const chmods: Array<[string, number]> = [];
    const port: Pick<FileSystem, "lstat" | "chmod"> = {
      lstat: async () => (stat === null ? null : { kind: "dir", size: 0, mtimeMs: 0, ...stat }),
      ...(withChmod ? { chmod: async (p: string, mode: number) => { chmods.push([p, mode]); } } : {}),
    };
    return { port, chmods };
  }

  it("refuses a directory owned by another user, whatever its mode and even for a gc-only check", async () => {
    for (const makePrivate of [true, false]) {
      const { port, chmods } = portWith({ uid: 2000, mode: 0o40700 });
      expect(await privateDirProblem(port, "/srv/slots", { uid: 1000, makePrivate }))
        .toBe("is owned by another user (uid 2000, not 1000); use a directory you own");
      expect(chmods).toEqual([]);
    }
    const world = portWith({ uid: 0, mode: 0o41777 });
    expect(await privateDirProblem(world.port, "/tmp", { uid: 1000, makePrivate: true })).toMatch(/owned by another user \(uid 0, not 1000\)/);
  });

  it("makes one of ours private (0700) when the group or others may access it, and only when asked", async () => {
    const open = portWith({ uid: 1000, mode: 0o40755 });
    expect(await privateDirProblem(open.port, "/home/a/.omr-slots", { uid: 1000, makePrivate: true })).toBeUndefined();
    expect(open.chmods).toEqual([["/home/a/.omr-slots", 0o700]]);
    const gcOnly = portWith({ uid: 1000, mode: 0o40775 });
    expect(await privateDirProblem(gcOnly.port, "/home/a/.omr-slots", { uid: 1000, makePrivate: false })).toBeUndefined();
    expect(gcOnly.chmods).toEqual([]);
    const already = portWith({ uid: 1000, mode: 0o40700 });
    expect(await privateDirProblem(already.port, "/home/a/.omr-slots", { uid: 1000, makePrivate: true })).toBeUndefined();
    expect(already.chmods).toEqual([]);
  });

  it("refuses one of ours open to others when the port cannot chmod", async () => {
    const { port } = portWith({ uid: 1000, mode: 0o40777 }, false);
    expect(await privateDirProblem(port, "/srv/slots", { uid: 1000, makePrivate: true }))
      .toBe("is accessible to the group or others (mode 777) and cannot be made private");
  });

  it("checks nothing for a missing directory, an unknown uid, or a port without owner and mode", async () => {
    expect(await privateDirProblem(portWith(null).port, "/x", { uid: 1000, makePrivate: true })).toBeUndefined();
    expect(await privateDirProblem(portWith({ uid: 2000, mode: 0o40777 }).port, "/x", { uid: undefined, makePrivate: true })).toBeUndefined();
    expect(await privateDirProblem(portWith({}).port, "/x", { uid: 1000, makePrivate: true })).toBeUndefined();
    expect(await privateDirProblem(portWith({ uid: 2000 }).port, "/x", { uid: 1000, makePrivate: true })).toBeUndefined();
  });
});
