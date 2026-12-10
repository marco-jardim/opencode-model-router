/**
 * I4 (cross-repo P1.8) and sibling worktrees of the dispatch's own repository: other dispatches edit them in parallel, so a change
 * there during this dispatch is not this dispatch's attribution problem when its only unattributable writer is `router_run` and
 * none of its runs used that worktree as `cwd` (#291 lets `router_run` run in a sibling worktree, so a run there is attributable).
 */
import { describe, expect, it } from "vitest";
import { resolve } from "node:path";
import { perimeterChangeReasons, type PerimeterObservation, type PerimeterRoot } from "../../src/verify/gate";

const W = resolve("/repos/omr-wt-router");
const SIBLING = resolve("/repos/omr-wt-other");
const OTHER_REPO = resolve("/repos/another-repo");

const perimeter = (...roots: PerimeterRoot[]): PerimeterObservation => ({ w: { root: W, name: "opencode-model-router", branch: "fix/a" }, roots });
const sibling = (over: Partial<PerimeterRoot> = {}): PerimeterRoot =>
  ({ root: SIBLING, name: "opencode-model-router", branch: "feat/b", status: "changed", sameRepository: true, ...over });

describe("perimeterChangeReasons: sibling worktrees of the same repository", () => {
  it("a changed sibling the producer never ran router_run in is not attributed to this dispatch", () => {
    expect(perimeterChangeReasons({ perimeter: perimeter(sibling()), unattributedWriters: ["router_run"], runCwds: [W] }, W)).toEqual([]);
  });

  it("no run recorded at all: the sibling is not this dispatch's either", () => {
    expect(perimeterChangeReasons({ perimeter: perimeter(sibling()), unattributedWriters: ["router_run"], runCwds: [] }, W)).toEqual([]);
  });

  it("an unobserved sibling the producer never ran in is not attributed either", () => {
    expect(perimeterChangeReasons({ perimeter: perimeter(sibling({ status: "unobserved" })), unattributedWriters: ["router_run"], runCwds: [W] }, W)).toEqual([]);
  });

  it("the producer ran router_run in that sibling (any spelling of its path): the caveat stays", () => {
    for (const cwd of [SIBLING, `${SIBLING}/`, resolve(SIBLING, "x", "..")]) {
      const reasons = perimeterChangeReasons({ perimeter: perimeter(sibling()), unattributedWriters: ["router_run"], runCwds: [W, cwd] }, W);
      expect(reasons, cwd).toHaveLength(1);
      expect(reasons[0]).toContain(`at ${SIBLING} also changed during the dispatch`);
      expect(reasons[0]).toContain("branch=feat/b");
    }
  });

  it("run directories unknown (not recorded): the caveat stays (fail closed)", () => {
    expect(perimeterChangeReasons({ perimeter: perimeter(sibling()), unattributedWriters: ["router_run"] }, W)).toHaveLength(1);
  });

  it("a writer whose directory the router does not know (a shell, Code Mode execute): the caveat stays", () => {
    for (const writers of [["bash"], ["execute"], ["execute", "router_run"]]) {
      expect(perimeterChangeReasons({ perimeter: perimeter(sibling()), unattributedWriters: writers, runCwds: [W] }, W), writers.join(",")).toHaveLength(1);
    }
  });

  it("another repository, or a root at the work root itself, keeps the caveat", () => {
    const other: PerimeterRoot = { root: OTHER_REPO, name: "another-repo", status: "changed" };
    expect(perimeterChangeReasons({ perimeter: perimeter(other), unattributedWriters: ["router_run"], runCwds: [W] }, W)).toHaveLength(1);
    expect(perimeterChangeReasons({ perimeter: perimeter(sibling({ root: W })), unattributedWriters: ["router_run"], runCwds: [] }, W)).toHaveLength(1);
  });

  it("only the siblings the producer ran in are named; an unchanged sibling is never named", () => {
    const ran = resolve("/repos/omr-wt-ran");
    const reasons = perimeterChangeReasons({
      perimeter: perimeter(sibling(), sibling({ root: ran, branch: "feat/c" }), sibling({ root: resolve("/repos/omr-wt-quiet"), status: "unchanged" })),
      unattributedWriters: ["router_run"], runCwds: [ran],
    }, W);
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain(`at ${ran} also changed`);
  });
});
