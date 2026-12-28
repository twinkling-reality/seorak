/*
 * The resource contract in `@seorak/types` must say exactly what ADR 011 says.
 *
 * Three lanes build against this file at once: the collector ledger, the reads
 * and runner, and the primary UI. A field renamed in one place and not the other is a
 * read that silently empties. So this test reads the ADR itself and compares:
 *
 *   - every closed list in the ADR's tables (kinds, attribution, the three
 *     reason sets, fix and prevent actions, the tool families) against the
 *     exported constant, in order;
 *   - every string-literal union written inline in the ADR's TypeScript blocks
 *     against the exported constant for it;
 *   - every key path of every interface in those blocks against the same
 *     interface in `packages/types/src/resources.ts`.
 *
 * If the ADR changes, this fails until the contract follows, and the other way
 * round.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import {
  CAPACITY_BINDINGS,
  CAPACITY_REASONS,
  CAPACITY_REQUEST_LIMITS,
  CAPACITY_VERDICTS,
  FOOTPRINT_DRAINED_LAYERS,
  FOOTPRINT_LAYERS,
  FOOTPRINT_MACHINE_KINDS,
  KNOWN_RESOURCE_TOOLS,
  LEAK_CONFIDENCES,
  LEAK_REF_PATTERN,
  LEAK_STATUSES,
  MEMORY_PRESSURE_LEVELS,
  REQUEST_REF_PATTERN,
  RESOURCE_ACTIONS,
  RESOURCE_ACTION_LIMITS,
  RESOURCE_ACTION_REFUSAL_REASONS,
  RESOURCE_ATTRIBUTIONS,
  RESOURCE_FINGERPRINT_PATTERN,
  RESOURCE_FIX_ACTIONS,
  RESOURCE_FIX_VIAS,
  RESOURCE_KINDS,
  RESOURCE_LAYERS,
  RESOURCE_NEEDS_REVIEW_REASONS,
  RESOURCE_OWNER_STATES,
  RESOURCE_PREVENT_ACTIONS,
  RESOURCE_PROTECTED_REASONS,
  RESOURCE_READ_LIMITS,
  RESOURCE_REASONS,
  RESOURCE_REF_PATTERN,
  RESOURCE_SAFE_REASONS,
  RESOURCE_SCOPES,
  RESOURCE_STATES,
  isResourceAction,
  isResourceKind,
  isResourceNeedsReviewReason,
  isResourceReason,
  isResourceState,
} from "@seorak/types";

const ADR_PATH = fileURLToPath(
  new URL(
    "../../../docs/adr/011-machine-footprint-ownership-and-approved-reclaim.md",
    import.meta.url,
  ),
);
const SOURCE_PATH = fileURLToPath(
  new URL("../../types/src/resources.ts", import.meta.url),
);

const adr = readFileSync(ADR_PATH, "utf8");
const source = readFileSync(SOURCE_PATH, "utf8");

// ---------------------------------------------------------------------------
// Reading the ADR
// ---------------------------------------------------------------------------

/** First-column backticked tokens of the markdown table under `headerLine`,
 *  searching from the first line that contains `after` (if given). */
