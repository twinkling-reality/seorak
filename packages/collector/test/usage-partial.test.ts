import { describe, expect, it } from "vitest";
import { addPartial, PartialMarks } from "../src/usage-partial.ts";

const UNPRICED = { unpricedTokens: 30 };
const UNREAD = { unreadCalls: 2 };
const LEFT_OUT = { leftOutSince: "2026-08-02T11:00:00.000Z" };

describe("the mark of a sum that lacks something", () => {
  it("adds up the numbers and takes the newest time", () => {
    const older = { ...UNPRICED, leftOutSince: "2026-08-01T11:00:00.000Z" };
    expect(addPartial(older, { ...UNREAD, ...UNPRICED, ...LEFT_OUT })).toEqual({
      unpricedTokens: 60,
      ...UNREAD,
      ...LEFT_OUT,
    });
    expect(addPartial(LEFT_OUT, undefined)).toEqual(LEFT_OUT);
    expect(addPartial(undefined, undefined)).toBeUndefined();
    expect(addPartial({ unpricedTokens: 0 }, undefined)).toBeUndefined();
  });

  it("stands on each row that adds the usage up, and on no other", () => {
    const marks = new PartialMarks();
    marks.note({ repoId: "r", agent: "a", day: "1", model: "m" }, UNPRICED);
    marks.note({ repoId: "s", agent: "a", day: "2" }, UNREAD);
    marks.note({ agent: "b" }, LEFT_OUT);
    expect(marks.of({})).toEqual({ ...UNPRICED, ...UNREAD, ...LEFT_OUT });
    expect(["r", "s", "t"].map((repoId) => marks.of({ repoId }))).toEqual([UNPRICED, UNREAD, undefined]);
    expect(["a", "b"].map((agent) => marks.of({ agent }))).toEqual([{ ...UNPRICED, ...UNREAD }, LEFT_OUT]);
    expect(["1", "2"].map((day) => marks.of({ day }))).toEqual([UNPRICED, UNREAD]);
    expect(["1", "2"].map((day) => marks.of({ repoId: "s", agent: "a", day }))).toEqual([undefined, UNREAD]);
    expect(marks.of({ agent: "a", model: "m" })).toEqual(UNPRICED);
    expect(marks.of({ repoId: "s", agent: "a", model: "m" })).toBeUndefined();
  });
});
