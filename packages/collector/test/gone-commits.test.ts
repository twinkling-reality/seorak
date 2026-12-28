/**
 * gone-commits.test.ts: which commits left every branch, and how often git is asked for it.
 */
import { describe, expect, it } from "vitest";
import type { CommitNode } from "../src/git.ts";
import { goneCommits } from "../src/gone-commits.ts";

/** A line of commits `<name>1`, `<name>2` and so on, the newest first as git lists them. */
function line(name: string, count: number, parent = "base", from = 0): CommitNode[] {
  return Array.from({ length: count }, (_, index) => {
    const made = (from + index) * 1000;
    const before = index === 0 ? parent : `${name}${index}`;
    return { sha: `${name}${index + 1}`, at: made, made, by: "t", parents: [before] };
  }).reverse();
}

/** Ask for `nodes`, or for `shas` among them, while branches have what `has` says. */
async function ask(
  nodes: CommitNode[],
  has: (sha: string) => boolean | null,
  shas = nodes.map(({ sha }) => sha),
): Promise<{ gone: string[]; asked: number }> {
  let asked = 0;
  const gone = await goneCommits(new Set(shas), nodes, async (sha) => {
    asked += 1;
    const answer = has(sha);
    return answer === null ? null : !answer;
  });
  return { gone: gone.sort(), asked };
}

const numberOf = (sha: string): number => Number(sha.slice(1));

describe("the commits that no branch has any more", () => {
  it("takes one question for a branch that was squashed and deleted", async () => {
    const nodes = line("a", 12);
    expect(await ask(nodes, () => false)).toEqual({ gone: nodes.map(({ sha }) => sha).sort(), asked: 1 });
  });

  it("takes two for one that has another name now", async () => {
    expect(await ask(line("a", 12), () => true)).toEqual({ gone: [], asked: 2 });
  });

  it("finds where another branch began, in halves", async () => {
    for (let kept = 1; kept < 64; kept += 1) {
      const { gone, asked } = await ask(line("a", 64), (sha) => numberOf(sha) <= kept);
      expect(gone).toHaveLength(64 - kept);
      expect(gone.every((sha) => numberOf(sha) > kept)).toBe(true);
      expect(asked).toBeLessThanOrEqual(8);
    }
  });

  it("asks for each line of its own", async () => {
    const nodes = [...line("a", 5), ...line("b", 5, "other", 2), ...line("c", 5, "a2", 3)];
    const { gone, asked } = await ask(nodes, (sha) => sha.startsWith("b") || sha === "a1" || sha === "a2");
    expect(gone).toEqual(["a3", "a4", "a5", "c1", "c2", "c3", "c4", "c5"]);
    expect(asked).toBeLessThan(nodes.length);
  });

  it("goes by what is between two commits that have credit", async () => {
    expect(await ask(line("a", 9), () => false, ["a2", "a8"])).toEqual({ gone: ["a2", "a8"], asked: 1 });
  });

  it("says nothing about the others when git could not say", async () => {
    const { gone } = await ask(line("a", 4), (sha) => (sha === "a1" ? null : numberOf(sha) < 3));
    expect(gone).toEqual(["a3", "a4"]);
  });
});