function tableColumn(headerLine: string, after?: string): string[] {
  const lines = adr.split("\n");
  let start = 0;
  if (after !== undefined) {
    start = lines.findIndex((line) => line.includes(after));
    expect(start, `ADR anchor ${after}`).toBeGreaterThanOrEqual(0);
  }
  const header = lines.findIndex(
    (line, index) => index >= start && line.trim() === headerLine,
  );
  expect(header, `ADR table ${headerLine}`).toBeGreaterThan(0);
  const out: string[] = [];
  for (let i = header + 2; i < lines.length; i += 1) {
    const line = lines[i]!.trim();
    if (!line.startsWith("|")) break;
    const cell = line.split("|")[1] ?? "";
    const token = /`([^`]+)`/.exec(cell);
    expect(token, `ADR row ${line}`).not.toBeNull();
    out.push(token![1]!);
  }
  return out;
}

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

const adrTypes = stripComments(
  [...adr.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1]).join("\n"),
);
const sourceTypes = stripComments(source);

/** The body of `interface <name> {...}`, braces included. */
function interfaceBlock(text: string, name: string): string {
  const match = new RegExp(`interface ${name}\\s*\\{`).exec(text);
  expect(match, `interface ${name}`).not.toBeNull();
  const open = match!.index + match![0].length - 1;
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === "{") depth += 1;
    if (text[i] === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(open, i + 1);
    }
  }
  throw new Error(`unclosed interface ${name}`);
}

/**
 * Every key path of an object type, with the type text written for it. Inline
 * object types (including inside `Array<{...}>`) are descended, so
 * `owner.sessionRef` and `projects.layers` are both paths.
 */
function keyPaths(block: string): Map<string, string> {
  const out = new Map<string, string>();
  let i = 0;
  const skipSpace = () => {
    while (i < block.length && /[\s;,]/.test(block[i]!)) i += 1;
  };
  const parseObject = (prefix: string): void => {
    // block[i] === "{"
    i += 1;
    for (;;) {
      skipSpace();
      if (i >= block.length) throw new Error("unterminated object");
      if (block[i] === "}") {
        i += 1;
        return;
      }
      const key = /^(\w+)\??\s*:/.exec(block.slice(i));
      if (key === null) {
        throw new Error(`no key at: ${block.slice(i, i + 40)}`);
      }
      i += key[0].length;
      const path = prefix === "" ? key[1]! : `${prefix}.${key[1]}`;
      let typeText = "";
      let depth = 0;
      for (;;) {
        const ch = block[i];
        if (ch === undefined) throw new Error("unterminated type");
        if (ch === "{") {
          parseObject(path);
          typeText += "{}";
          continue;
        }
        if (depth === 0 && (ch === ";" || ch === "}")) break;
        if (depth === 0 && ch === "\n") {
          const rest = block.slice(i).trimStart();
          if (!rest.startsWith("|")) break;
        }
        if (ch === "<" || ch === "(" || ch === "[") depth += 1;
        if (ch === ">" || ch === ")" || ch === "]") depth -= 1;
        typeText += ch;
        i += 1;
      }
      out.set(path, typeText.replace(/\s+/g, " ").trim());
    }
  };
  parseObject("");
  return out;
}

function literals(typeText: string | undefined): string[] {
  expect(typeText).toBeDefined();
  return [...typeText!.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
}

const adrShape = (name: string) => keyPaths(interfaceBlock(adrTypes, name));
const sourceShape = (name: string) => keyPaths(interfaceBlock(sourceTypes, name));

// ---------------------------------------------------------------------------

describe("ADR 011 closed lists", () => {
  test("resource kinds match the decision 2 table", () => {
    expect([...RESOURCE_KINDS]).toEqual(
      tableColumn("| Kind | Example | Layer (decision 9) |"),
    );
  });

  test("tool families match decision 2, and the list is open", () => {
    const sentence = /the tool family that makes it: ([^;]+);/.exec(adr);
    expect(sentence).not.toBeNull();
    const tools = [...sentence![1]!.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    expect([...KNOWN_RESOURCE_TOOLS]).toEqual(tools);
  });

  test("attribution matches the decision 3 table, strongest first", () => {
    expect([...RESOURCE_ATTRIBUTIONS]).toEqual(
      tableColumn("| Attribution | Evidence |"),
    );
  });

  test("safe, needs_review and protected reasons match decision 4", () => {
    expect([...RESOURCE_SAFE_REASONS]).toEqual(
      tableColumn("| Safe reason | Proof required |"),
    );
    expect([...RESOURCE_NEEDS_REVIEW_REASONS]).toEqual(
      tableColumn("| Reason | Meaning |", "- **`needs_review`**"),
    );
    expect([...RESOURCE_PROTECTED_REASONS]).toEqual(
      tableColumn("| Reason | Meaning |", "- **`protected`**"),
    );
  });

  test("fix and prevent actions match decision 8", () => {
    expect([...RESOURCE_FIX_ACTIONS]).toEqual(
      tableColumn("| Action | Offered on | What the runner does |"),
    );
    expect([...RESOURCE_PREVENT_ACTIONS]).toEqual(
      tableColumn("| Prevent | When | What happens |"),
    );
    expect([...RESOURCE_ACTIONS]).toEqual([
      ...RESOURCE_FIX_ACTIONS,
      ...RESOURCE_PREVENT_ACTIONS,
    ]);
  });

  test("reason sets are disjoint and RESOURCE_REASONS is their union", () => {
    const all = [
      ...RESOURCE_SAFE_REASONS,
      ...RESOURCE_NEEDS_REVIEW_REASONS,
      ...RESOURCE_PROTECTED_REASONS,
    ];
    expect(new Set(all).size).toBe(all.length);
    expect([...RESOURCE_REASONS]).toEqual(all);
    expect(all).toHaveLength(6 + 13 + 7);
  });
});

describe("ADR 011 inline unions", () => {
  const row = adrShape("ResourceRow");
  const footprint = adrShape("FootprintReading");
  const leak = adrShape("LeakFinding");
  const capacity = adrShape("CapacityReading");

  test("ResourceRow enums", () => {
    expect([...RESOURCE_SCOPES]).toEqual(literals(row.get("scope")));
    expect([...RESOURCE_LAYERS]).toEqual(literals(row.get("layer")));
    expect([...RESOURCE_OWNER_STATES]).toEqual(literals(row.get("owner.state")));
    expect([...RESOURCE_STATES]).toEqual(literals(row.get("state")));
    expect([...RESOURCE_FIX_ACTIONS]).toEqual(literals(row.get("fix")));
    // How a fix is carried out where it is not by removing the item: a tool's own prune (A2).
    expect([...RESOURCE_FIX_VIAS]).toEqual(literals(row.get("fixVia")));
    expect([...RESOURCE_FIX_VIAS]).toEqual(["tool_prune"]);
    expect([...RESOURCE_PREVENT_ACTIONS]).toEqual(literals(row.get("prevent")));
  });

  test("FootprintReading layers", () => {
    expect([...FOOTPRINT_LAYERS]).toEqual(literals(footprint.get("projects.layers")));
    expect([...FOOTPRINT_DRAINED_LAYERS]).toEqual(
      literals(footprint.get("drained.layer")),
    );
    // The runner drains machine temp groups, so a drain can report temp_dir.
    expect([...FOOTPRINT_DRAINED_LAYERS]).toEqual(["sediment", "surface", "water", "cache", "agent_data", "temp_dir"]);
    expect([...FOOTPRINT_MACHINE_KINDS]).toEqual(literals(footprint.get("machine.layers.kind")));
    expect([...FOOTPRINT_MACHINE_KINDS]).toEqual(["cache", "agent_data", "temp_dir"]);
  });

  test("LeakFinding enums", () => {
    expect([...LEAK_STATUSES]).toEqual(literals(leak.get("status")));
    expect([...LEAK_CONFIDENCES]).toEqual(literals(leak.get("tracedTo.confidence")));
    // A finding offers one Prevent, or none (U7w2).
    expect(literals(leak.get("prevent"))).toEqual(["fix_at_source"]);
  });

  test("CapacityReading enums and CapacityReason", () => {
    expect([...CAPACITY_VERDICTS]).toEqual(literals(capacity.get("verdict")));
    expect([...CAPACITY_BINDINGS]).toEqual(literals(capacity.get("binding")));
    expect([...MEMORY_PRESSURE_LEVELS]).toEqual(
      literals(capacity.get("memory.pressure")),
    );
    const alias = /type CapacityReason =([^;]+);/.exec(adrTypes);
    expect(alias).not.toBeNull();
    expect([...CAPACITY_REASONS]).toEqual(literals(alias![1]));
  });
});

describe("ADR 011 shapes, field for field", () => {
  for (const name of [
    "ResourceRow",
    "ResourceLastOutcome",
    "LayerTotals",
    "FootprintReading",
    "LeakFinding",
    "CapacityReading",
  ]) {
    test(`${name} has exactly the ADR's key paths`, () => {
      expect([...sourceShape(name).keys()].sort()).toEqual(
        [...adrShape(name).keys()].sort(),
      );
    });
  }

  test("the shape reader descends nested and array object types", () => {
    const row = [...adrShape("ResourceRow").keys()];
    expect(row).toContain("owner.sessionRef");
    expect(row).toContain("bytes.private");
    expect(row).toContain("pending.requestRef");
    expect(row).toContain("group.measuredMembers");
    expect(row).toContain("group.eligible");
    expect(row).toContain("group.eligibleBytes");
    expect(row).toContain("lastOutcome");
    expect(row).toHaveLength(20 + 4 + 3 + 2 + 4);
    const footprint = [...adrShape("FootprintReading").keys()];
    expect(footprint).toContain("projects.sessions.ended");
    expect(footprint).toContain("machine.layers.totals");
    expect(footprint).toContain("drained.bytesFreed");
  });

  test("nullable fields stay nullable (unmeasured is null, never 0)", () => {
    const adrRow = adrShape("ResourceRow");
    const srcRow = sourceShape("ResourceRow");
    const adrTotals = adrShape("LayerTotals");
    const srcTotals = sourceShape("LayerTotals");
    for (const [shapeAdr, shapeSrc] of [
      [adrRow, srcRow],
      [adrTotals, srcTotals],
      [adrShape("FootprintReading"), sourceShape("FootprintReading")],
      [adrShape("LeakFinding"), sourceShape("LeakFinding")],
      [adrShape("CapacityReading"), sourceShape("CapacityReading")],
    ] as const) {
      for (const [path, typeText] of shapeAdr) {
        const nullable = /\bnull\b/.test(typeText);
        expect(
          /\bnull\b/.test(shapeSrc.get(path) ?? ""),
          `${path} nullable`,
        ).toBe(nullable);
      }
    }
  });
});

