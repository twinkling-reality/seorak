/**
 * gone-commits.ts: which commits no branch has any more, with few questions to git. To ask for
 * one takes git most of a second in a repository with 20,000 commits.
 *
 * PRIVACY: shas are LOCAL ONLY.
 */
import { parentsFirst } from "./commit-walk.ts";
import type { CommitNode } from "./git.ts";

/**
 * Which of `shas` no branch has any more. A branch that has a commit has all before it as well:
 * when none has the oldest of a line, none has the rest, and when one has the newest, it has the
 * rest. `nodes` say what follows what. One about which `hasLeft` knows nothing is taken to be on
 * a branch.
 */
export async function goneCommits(
  shas: Set<string>,
  nodes: CommitNode[],
  hasLeft: (sha: string) => Promise<boolean | null>,
): Promise<string[]> {
  const ordered = parentsFirst(new Map(nodes.map((node) => [node.sha, node])).values());
  const backwards = [...ordered].reverse();
  const left = new Set<string>();
  const kept = new Set<string>();
  let open = ordered.filter(({ sha }) => shas.has(sha));
  /** Where in what is open the next one is: the oldest, the newest, or halfway. */
  let where = 0;
  while (open.length > 0) {
    const { sha } = open[Math.floor(where * (open.length - 1))]!;
    const answer = await hasLeft(sha);
    if (answer === true) {
      left.add(sha);
      for (const each of ordered) if (each.parents.some((parent) => left.has(parent))) left.add(each.sha);
      if (where === 1) where = 0.5;
    } else if (answer === false) {
      kept.add(sha);
      for (const each of backwards) if (kept.has(each.sha)) each.parents.forEach((parent) => kept.add(parent));
      if (where !== 0.5) where = 1 - where;
    }
    open = open.filter((each) => each.sha !== sha && !left.has(each.sha) && !kept.has(each.sha));
  }
  return [...shas].filter((sha) => left.has(sha));
}
