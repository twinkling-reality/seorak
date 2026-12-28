/*
 * Clone groups (ADR 011 decision 4): items that share blocks are sized and
 * shown as one group, because removing one member frees about nothing. The
 * group comes from the clone ids the measure walk kept; pure.
 */
import { describe, expect, test } from "vitest";
import { cloneGroups, cloneIdsOf, type CloneMember } from "../src/resources/clones.ts";
import { sampleRecord } from "./fixtures/resources/records.ts";

const member = (resourceId: string, cloneIds: number[], device: number | null = 1): CloneMember => ({ resourceId, device, cloneIds });

describe("cloneGroups", () => {
  test("members sharing a clone id on one volume form one group, transitively", () => {
    const groups = cloneGroups([member("a", [1]), member("b", [1, 2]), member("c", [2]), member("d", [3]), member("e", [])]);
    expect(groups.get("a")).toBeDefined();
    expect(groups.get("a")).toBe(groups.get("b"));
    expect(groups.get("b")).toBe(groups.get("c"));
    expect(groups.has("d")).toBe(false);
    expect(groups.has("e")).toBe(false);
    expect(groups.get("a")).toMatch(/^clg_[0-9a-f]{32}$/);
  });

  test("the same clone id on another volume is another file", () => {
    const groups = cloneGroups([member("a", [7], 1), member("b", [7], 2), member("c", [7], null)]);
    expect(groups.size).toBe(0);
  });

  test("a group's id depends on who is in it, not on order", () => {
    const one = cloneGroups([member("a", [1]), member("b", [1]), member("x", [9]), member("y", [9])]);
    const two = cloneGroups([member("y", [9]), member("b", [1]), member("x", [9]), member("a", [1])]);
    expect(one.get("a")).toBe(two.get("a"));
    expect(one.get("x")).toBe(two.get("x"));
    expect(one.get("a")).not.toBe(one.get("x"));
  });
});

describe("cloneIdsOf", () => {
  test("reads the clone ids the measure walk kept, and nothing else", () => {
    expect(cloneIdsOf(sampleRecord({ facts: { measure: { cloneIds: [3, 4, 3] } } }))).toEqual([3, 4]);
    expect(cloneIdsOf(sampleRecord({ facts: { measure: { cloneIds: ["x", -1, 1.5, 5] } } }))).toEqual([5]);
    expect(cloneIdsOf(sampleRecord({ facts: { measure: null } }))).toEqual([]);
    expect(cloneIdsOf(sampleRecord({ facts: {} }))).toEqual([]);
  });
});