describe("refs, fingerprints and limits", () => {
  const hex32 = "0123456789abcdef0123456789abcdef";

  test("opaque refs are a prefix plus 32 lowercase hex", () => {
    for (const [pattern, prefix] of [
      [RESOURCE_REF_PATTERN, "rsc_"],
      [LEAK_REF_PATTERN, "leak_"],
      [REQUEST_REF_PATTERN, "req_"],
    ] as const) {
      expect(pattern.test(`${prefix}${hex32}`)).toBe(true);
      expect(pattern.test(`${prefix}${hex32.toUpperCase()}`)).toBe(false);
      expect(pattern.test(`${prefix}${hex32.slice(1)}`)).toBe(false);
      expect(pattern.test(`${prefix}${hex32}0`)).toBe(false);
      expect(pattern.test(`x${prefix}${hex32}`)).toBe(false);
      expect(pattern.test(hex32)).toBe(false);
    }
    expect(RESOURCE_REF_PATTERN.test(`leak_${hex32}`)).toBe(false);
  });

  test("a fingerprint is 64 lowercase hex", () => {
    expect(RESOURCE_FINGERPRINT_PATTERN.test(hex32 + hex32)).toBe(true);
    expect(RESOURCE_FINGERPRINT_PATTERN.test(hex32)).toBe(false);
    expect(RESOURCE_FINGERPRINT_PATTERN.test((hex32 + hex32).toUpperCase())).toBe(
      false,
    );
  });

  test("read and action limits are the ADR's", () => {
    expect(RESOURCE_READ_LIMITS.listPageMax).toBe(100);
    expect(RESOURCE_READ_LIMITS.footprintProjectsMax).toBe(64);
    expect(RESOURCE_READ_LIMITS.leakSessionRefsMax).toBe(5);
    expect([...RESOURCE_READ_LIMITS.leakRangeDays]).toEqual([7, 30]);
    expect(CAPACITY_REQUEST_LIMITS).toEqual({ min: 1, max: 32, default: 1 });
    expect(RESOURCE_ACTION_LIMITS.requestLifetimeMs).toBe(10 * 60_000);
  });

  test("the action route's own limits stand apart from the runner's per-run bound", () => {
    // The inbox cap counts request files waiting in the inbox; the runner's
    // bound (decision 8c, 500 items a run) counts what one run may act on. They
    // are different quantities, so neither may be read as the other.
    expect(RESOURCE_ACTION_LIMITS).toEqual({
      requestLifetimeMs: 10 * 60_000,
      requestBodyMaxBytes: 4_096,
      inboxRequestFilesMax: 256,
    });
  });

  test("an action request is refused for one of a closed list of reasons", () => {
    expect([...RESOURCE_ACTION_REFUSAL_REASONS]).toEqual([
      "invalid_request",
      "unknown_ref",
      "stale_fingerprint",
      "not_offered",
      "unacknowledged",
      "already_pending",
      "inbox_full",
      "inbox_unavailable",
      "ledger_unavailable",
      "actions_disabled",
    ]);
  });
});

describe("closed-set guards", () => {
  test("accept members and reject everything else", () => {
    for (const kind of RESOURCE_KINDS) expect(isResourceKind(kind)).toBe(true);
    for (const state of RESOURCE_STATES) expect(isResourceState(state)).toBe(true);
    for (const action of RESOURCE_ACTIONS) expect(isResourceAction(action)).toBe(true);
    for (const reason of RESOURCE_REASONS) expect(isResourceReason(reason)).toBe(true);
    for (const reason of RESOURCE_NEEDS_REVIEW_REASONS) {
      expect(isResourceNeedsReviewReason(reason)).toBe(true);
    }
    for (const bad of ["", "source", "Worktree", null, undefined, 3, {}]) {
      expect(isResourceKind(bad)).toBe(false);
      expect(isResourceAction(bad)).toBe(false);
    }
    expect(isResourceState("junk")).toBe(false);
    expect(isResourceReason("junk")).toBe(false);
    expect(isResourceNeedsReviewReason("source")).toBe(false);
    expect(isResourceNeedsReviewReason("restores_from_lockfile")).toBe(false);
  });
});
