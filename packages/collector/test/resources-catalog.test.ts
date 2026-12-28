/*
 * The seed catalog (ADR 011 decision 4 and the "Seed catalog" table) is data,
 * and this file holds it to the ADR: the same rule ids, kinds, safe reasons,
 * and the same "first" column, read from the ADR itself.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RESOURCE_SAFE_REASONS } from "@seorak/types";
import { describe, expect, test } from "vitest";
import {
  BUILT_IN_PATTERN_LITERAL_PREFIX,
  LEARNED_PATTERN_LITERAL_PREFIX,
  SEED_CATALOG,
  SEED_TEMP_PATTERNS,
  TEMP_NEVER,
  enabledRules,
  hasLiteralPrefix,
  ruleById,
} from "../src/resources/catalog.ts";

const ADR = readFileSync(
  join(import.meta.dirname, "..", "..", "..", "docs", "adr", "011-machine-footprint-ownership-and-approved-reclaim.md"),
  "utf8",
);

interface AdrRow {
  id: string;
  kind: string;
  safeReasons: string[];
  first: boolean;
}

function adrSeedRows(): AdrRow[] {
  const start = ADR.indexOf("## Seed catalog");
  const table = ADR.slice(start).split("\n").filter((line) => /^\| S\d+ \|/.test(line));
  return table.map((line) => {
    const cells = line.split("|").map((cell) => cell.trim());
    return {
      id: cells[1]!,
      kind: /`([a-z_]+)`\s*$/.exec(cells[2]!)![1]!,
      safeReasons: [...cells[4]!.matchAll(/`([a-z_]+)`/g)].map((match) => match[1]!),
      first: cells[6] === "yes",
    };
  });
}

describe("literal prefixes", () => {
  test("every built-in temp pattern has the built-in literal prefix; the shortest, cw[0-9]*, would fail the learned one", () => {
    expect(BUILT_IN_PATTERN_LITERAL_PREFIX).toBe(1);
    for (const pattern of SEED_TEMP_PATTERNS) expect(hasLiteralPrefix(pattern, BUILT_IN_PATTERN_LITERAL_PREFIX), pattern).toBe(true);
    expect(hasLiteralPrefix("cw[0-9]*", LEARNED_PATTERN_LITERAL_PREFIX)).toBe(false);
  });

  test("a learned pattern needs three letters or digits before its first *, ?, or [ in its last segment", () => {
    expect(LEARNED_PATTERN_LITERAL_PREFIX).toBe(3);
    // Separators narrow nothing: ab-* has two.
    for (const pattern of ["*", "$TMP/*", "a*", "ab-*", "a-b-*", "ab?c", "ab[c]*", "?abc", "abc/*"]) {
      expect(hasLiteralPrefix(pattern, LEARNED_PATTERN_LITERAL_PREFIX), pattern).toBe(false);
    }
    for (const pattern of ["abc-*", "$TMP/abc-*", "abc?", "abc[0-9]*", "abc"]) {
      expect(hasLiteralPrefix(pattern, LEARNED_PATTERN_LITERAL_PREFIX), pattern).toBe(true);
    }
  });
});

describe("seed catalog", () => {
  test("has exactly the ADR's rules, kinds, safe reasons, and first column", () => {
    const rows = adrSeedRows();
    expect(rows.map((row) => row.id)).toEqual(Array.from({ length: 12 }, (_, i) => `S${i + 1}`));
    expect(SEED_CATALOG.map((rule) => rule.id)).toEqual(rows.map((row) => row.id));
    for (const row of rows) {
      const rule = ruleById(row.id)!;
      expect(rule.kind, row.id).toBe(row.kind);
      expect(rule.first, row.id).toBe(row.first);
      const granted = new Set(rule.entries.flatMap((entry) => entry.safeReasons));
      expect([...granted].sort(), row.id).toEqual([...row.safeReasons].sort());
    }
  });

  test("every entry names a tool, a platform, roots in the pattern grammar, and closed-list reasons", () => {
    for (const rule of SEED_CATALOG) {
      expect(rule.entries.length, rule.id).toBeGreaterThan(0);
      for (const entry of rule.entries) {
        expect(entry.tool, rule.id).toMatch(/^[a-z0-9][a-z0-9-]*$/);
        expect(entry.platforms.length, rule.id).toBeGreaterThan(0);
        expect(entry.roots.length, rule.id).toBeGreaterThan(0);
        for (const root of entry.roots) {
          expect(root, rule.id).toMatch(/^(~|\$TMP|\$CACHE|\$X|<repo>)\//);
          if (root.includes("**")) expect(root, rule.id).toMatch(/^<repo>\/\*\*\//);
          expect(root, rule.id).not.toMatch(/\/\.\.?(\/|$)/);
        }
        for (const reason of entry.safeReasons) {
          expect(RESOURCE_SAFE_REASONS as readonly string[], rule.id).toContain(reason);
        }
        expect(entry.preconditions.length, rule.id).toBeGreaterThan(0);
      }
    }
  });

  test("a rule whose tool reclaims through its own prune command says so", () => {
    const pruned = SEED_CATALOG.flatMap((rule) => rule.entries).filter((entry) => entry.prune !== undefined);
    for (const entry of pruned) {
      expect(entry.preconditions.some((check) => check.check === "tool_prune_only")).toBe(true);
      // Every place it looks is that tool's own binary, absolute or from home, never a name found on PATH (A2).
      for (const binary of entry.prune!.binaries) expect(binary, entry.tool).toMatch(new RegExp(`^(/|~/).*/${entry.tool}$`));
    }
    // pnpm's store prune is withheld: it also deletes in a cache folder no pin reaches (A2 audit F2).
    expect(pruned.map((entry) => entry.tool).sort()).toEqual(["uv"]);
  });

  test("only the first rules ship enabled, per platform", () => {
    expect(enabledRules("darwin").map((rule) => rule.id)).toEqual(["S1", "S2", "S3", "S5", "S6", "S8", "S9", "S10", "S11"]);
    const linux = enabledRules("linux");
    expect(linux.map((rule) => rule.id)).toEqual(["S1", "S3", "S5", "S6", "S8", "S9", "S10"]);
    for (const rule of linux) {
      for (const entry of rule.entries) expect(entry.platforms).toContain("linux");
    }
  });

  test("temp rules never reach system, hidden, or IPC entries, and temp and build rules wait for the lifecycle window", () => {
    expect(TEMP_NEVER).toEqual(expect.arrayContaining([".*", "com.apple.*", "discord-ipc-*"]));
    const s1 = ruleById("S1")!;
    const checks = s1.entries[0]!.preconditions.map((check) => check.check);
    expect(checks).toEqual(expect.arrayContaining(["lifecycle", "not_socket", "name_not", "no_process_inside"]));
    expect(s1.entries[0]!.roots).toEqual(SEED_TEMP_PATTERNS.map((pattern) => `$TMP/${pattern}`));
    for (const rule of SEED_CATALOG.filter((r) => r.kind === "temp_dir" || r.kind === "build_output")) {
      for (const entry of rule.entries) {
        expect(entry.preconditions.some((check) => check.check === "lifecycle"), rule.id).toBe(true);
      }
    }
  });
});
