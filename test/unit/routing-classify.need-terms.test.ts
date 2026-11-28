/**
 * #200: the labels of `trace.needTerms` (rules.ts `needMatchesOf`, D14 / QA-G-B-2-2: decision rows never carry prompt text).
 * A needs-table term whose source has a gap (`\s`, `[^\n]`, an unescaped `.`, `*`, `+`, `{m,n}`) can match words of the prompt
 * between or around its fixed words, so it is logged by its id in the needs table (`<need>:term-<n>`), never by what it matched.
 * A single-token term still logs the matched vocabulary word.
 */
import { describe, expect, it } from "vitest";
import { GAPPED_NEED_TERMS, needMatchesOf, type NeedMatch } from "../../src/routing/classify/rules";
import { NEED_RULES, type Need } from "../../src/routing/classify/types";

/** The words of the prompts below that are the user's own: no label may carry them. */
const PRIVATE_WORDS = ["acme", "internal"] as const;

/** The label the scan gives `need` itself (not a need implied by another one). */
function ownLabel(matches: readonly NeedMatch[], need: Need): string | undefined {
  return matches.find((m) => m.need === need && !m.term.startsWith("implied-by-"))?.term;
}

function termOf(need: Need, index: number): RegExp {
  const rule = NEED_RULES.find((r) => r.need === need);
  const term = rule?.terms[index];
  if (term === undefined) throw new Error(`no term ${need}:${index} in NEED_RULES`);
  return term;
}

/**
 * One prompt per gap-bearing term (`<need>:term-<n>`), chosen so that this term is the first of its need to match and, where the
 * gap allows it, so that the gap spans private words.
 */
const GAPPED_EXAMPLES: Readonly<Record<string, string>> = {
  "shell:term-6": "go test the acme internal parser",
  "shell:term-7": "make build for the acme internal target",
  "shell:term-10": "node acme-internal.js",
  "shell:term-11": "run the tests for acme internal",
  "network:term-0": "npm install acme-internal",
  "network:term-1": "yarn add acme-internal",
  "network:term-2": "pip install acme-internal",
  "network:term-3": "git clone acme-internal",
  "network:term-4": "push the acme internal branch",
  "network:term-5": "remote acme internal push",
  "network:term-8": "gh pr view acme-internal",
  "network:term-10": "publish the acme internal package",
  "network:term-11": "registry acme internal publish",
  "web:term-0": "read https://acme.internal/notes",
  "web:term-2": "use web fetch on acme internal",
  "web:term-3": "web search for acme internal",
  "web:term-4": "search the web for acme internal",
  "web:term-9": "check the api reference of acme internal",
  "external_dir:term-0": "copy files outside the repo to acme internal",
  "external_dir:term-1": "open another repo named acme internal",
  "external_dir:term-2": "read ~/acme/internal notes",
};

describe("#200 need-term labels: gap-bearing terms log their id, never prompt words", () => {
  it('"remote acme internal push" records the term id, not `acme` / `internal`', () => {
    const matches = needMatchesOf("remote acme internal push");
    expect(matches).toEqual([
      { need: "network", term: "term-5" },
      { need: "shell", term: "implied-by-network" },
    ]);
    for (const word of PRIVATE_WORDS) expect(JSON.stringify(matches)).not.toContain(word);
  });

  it("the gap-bearing terms of the needs table are exactly these, and each has a test below", () => {
    // A new term with a gap must be added here and given an example; a term that loses its gap must be removed.
    expect(GAPPED_NEED_TERMS).toEqual([
      "shell:term-6", "shell:term-7", "shell:term-10", "shell:term-11",
      "network:term-0", "network:term-1", "network:term-2", "network:term-3", "network:term-4", "network:term-5",
      "network:term-8", "network:term-10", "network:term-11",
      "web:term-0", "web:term-2", "web:term-3", "web:term-4", "web:term-9",
      "external_dir:term-0", "external_dir:term-1", "external_dir:term-2",
    ]);
    expect(Object.keys(GAPPED_EXAMPLES)).toEqual(GAPPED_NEED_TERMS);
  });

  for (const [id, text] of Object.entries(GAPPED_EXAMPLES)) {
    it(`${id}: ${JSON.stringify(text)} logs ${id === "web:term-0" ? "the url placeholder" : "the term id"}, never the matched text`, () => {
      const [need, label] = id.split(":") as [Need, string];
      const index = Number(label.slice("term-".length));
      const term = termOf(need, index);
      const matched = new RegExp(term.source, "i").exec(text)?.[0];
      expect(matched).toBeDefined(); // this term matches the example
      const matches = needMatchesOf(text);
      // A URL keeps its placeholder (QA-G-B-2-2); every other gap-bearing term logs its id.
      expect(ownLabel(matches, need)).toBe(id === "web:term-0" ? "url" : label);
      const logged = JSON.stringify(matches);
      for (const word of PRIVATE_WORDS) expect(logged).not.toContain(word);
      expect(logged).not.toContain(JSON.stringify(matched?.toLowerCase()));
    });
  }

  it("a gap that spans no blank is still logged by id (`remote-acme-push` was a valid vocabulary word)", () => {
    expect(needMatchesOf("remote-acme-push")).toEqual([
      { need: "network", term: "term-5" },
      { need: "shell", term: "implied-by-network" },
    ]);
  });

  it("single-token terms keep their matched word; a match that is not a word keeps its id", () => {
    expect(ownLabel(needMatchesOf("update the parser"), "edit")).toBe("update");
    expect(ownLabel(needMatchesOf("curl the endpoint"), "network")).toBe("curl");
    expect(ownLabel(needMatchesOf("rebuild with vitest"), "shell")).toBe("vitest");
    expect(ownLabel(needMatchesOf("read the documentation"), "web")).toBe("documentation");
    expect(ownLabel(needMatchesOf("build && ship"), "shell")).toBe("term-14");
    expect(ownLabel(needMatchesOf("copy it to %APPDATA%"), "external_dir")).toBe("term-3");
  });
});
