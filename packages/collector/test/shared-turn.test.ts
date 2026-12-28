import { expect, it } from "vitest";
import { shareTurn } from "../src/shared-turn.ts";

/** Work that goes on until it is let go, and how often it has begun. */
function work() {
  const letGo: (() => void)[] = [];
  return { letGo, run: () => new Promise<number>((done) => letGo.push(() => done(letGo.length))) };
}
const turn = () => new Promise((resolve) => setImmediate(resolve));

it("runs one at a time, and gives everybody who asks meanwhile the one that follows", async () => {
  const { letGo, run } = work();
  const ask = shareTurn(run);
  const first = ask();
  await turn();
  const waiting = [ask(), ask(), ask()];
  await turn();
  expect(letGo).toHaveLength(1);
  letGo[0]!();
  expect(await first).toBe(1);
  await turn();
  expect(letGo).toHaveLength(2);
  const later = ask(); // what it wants read may have come after the second began
  letGo[1]!();
  expect(await Promise.all(waiting)).toEqual([2, 2, 2]);
  await turn();
  letGo[2]!();
  expect(await later).toBe(3);
});

it("goes on after a turn that failed", async () => {
  let runs = 0;
  const ask = shareTurn(async () => {
    runs += 1;
    if (runs === 1) throw new Error("first");
    return runs;
  });
  const first = ask();
  await expect(first).rejects.toThrow("first");
  expect(await ask()).toBe(2);
});
