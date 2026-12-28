/*
 * The classifier (ADR 011 decision 4): safe, needs_review, or protected,
 * from evidence the scanner gathers. Pure: every fixture is data, and the
 * audit's ASK tier is a table every row of which must classify as the ADR
 * states. A check that could not run makes a resource `needs_review` with
 * `unverified`, never `safe`.
 */
import { RESOURCE_REASONS, RESOURCE_SAFE_REASONS, type ResourceReason, type ResourceSafeReason } from "@seorak/types";
import { describe, expect, test } from "vitest";
import { enabledRules } from "../src/resources/catalog.ts";
import {
  catalogEntryFor,
  classify,
  classifyGroup,
  classifyTraced,
  CONSULTED_EVIDENCE,
  GROUP_MEMBER_DISQUALIFIERS,
  LIFECYCLE_GRACE_MS,
  LIFECYCLE_QUIET_MS,
  groupFingerprint,
  PRECONDITION_EVIDENCE,
  requiredEvidence,
  resourceFingerprint,
  SAFE_PROOFS,
  type ClassifierContext,
  type ClassifierEvidence,
  type GroupEvidence,
} from "../src/resources/classifier.ts";
import { resourceIdFor } from "../src/resources/ids.ts";
import { cleanOffered } from "../src/resources/offers.ts";
import { failClosedClassifier } from "../src/resources/query.ts";
import { TEMP_MEMBER_FLAGS, TEMP_MEMBER_FLAGS_ALL, type ResourceRecord } from "../src/resources/store.ts";
import { TEMP_ROOT, sampleGroupRecord } from "./fixtures/resources/records.ts";
import {
  ASK_TABLE,
  CONTEXT,
  DAY,
  goodEvidence,
  HOME,
  HOUR,
  IGNORED,
  NOW,
  NOW_MS,
  REASON_TABLE,
  record,
  SAFE_TABLE,
  type ClassifierFixture,
} from "./fixtures/resources/ask.ts";
import { AUDIT_U6A } from "./fixtures/resources/audit-u6a.ts";
import { AUDIT_U6A2 } from "./fixtures/resources/audit-u6a2.ts";

const run = (fixture: Pick<ClassifierFixture, "record" | "evidence">, context: ClassifierContext = CONTEXT) =>
  classify(fixture.record, fixture.evidence, context, NOW);

describe("the audit's ASK tier", () => {
  test.each(ASK_TABLE.map((row) => [row.item, row] as const))("%s", (_item, row) => {
    const verdict = run(row);
    expect({ state: verdict.state, reasons: verdict.reasons }).toEqual(row.expected);
  });
});

describe("the U6a audit's inputs", () => {
  test.each(AUDIT_U6A.map((row) => [`${row.finding}: ${row.item}`, row] as const))("%s", (_item, row) => {
    const verdict = run(row, row.context);
    expect({ state: verdict.state, reasons: verdict.reasons, fix: verdict.fix }).toEqual(row.expected);
  });
});

describe("the U6a2 re-audit's inputs", () => {
  test.each(AUDIT_U6A2.map((row) => [`${row.finding}: ${row.item}`, row] as const))("%s", (_item, row) => {
    const verdict = run(row, row.context);
    expect({ state: verdict.state, reasons: verdict.reasons, fix: verdict.fix }).toEqual(row.expected);
  });
});

/** Each safe fixture made by a session that ended an hour after its last write: the owned path of the lifecycle rule. */
function ownedVariants(): ClassifierFixture[] {
  return SAFE_TABLE.map((row) => {
    const newest = row.record.lastActivityAt === null ? NOW_MS - 30 * DAY : Date.parse(row.record.lastActivityAt);
    return {
      ...row,
      item: `${row.item}, owned`,
      record: { ...row.record, owner: { ...row.record.owner, attribution: "lineage" as const, sessionId: "s-9", state: "ended" as const } },
      evidence: { ...row.evidence, ownerEndedAtMs: newest + HOUR },
    };
  });
}

describe("clean through a tool's own prune (A2)", () => {
  const uv = SAFE_TABLE.find((row) => row.record.tool === "uv")!;
  const uvPrune = enabledRules("darwin").flatMap((rule) => rule.entries).find((entry) => entry.tool === "uv")!.prune!;

  test("offered on the uv cache only while the context finds a binary Seorak trusts for that entry's own prune", () => {
    const asked: unknown[] = [];
    const found = run(uv, { ...CONTEXT, pruneResolves: (prune) => (asked.push(prune), true) });
    expect({ state: found.state, reasons: found.reasons, fix: found.fix }).toEqual({ state: "safe", reasons: ["refetches_from_registry"], fix: "clean" });
    expect(asked).toEqual([uvPrune]);
    // None found, or nothing to ask: safe all the same, with nothing offered.
    for (const context of [{ ...CONTEXT, pruneResolves: () => false }, CONTEXT]) {
      const verdict = run(uv, context);
      expect({ state: verdict.state, reasons: verdict.reasons, fix: verdict.fix }).toEqual({ state: "safe", reasons: ["refetches_from_registry"], fix: null });
    }
  });

  test("never asked for an entry that removes directly, or for a row that is not safe", () => {
    const never = { ...CONTEXT, pruneResolves: (): boolean => { throw new Error("asked"); } };
    const direct = SAFE_TABLE.filter((row) => row.record.kind === "cache" && row.record.tool !== "uv" && row.fix === "clean");
    expect(direct.length).toBeGreaterThan(0);
    for (const row of direct) expect(run(row, never).fix, row.item).toBe("clean");
    const busy = run({ record: uv.record, evidence: { ...uv.evidence, processInside: true } }, never);
    // A busy cache whose entry prunes only through its tool is never moved to the Trash instead.
    expect({ state: busy.state, fix: busy.fix }).toEqual({ state: "needs_review", fix: null });
  });
});

describe("what a decision reads", () => {
  test("a safe decision reads no evidence outside its proof's fields and the consulted ones", () => {
    const owned = ownedVariants();
    for (const row of [...SAFE_TABLE, ...owned]) {
      const { result, read } = classifyTraced(row.record, row.evidence, CONTEXT, NOW);
      expect(result.state, row.item).toBe("safe");
      const reason = result.reasons[0] as ResourceSafeReason;
      const allowed = new Set([...requiredEvidence(reason, catalogEntryFor(row.record, CONTEXT)), ...CONSULTED_EVIDENCE]);
      expect([...read].filter((field) => !allowed.has(field)), row.item).toEqual([]);
    }
    // The owned path reads the owner's end, so the consulted list is exercised, not just allowed.
    expect(owned.some((row) => classifyTraced(row.record, row.evidence, CONTEXT, NOW).read.has("ownerEndedAtMs"))).toBe(true);
  });

  test("a consulted field's null takes the stricter path: it never turns a decision safe", () => {
    for (const row of SAFE_TABLE.filter((fixture) => fixture.record.kind === "dependencies" || fixture.record.kind === "temp_dir")) {
      const owned = { ...row.record, owner: { ...row.record.owner, attribution: "lineage" as const, sessionId: "s-9", state: "ended" as const } };
      for (const writtenAgo of [HOUR, 12 * HOUR, 2 * DAY + HOUR, 4 * DAY, 8 * DAY]) {
        for (const endedAgo of [30 * 60_000, 2 * HOUR, 2 * DAY, 5 * DAY, 10 * DAY]) {
          const written = { ...owned, lastActivityAt: new Date(NOW_MS - writtenAgo).toISOString() };
          const known = run({ record: written, evidence: { ...row.evidence, ownerEndedAtMs: NOW_MS - endedAgo } });
          for (const field of CONSULTED_EVIDENCE) {
            const unknown = run({ record: written, evidence: { ...row.evidence, ownerEndedAtMs: NOW_MS - endedAgo, [field]: null } });
            if (known.state !== "safe") expect(unknown.state, `${row.item} ${field} ${writtenAgo} ${endedAgo}`).not.toBe("safe");
          }
        }
      }
    }
  });
});

describe("safe needs positive evidence for its one reason", () => {
  test.each(SAFE_TABLE.map((row) => [row.item, row] as const))("%s", (_item, row) => {
    const verdict = run(row);
    expect({ state: verdict.state, reasons: verdict.reasons }).toEqual(row.expected);
    expect(verdict.reasons).toHaveLength(1);
    expect(RESOURCE_SAFE_REASONS).toContain(verdict.reasons[0]);
    expect({ fix: verdict.fix, prevent: verdict.prevent }).toEqual({ fix: row.fix, prevent: row.prevent });
  });

  test("every reason the types name is produced by some fixture", () => {
    const seen = new Set<ResourceReason>();
    for (const row of [...ASK_TABLE, ...SAFE_TABLE, ...REASON_TABLE]) for (const reason of run(row).reasons) seen.add(reason);
    expect([...RESOURCE_REASONS].filter((reason) => !seen.has(reason))).toEqual([]);
  });

  test.each(REASON_TABLE.map((row) => [row.item, row] as const))("%s", (_item, row) => {
    const verdict = run(row);
    expect({ state: verdict.state, reasons: verdict.reasons }).toEqual(row.expected);
  });
});

describe("what each safe proof rests on", () => {
  test("every evidence field the table names for a proof removes safe when null, and every other field changes nothing", () => {
    for (const row of [...SAFE_TABLE, ...ownedVariants()]) {
      const baseline = run(row);
      expect(baseline.state, row.item).toBe("safe");
      const reason = baseline.reasons[0] as ResourceSafeReason;
      const required = new Set(requiredEvidence(reason, catalogEntryFor(row.record, CONTEXT)));
      // A consulted field the decision read applies to this row, so it is required here too.
      const { read } = classifyTraced(row.record, row.evidence, CONTEXT, NOW);
      for (const field of CONSULTED_EVIDENCE) if (read.has(field)) required.add(field);
      for (const key of Object.keys(row.evidence) as Array<keyof ClassifierEvidence>) {
        const verdict = run({ record: row.record, evidence: { ...row.evidence, [key]: null } });
        if (required.has(key)) {
          expect(verdict.state, `${row.item}: ${key} null`).toBe("needs_review");
          expect(verdict.reasons, `${row.item}: ${key} null`).toContain("unverified");
        } else {
          // Consulting a field the table does not name for this proof fails here.
          expect(verdict, `${row.item}: ${key} null is not in the table`).toEqual(baseline);
        }
      }
    }
  });

  test("every safe reason and every enabled catalog rule has a safe fixture", () => {
    const reasons = new Set(SAFE_TABLE.map((row) => row.expected.reasons[0]));
    expect([...RESOURCE_SAFE_REASONS].filter((reason) => !reasons.has(reason))).toEqual([]);
    const rules = new Set(SAFE_TABLE.map((row) => row.record.ruleId));
    expect(enabledRules("darwin").map((rule) => rule.id).filter((id) => !rules.has(id))).toEqual([]);
  });

  test("every proof needs the checks every path row needs, and the checkout check above all", () => {
    for (const reason of RESOURCE_SAFE_REASONS) {
      const required = requiredEvidence(reason, null);
      for (const key of ["realPath", "stat", "placement", "keep", "processInside", "synced", "checkoutInside"] as const) {
        expect(required.has(key), `${reason} needs ${key}`).toBe(true);
      }
      // Package contents restore from the lockfile; anywhere else a credential name stops it.
      expect(required.has("credentialFiles"), `${reason} credentials`).toBe(reason !== "restores_from_lockfile");
    }
    expect(SAFE_PROOFS.restores_from_lockfile.evidence).toEqual(expect.arrayContaining(["restore", "build"]));
    expect(SAFE_PROOFS.recreatable_worktree.evidence).toContain("git");
    expect(PRECONDITION_EVIDENCE.app_not_running).toEqual(["appRunning"]);
  });

  test("proofs that come from the catalog need an entry that names the row's own pattern", () => {
    expect(Object.entries(SAFE_PROOFS).filter(([, proof]) => proof.rule).map(([reason]) => reason).sort()).toEqual(
      ["refetches_from_registry", "superseded_version", "unreferenced_temp"],
    );
    const temp = SAFE_TABLE.find((row) => row.record.kind === "temp_dir")!;
    // Not a seed prefix, not learned, not a repository's label: S1 does not name it.
    const unnamed = { ...temp.record, pattern: "$TMP/elsewhere-*" };
    expect(run({ record: unnamed, evidence: temp.evidence })).toMatchObject({ state: "needs_review", reasons: ["unverified"] });
    expect(run(temp, { ...CONTEXT, tempPatterns: [] })).toMatchObject({ state: "needs_review", reasons: ["unverified"] });
    const seedPath = "/private/var/folders/xy/T/live-run-1";
    const seed = { ...temp.record, location: { type: "path" as const, path: seedPath }, pattern: "$TMP/live-*" };
    const { tempPatterns: _learned, ...seedOnly } = CONTEXT;
    expect(run({ record: seed, evidence: { ...temp.evidence, realPath: seedPath } }, seedOnly)).toMatchObject({ state: "safe" });
  });

  test("a path row's name must match its pattern's last segment, in any spelling the braces give", () => {
    const codex = SAFE_TABLE.find((row) => row.record.pattern === "~/.codex/{.tmp,cache}")!;
    const at = (name: string) => ({ ...codex.record, location: { type: "path" as const, path: `/Users/dev/.codex/${name}` } });
    expect(catalogEntryFor(at("cache"), CONTEXT)).not.toBeNull();
    expect(catalogEntryFor(at(".tmp"), CONTEXT)).not.toBeNull();
    expect(catalogEntryFor(at("sessions"), CONTEXT)).toBeNull();
  });

  test("re-check of 362068bc, B1: the catalog entry needs no case lookup, as Lane 2's runner builds its context without one", () => {
    const codex = SAFE_TABLE.find((row) => row.record.pattern === "~/.codex/{.tmp,cache}")!;
    const record = { ...codex.record, location: { type: "path" as const, path: "/Users/dev/.codex/cache" } };
    // The runner's shape: no foldsCase, and home given beside what the catalog reads.
    const { foldsCase: _unused, ...runnerContext } = CONTEXT;
    expect(catalogEntryFor(record, runnerContext)).toEqual(catalogEntryFor(record, CONTEXT));
    const runnerShape = { platform: CONTEXT.platform, home: "/Users/dev", seorakDir: "/Users/dev/.seorak", registeredCheckouts: [] };
    expect(catalogEntryFor(record, runnerShape)).not.toBeNull();
  });

  test("a learned temp pattern names its group only with three literal characters before its first wildcard; built-ins need one", () => {
    const temp = SAFE_TABLE.find((row) => row.record.kind === "temp_dir")!;
    const named = (name: string, pattern: string, learned: string[]) =>
      catalogEntryFor({ ...temp.record, location: { type: "path", path: `/private/var/folders/xy/T/${name}` }, pattern: `$TMP/${pattern}` }, { ...CONTEXT, tempPatterns: learned });
    expect(named("a-run", "a*", ["a*"])).toBeNull();
    expect(named("ab-run", "ab-*", ["ab-*"])).toBeNull();
    expect(named("abc-run", "abc-*", ["abc-*"])).not.toBeNull();
    // cw[0-9]* has two literal characters: a built-in, so it still names its group.
    expect(named("cw12", "cw[0-9]*", ["cw[0-9]*"])).not.toBeNull();
    expect(named("cw12", "cw[0-9]*", [])).not.toBeNull();
  });
});

describe("fail closed", () => {

  test("a written path that does not resolve plainly is unverified, and protection checks every spelling", () => {
    const temp = SAFE_TABLE.find((row) => row.record.kind === "temp_dir")!;
    const dotted = { ...temp.record, location: { type: "path" as const, path: "/private/var/folders/xy/T/./vitest-quiet" } };
    expect(run({ record: dotted, evidence: temp.evidence })).toMatchObject({ state: "needs_review", reasons: ["unverified"] });
  });

  test("credential names stop every kind but dependencies, whose contents restore from the lockfile", () => {
    const deps = SAFE_TABLE.find((row) => row.record.kind === "dependencies")!;
    expect(run({ record: deps.record, evidence: { ...deps.evidence, credentialFiles: 3 } })).toMatchObject({ state: "safe" });
    const temp = SAFE_TABLE.find((row) => row.record.kind === "temp_dir")!;
    expect(run({ record: temp.record, evidence: { ...temp.evidence, credentialFiles: 1 } })).toMatchObject({ state: "needs_review", reasons: ["holds_credentials"] });
  });

  test("an unmeasured size or an unknown last change is unverified, never safe", () => {
    const temp = SAFE_TABLE.find((row) => row.record.kind === "temp_dir")!;
    const unmeasured = { ...temp.record, bytes: { ...temp.record.bytes, private: null } };
    expect(run({ record: unmeasured, evidence: temp.evidence })).toMatchObject({ state: "needs_review", reasons: ["unverified"] });
    const unknownChange = { ...temp.record, lastActivityAt: null };
    expect(run({ record: unknownChange, evidence: temp.evidence })).toMatchObject({ state: "needs_review", reasons: ["unverified"] });
  });

  test("a rule the catalog no longer ships, or ships later, admits nothing", () => {
    const chrome = SAFE_TABLE.find((row) => row.record.tool === "chrome")!;
    expect(run({ record: { ...chrome.record, ruleId: "S99" }, evidence: chrome.evidence })).toMatchObject({ state: "needs_review", reasons: ["unverified"] });
    const unity = record({ kind: "build_output", path: "/Users/dev/code/alpha/game/Library", tool: "unity", root: "/Users/dev/code/alpha", ruleId: "S4", pattern: "<repo>/**/Library", lastActivityAgoMs: 5 * DAY });
    const evidence = goodEvidence(unity.location.type === "path" ? unity.location.path : "", { build: { ignored: true, trackedInside: false }, siblingExists: true });
    expect(run({ record: unity, evidence })).toMatchObject({ state: "needs_review", reasons: ["unverified"] });
  });

  test("git facts that could not be read are unverified: the default branch, or stale locks without a process snapshot", () => {
    const worktree = SAFE_TABLE.find((row) => row.record.kind === "worktree")!;
    const git = worktree.evidence.git!;
    expect(run({ record: worktree.record, evidence: { ...worktree.evidence, git: { ...git, merged: null } } })).toMatchObject({ state: "needs_review", reasons: ["unverified"] });
    expect(run({ record: worktree.record, evidence: { ...worktree.evidence, git: { ...git, staleLocks: null } } })).toMatchObject({ state: "needs_review", reasons: ["unverified"] });
  });

  test("a worktree whose HEAD could not be read is unverified, whoever made it", () => {
    const worktree = SAFE_TABLE.find((row) => row.record.kind === "worktree")!;
    const git = { ...worktree.evidence.git!, head: null };
    const unowned = { ...worktree.record, owner: { ...worktree.record.owner, attribution: "none" as const, sessionId: null, state: "unknown" as const } };
    expect(run({ record: unowned, evidence: { ...worktree.evidence, git } })).toMatchObject({ state: "needs_review", reasons: ["unverified"] });
  });

  test("re-check of b7316c93, finding 1: a worktree whose status reports no commit, so pushed is not known, is unverified, never recreatable", () => {
    const worktree = SAFE_TABLE.find((row) => row.record.kind === "worktree")!;
    const git = { ...worktree.evidence.git!, head: "a".repeat(40), pushed: null, merged: null };
    expect(run({ record: worktree.record, evidence: { ...worktree.evidence, git } })).toMatchObject({ state: "needs_review", reasons: ["unverified"] });
    expect(run({ record: worktree.record, evidence: { ...worktree.evidence, git: { ...git, merged: true } } })).toMatchObject({ state: "needs_review", reasons: ["unverified"] });
  });

  test("F12f: a worktree whose lock could not be read is unverified, whoever made it", () => {
    const worktree = SAFE_TABLE.find((row) => row.record.kind === "worktree")!;
    const git = { ...worktree.evidence.git!, locked: null };
    const unowned = { ...worktree.record, owner: { ...worktree.record.owner, attribution: "none" as const, sessionId: null, state: "unknown" as const } };
    expect(run({ record: unowned, evidence: { ...worktree.evidence, git } })).toMatchObject({ state: "needs_review", reasons: ["unverified"] });
    expect(run({ record: worktree.record, evidence: { ...worktree.evidence, git } })).toMatchObject({ state: "needs_review", reasons: ["unverified"] });
  });

  test("an evidence path that could not be resolved still meets the written path's protections", () => {
    const ssh = REASON_TABLE.find((row) => row.item === "the ssh folder")!;
    expect(run({ record: ssh.record, evidence: { ...ssh.evidence, realPath: null } })).toMatchObject({ state: "protected", reasons: ["credential_home"] });
  });

  test("a real path that differs from the written one is what protection checks, and is outside the row's root", () => {
    const chrome = SAFE_TABLE.find((row) => row.record.tool === "chrome")!;
    const verdict = run({ record: chrome.record, evidence: { ...chrome.evidence, realPath: "/Users/dev/.ssh/cache" } });
    expect(verdict).toMatchObject({ state: "protected", reasons: ["credential_home", "outside_roots"] });
  });

  test("a real path that differs but stays under the row's root is unverified; one differing only in case is no difference only where every volume involved folds", () => {
    const deps = SAFE_TABLE.find((row) => row.record.kind === "dependencies")!;
    const moved = run({ record: deps.record, evidence: { ...deps.evidence, realPath: "/Users/dev/code/alpha/packages/x/node_modules" } });
    expect(moved).toMatchObject({ state: "needs_review", reasons: ["unverified"] });
    const cased = { record: deps.record, evidence: { ...deps.evidence, realPath: "/Users/dev/code/alpha/Node_Modules" } };
    const asked: string[] = [];
    const answering = (answer: boolean | null) => (path: string) => (asked.push(path), answer);
    // On whatever platform: the probe's answer decides, and only "folds" for every volume makes the two one place.
    for (const platform of ["darwin", "linux"] as const) {
      expect(run(cased, { ...CONTEXT, platform, foldsCase: answering(true) }), platform).toMatchObject({ state: "safe" });
      expect(run(cased, { ...CONTEXT, platform, foldsCase: answering(false) }), platform).toMatchObject({ state: "needs_review", reasons: ["unverified"] });
      expect(run(cased, { ...CONTEXT, platform, foldsCase: answering(null) }), platform).toMatchObject({ state: "needs_review", reasons: ["unverified"] });
    }
    // Asked about the folder each spelling names the differing component in (re-check of 362068bc, N2), nothing else.
    expect(new Set(asked)).toEqual(new Set(["/Users/dev/code/alpha"]));
    // A folder unknown is not a folder that folds, though the paths' own volume does.
    const one = (path: string) => (path.includes("Node_Modules") || path.endsWith("node_modules") ? true : null);
    expect(run(cased, { ...CONTEXT, foldsCase: one })).toMatchObject({ state: "needs_review", reasons: ["unverified"] });
  });

  test("a real path inside the row's root only in another case is outside it unless every volume involved folds", () => {
    const deps = SAFE_TABLE.find((row) => row.record.kind === "dependencies")!;
    const recased = { record: deps.record, evidence: { ...deps.evidence, realPath: "/Users/dev/code/ALPHA/packages/x/node_modules" } };
    expect(run(recased, { ...CONTEXT, foldsCase: () => true })).toMatchObject({ state: "needs_review", reasons: ["unverified"] });
    expect(run(recased, { ...CONTEXT, foldsCase: () => false })).toMatchObject({ state: "protected", reasons: ["outside_roots"] });
    expect(run(recased, { ...CONTEXT, foldsCase: () => null })).toMatchObject({ state: "protected", reasons: ["outside_roots"] });
  });

  test("dependencies consult git like a build folder: a tracked file inside is source, and unknown or not ignored is unverified", () => {
    const deps = SAFE_TABLE.find((row) => row.record.kind === "dependencies")!;
    expect(run({ record: deps.record, evidence: { ...deps.evidence, build: { ignored: true, trackedInside: true } } })).toMatchObject({ state: "protected", reasons: ["source"] });
    expect(run({ record: deps.record, evidence: { ...deps.evidence, build: { ignored: false, trackedInside: false } } })).toMatchObject({ state: "needs_review", reasons: ["unverified"] });
    expect(run({ record: deps.record, evidence: { ...deps.evidence, build: null } })).toMatchObject({ state: "needs_review", reasons: ["unverified"] });
  });

  test("a checkout anywhere inside is source; not knowing is unverified", () => {
    for (const row of SAFE_TABLE) {
      expect(run({ record: row.record, evidence: { ...row.evidence, checkoutInside: true } }), row.item).toMatchObject({ state: "protected", reasons: ["source"] });
      expect(run({ record: row.record, evidence: { ...row.evidence, checkoutInside: null } }), row.item).toMatchObject({ state: "needs_review", reasons: ["unverified"] });
    }
  });

  test("a manifest alone restores only for the tools that resolve from it; anything else needs a lockfile", () => {
    const deps = SAFE_TABLE.find((row) => row.record.kind === "dependencies")!;
    const manifest = { ...deps.evidence, restore: { source: "manifest" as const, tracked: true } };
    for (const tool of ["uv", "poetry", "pip", "pipenv"]) {
      expect(run({ record: { ...deps.record, tool }, evidence: manifest }), tool).toMatchObject({ state: "safe" });
    }
    for (const tool of ["npm", "pnpm", "yarn", "bun", "deno", "cargo"]) {
      expect(run({ record: { ...deps.record, tool }, evidence: manifest }), tool).toMatchObject({ state: "needs_review", reasons: ["not_reproducible"] });
    }
  });

  test("with no proof and nothing else to say: owner_unknown when no one made it, not_reproducible for dependencies, unverified otherwise", () => {
    const owned = (shape: Parameters<typeof record>[0]) => record({ ...shape, attribution: "recorded", ownerState: "ended" });
    const cache = owned({ kind: "cache", path: "/Users/dev/Library/Caches/ms-playwright", tool: "playwright" });
    expect(run({ record: cache, evidence: goodEvidence("/Users/dev/Library/Caches/ms-playwright", { ownerEndedAtMs: NOW_MS - 5 * DAY }) })).toMatchObject({
      state: "needs_review",
      reasons: ["unverified"],
    });
    const cargo = SAFE_TABLE.find((row) => row.record.tool === "cargo" && row.record.kind === "build_output")!;
    expect(run({ record: cargo.record, evidence: { ...cargo.evidence, siblingExists: false } })).toMatchObject({ state: "needs_review", reasons: ["unverified"] });
  });
});

describe("the lifecycle rule", () => {
  test("uses ADR 011's grace periods for owned items and quiet windows for the rest", () => {
    expect(LIFECYCLE_GRACE_MS).toMatchObject({ temp_dir: HOUR, build_output: HOUR, process: HOUR, worktree: DAY, dependencies: DAY, agent_data: DAY });
    expect(LIFECYCLE_QUIET_MS).toMatchObject({ temp_dir: 2 * DAY, build_output: DAY, worktree: 3 * DAY, dependencies: 3 * DAY, agent_data: 7 * DAY });
  });

  test("an owned item waits for its grace period after the owner ended; an unowned one for its quiet window", () => {
    const deps = SAFE_TABLE.find((row) => row.record.kind === "dependencies")!;
    const owned = { ...deps.record, owner: { ...deps.record.owner, attribution: "lineage" as const, sessionId: "s-9", state: "ended" as const } };
    const at = (endedAgo: number) => run({ record: owned, evidence: { ...deps.evidence, ownerEndedAtMs: NOW_MS - endedAgo } });
    expect(at(DAY - 1_000)).toMatchObject({ state: "needs_review", reasons: ["recently_active"] });
    expect(at(DAY + 1_000)).toMatchObject({ state: "safe" });

    const quiet = (ago: number) => run({ record: { ...deps.record, lastActivityAt: new Date(NOW_MS - ago).toISOString() }, evidence: deps.evidence });
    expect(quiet(3 * DAY - 1_000)).toMatchObject({ state: "needs_review", reasons: ["recently_active"] });
    expect(quiet(3 * DAY + 1_000)).toMatchObject({ state: "safe" });
  });

  test("content written after the owner ended waits out the quiet window, then the quiet-window rule decides", () => {
    const deps = SAFE_TABLE.find((row) => row.record.kind === "dependencies")!;
    const owned = { ...deps.record, owner: { ...deps.record.owner, attribution: "lineage" as const, sessionId: "s-9", state: "ended" as const } };
    const written = (ago: number) => ({ ...owned, lastActivityAt: new Date(NOW_MS - ago).toISOString() });
    const ended = { ...deps.evidence, ownerEndedAtMs: NOW_MS - 5 * DAY };
    // Written after the end, inside the three-day quiet window: recently active.
    expect(run({ record: written(3 * DAY - 1_000), evidence: ended })).toMatchObject({ state: "needs_review", reasons: ["recently_active"] });
    // Written after the end, longer ago than the quiet window: not recently active forever.
    expect(run({ record: written(3 * DAY + 1_000), evidence: ended })).toMatchObject({ state: "safe" });
    // Written before the end: the grace period after the end decides.
    expect(run({ record: written(6 * DAY), evidence: ended })).toMatchObject({ state: "safe" });
    // An owned item still needs a newest change it can read.
    expect(run({ record: { ...owned, lastActivityAt: null }, evidence: ended })).toMatchObject({ state: "needs_review", reasons: ["unverified"] });
  });

  test("an owner that ended at an unknown time is unverified, however quiet the item: its grace period cannot be counted", () => {
    const worktree = SAFE_TABLE.find((row) => row.record.kind === "worktree")!;
    const owned = { ...worktree.record, owner: { ...worktree.record.owner, attribution: "lineage" as const, sessionId: "s-9", state: "ended" as const } };
    for (const ago of [DAY, 30 * DAY]) {
      const quiet = { ...owned, lastActivityAt: new Date(NOW_MS - ago).toISOString() };
      expect(run({ record: quiet, evidence: { ...worktree.evidence, ownerEndedAtMs: null } })).toMatchObject({ state: "needs_review", reasons: ["unverified"] });
    }
  });

  test("logs a session still writes are offered only once nothing in them is newer than the rule's window", () => {
    const logs = record({ kind: "cache", path: "/Users/dev/Library/Caches/claude-cli-nodejs", tool: "claude-code", ruleId: "S10", pattern: "~/Library/Caches/claude-cli-nodejs", lastActivityAgoMs: 2 * HOUR });
    const evidence = goodEvidence("/Users/dev/Library/Caches/claude-cli-nodejs");
    expect(run({ record: logs, evidence })).toMatchObject({ state: "needs_review", reasons: ["recently_active"] });
    expect(run({ record: { ...logs, lastActivityAt: new Date(NOW_MS - 2 * DAY).toISOString() }, evidence })).toMatchObject({ state: "safe", reasons: ["refetches_from_registry"] });
  });
});

describe("what a row offers", () => {
  const offer = (item: string) => {
    const row = [...ASK_TABLE, ...REASON_TABLE].find((candidate) => candidate.item.startsWith(item))!;
    const verdict = run(row);
    return { fix: verdict.fix, prevent: verdict.prevent };
  };

  test("needs_review files go to the Trash, worktrees through git, stale locks are cleared, protected rows offer nothing", () => {
    // A34 holds credentials, and is a temp path row, which trash is not built for (U7w).
    expect(offer("A34")).toEqual({ fix: null, prevent: null });
    expect(offer("A21")).toEqual({ fix: "remove_worktree", prevent: null });
    // A standalone repository is no linked worktree: git worktree remove does not apply.
    expect(offer("A20")).toEqual({ fix: "trash", prevent: null });
    expect(offer("A30")).toEqual({ fix: "trash", prevent: null });
    expect(offer("A25")).toEqual({ fix: "trash", prevent: null });
    expect(offer("A23")).toEqual({ fix: "clear_lock", prevent: null });
    expect(offer("A31 Antigravity conversation")).toEqual({ fix: null, prevent: null });
    expect(offer("an item on the keep list")).toEqual({ fix: null, prevent: null });
  });

  describe("only what the runner carries out (U7w, resources/offers.ts)", () => {
    const tables = [...ASK_TABLE, ...SAFE_TABLE, ...REASON_TABLE, ...AUDIT_U6A, ...AUDIT_U6A2];

    test("no trash over a synced item, over credentials, or on agent data whose sessions cannot be asked about", () => {
      expect(offer("A50")).toEqual({ fix: null, prevent: null });
      expect(offer("A32 transcripts")).toEqual({ fix: null, prevent: null });
      const path = `${HOME}/.claude/projects/-Users-dev-code-gone`;
      const served = record({ kind: "agent_data", path, tool: "claude-code", pattern: "~/.claude/projects/*", lastActivityAgoMs: 30 * DAY });
      expect(run({ record: served, evidence: goodEvidence(path) })).toMatchObject({ state: "needs_review", fix: "trash", prevent: null });
      const credentials = run({ record: served, evidence: goodEvidence(path, { credentialFiles: 2 }) });
      expect(credentials).toMatchObject({ state: "needs_review", fix: null });
      expect(credentials.reasons).toContain("holds_credentials");
    });

    test("no trash, remove_worktree or clear_lock off darwin", () => {
      const linux = { ...CONTEXT, platform: "linux" as const };
      let reviewed = 0;
      for (const row of tables) {
        const verdict = run(row, linux);
        if (verdict.state === "needs_review") reviewed += 1;
        expect(["trash", "remove_worktree", "clear_lock"], row.item).not.toContain(verdict.fix);
      }
      expect(reviewed).toBeGreaterThan(10);
    });

    test("remove_worktree and clear_lock on darwin only, remove_worktree never over a synced worktree, and neither falls through to trash (U7w2)", () => {
      const linux = { ...CONTEXT, platform: "linux" as const };
      const a21 = ASK_TABLE.find((row) => row.item.startsWith("A21"))!;
      const a23 = ASK_TABLE.find((row) => row.item.startsWith("A23"))!;
      const safe = SAFE_TABLE.find((row) => row.record.kind === "worktree")!;
      expect(run(a21)).toMatchObject({ state: "needs_review", reasons: ["unmerged"], fix: "remove_worktree" });
      expect(run(a21, linux)).toMatchObject({ state: "needs_review", reasons: ["unmerged"], fix: null });
      expect(run(a23)).toMatchObject({ state: "needs_review", fix: "clear_lock" });
      expect(run(a23, linux)).toMatchObject({ state: "needs_review", reasons: a23.expected.reasons, fix: null });
      expect(run(safe)).toMatchObject({ state: "safe", fix: "remove_worktree" });
      expect(run(safe, linux)).toMatchObject({ state: "safe", reasons: safe.expected.reasons, fix: null });
      const synced = run({ record: a21.record, evidence: { ...a21.evidence, synced: true } });
      expect(synced).toMatchObject({ state: "needs_review", fix: null });
      expect(synced.reasons).toContain("synced");
    });

    test("clean only under a catalog entry the runner builds", () => {
      const offers = new Set<string | null>();
      const cleaned = new Set<string>();
      for (const row of SAFE_TABLE) {
        const verdict = run(row);
        if (verdict.state !== "safe" || row.record.kind === "worktree") continue;
        // CONTEXT finds no binary for a tool's prune, so a cache that prunes through its tool is offered nothing (A2).
        const built = cleanOffered(row.record, catalogEntryFor(row.record, CONTEXT), CONTEXT.platform);
        expect(verdict.fix, row.item).toBe(built ? "clean" : null);
        offers.add(verdict.fix);
        if (verdict.fix === "clean") cleaned.add(row.record.kind);
      }
      expect(offers).toEqual(new Set(["clean", null]));
      // A cache under a built entry keeps its clean, so withholding clean from every cache fails here.
      expect([...cleaned].sort()).toEqual(["build_output", "cache", "dependencies"]);
    });

    test("no Prevent while the plane refuses every one", () => {
      for (const context of [CONTEXT, { ...CONTEXT, platform: "linux" as const }]) {
        for (const row of tables) expect(run(row, context).prevent, row.item).toBeNull();
      }
    });
  });

  test("a process is never offered stop until the supervisor check exists", () => {
    const location = { type: "process" as const, pid: 4321, startedAtMs: NOW_MS - DAY };
    const base = record({ kind: "process", path: "/unused", tool: "vite" });
    const proc: ResourceRecord = { ...base, resourceId: resourceIdFor("process", location), location, bytes: { ...base.bytes, basis: "rss" } };
    const evidence = goodEvidence("/unused", { realPath: null, stat: null, placement: null, credentialFiles: null, synced: null });
    const live = { ...proc, owner: { ...proc.owner, attribution: "lineage" as const, sessionId: "s-1", state: "live" as const } };
    expect(run({ record: live, evidence })).toEqual(expect.objectContaining({ state: "needs_review", reasons: ["in_use", "unverified"], fix: null, prevent: null }));
    const ended = { ...live, owner: { ...live.owner, state: "ended" as const } };
    expect(run({ record: ended, evidence: { ...evidence, ownerEndedAtMs: NOW_MS - DAY } })).toEqual(
      expect.objectContaining({ state: "needs_review", reasons: ["unverified"], fix: null, prevent: null }),
    );
  });

  test("the process guard keys on the kind, so a process row with a path is never offered the Trash", () => {
    for (const kind of ["process", "port", "mcp_server"] as const) {
      const row = record({ kind, path: "/Users/dev/code/alpha/server", tool: "vite", root: "/Users/dev/code/alpha", lastActivityAgoMs: 5 * DAY });
      expect(run({ record: row, evidence: goodEvidence("/Users/dev/code/alpha/server") }), kind).toEqual(
        expect.objectContaining({ state: "needs_review", reasons: ["unverified"], fix: null, prevent: null }),
      );
    }
  });
});

describe("nothing is offered while the row's stored owner is live (U7w3, ADR 011's lifecycle rule)", () => {
  const linux = { ...CONTEXT, platform: "linux" as const };
  const tables = [...ASK_TABLE, ...SAFE_TABLE, ...REASON_TABLE, ...AUDIT_U6A, ...AUDIT_U6A2];
  /** The row made by a session that is running now, or that ended five days ago, past every kind's grace period. */
  const owned = (row: Pick<ClassifierFixture, "item" | "record" | "evidence">, state: "live" | "ended") => ({
    ...row,
    record: { ...row.record, owner: { ...row.record.owner, attribution: "lineage" as const, sessionId: "s-9", state } },
    evidence: state === "ended" ? { ...row.evidence, ownerEndedAtMs: NOW_MS - 5 * DAY } : row.evidence,
  });
  const named = (item: string) => [...ASK_TABLE, ...REASON_TABLE].find((candidate) => candidate.item.startsWith(item))!;

  test("each fix a row is offered today is withheld while its owner is live, which says in_use, and offered again once that owner has ended", () => {
    const path = `${HOME}/.claude/projects/-Users-dev-code-gone`;
    const agentData = {
      item: "Claude Code agent data",
      record: record({ kind: "agent_data", path, tool: "claude-code", pattern: "~/.claude/projects/*", lastActivityAgoMs: 30 * DAY }),
      evidence: goodEvidence(path),
    };
    const rows = [
      // A stale lock, a linked worktree, a standalone repository and the files the Trash takes.
      named("A23"),
      named("A21"),
      named("A20"),
      named("A30"),
      named("A25"),
      agentData,
      // Safe rows: a worktree git removes, and every folder clean removes.
      ...SAFE_TABLE.filter((row) => run(row).fix !== null),
    ];
    const fixes = new Set<string | null>();
    for (const row of rows) {
      const today = run(row);
      expect(today.fix, row.item).not.toBeNull();
      fixes.add(today.fix);
      const live = run(owned(row, "live"));
      expect(live, row.item).toMatchObject({ state: "needs_review", fix: null, prevent: null });
      expect(live.reasons, row.item).toContain("in_use");
      expect(run(owned(row, "ended")).fix, row.item).toBe(today.fix);
    }
    expect([...fixes].sort()).toEqual(["clean", "clear_lock", "remove_worktree", "trash"]);
  });

  test("no row in any table is offered a fix while its owner is live, on either platform", () => {
    let offeredToday = 0;
    for (const context of [CONTEXT, linux]) {
      for (const row of tables) {
        if (run(row, context).fix !== null) offeredToday += 1;
        expect(run(owned(row, "live"), context).fix, row.item).toBeNull();
      }
    }
    // The tables offer fixes today, so the sweep cannot pass by finding nothing offered anywhere.
    expect(offeredToday).toBeGreaterThan(10);
  });
});

describe("the fingerprint", () => {
  const worktree = SAFE_TABLE.find((row) => row.record.kind === "worktree")!;
  const base = resourceFingerprint(worktree.record, worktree.evidence);
  const git = worktree.evidence.git!;

  test("is a 64-hex hash, stable, and never the fail-closed placeholder's", () => {
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(resourceFingerprint(worktree.record, worktree.evidence)).toBe(base);
    expect(run(worktree).fingerprint).toBe(base);
    expect(base).not.toBe(failClosedClassifier(worktree.record, NOW).fingerprint);
  });

  test("changes exactly when what the decision rested on changes", () => {
    const bytes = (privateBytes: number | null) => ({ ...worktree.record, bytes: { ...worktree.record.bytes, private: privateBytes } });
    const changed: Array<[string, string]> = [
      ["real path", resourceFingerprint(worktree.record, { ...worktree.evidence, realPath: "/elsewhere" })],
      ["device", resourceFingerprint({ ...worktree.record, device: 2 }, worktree.evidence)],
      ["inode", resourceFingerprint({ ...worktree.record, inode: 7 }, worktree.evidence)],
      ["bytes bucket", resourceFingerprint(bytes(30_000_000), worktree.evidence)],
      ["unmeasured", resourceFingerprint(bytes(null), worktree.evidence)],
      ["newest change", resourceFingerprint({ ...worktree.record, lastActivityAt: new Date(NOW_MS - DAY).toISOString() }, worktree.evidence)],
      ["HEAD", resourceFingerprint(worktree.record, { ...worktree.evidence, git: { ...git, head: "2".repeat(40) } })],
      ["upstream", resourceFingerprint(worktree.record, { ...worktree.evidence, git: { ...git, upstream: "origin/other" } })],
      ["status", resourceFingerprint(worktree.record, { ...worktree.evidence, git: { ...git, statusDigest: "dirty" } })],
    ];
    for (const [what, fingerprint] of changed) expect(fingerprint, what).not.toBe(base);
    expect(new Set(changed.map(([, fingerprint]) => fingerprint)).size).toBe(changed.length);

    const same: Array<[string, string]> = [
      ["bytes within the bucket", resourceFingerprint(bytes(3_010_000), worktree.evidence)],
      ["owner state", resourceFingerprint({ ...worktree.record, owner: { ...worktree.record.owner, state: "live" } }, worktree.evidence)],
      ["process evidence", resourceFingerprint(worktree.record, { ...worktree.evidence, processInside: true })],
    ];
    for (const [what, fingerprint] of same) expect(fingerprint, what).toBe(base);
  });
});

describe("the group fingerprint (decision 4, group rows)", () => {
  const base = { ruleId: "S1", root: "/fixture/T", pattern: "live-git-*", state: "safe" as const, reasons: ["unreferenced_temp"] as ResourceReason[] };
  const fingerprint = groupFingerprint(base);

  test("rests on the rule, pattern, temp root, state and reasons, and on nothing that changes with each birth", () => {
    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(groupFingerprint({ ...base })).toBe(fingerprint);
    // The input has no member list and no bytes: a birth a minute cannot void an approval.
    expect(Object.keys(base).sort()).toEqual(["pattern", "reasons", "root", "ruleId", "state"]);
    for (const changed of [
      { ruleId: null },
      { root: "/fixture/T2" },
      { pattern: "audit-*" },
      { pattern: null },
      { state: "needs_review" as const },
      { reasons: ["unreferenced_temp", "unverified"] as ResourceReason[] },
    ]) {
      expect(groupFingerprint({ ...base, ...changed })).not.toBe(fingerprint);
    }
  });

  test("reason order does not matter, and it never equals a single row's fingerprint domain", () => {
    const two = { ...base, state: "needs_review" as const, reasons: ["owner_unknown", "unverified"] as ResourceReason[] };
    expect(groupFingerprint(two)).toBe(groupFingerprint({ ...two, reasons: ["unverified", "owner_unknown"] }));
    expect(fingerprint).not.toBe(failClosedClassifier(record({ kind: "temp_dir", path: "/fixture/T/live-git-1", tool: "test-harness" }), NOW).fingerprint);
  });
});

describe("a temp group is classified from its members (decision 4, group rows)", () => {
  const tally = { eligible: 3, eligibleBytes: 900, recent: 2, inUse: 1 };
  const good: GroupEvidence = { rootReal: TEMP_ROOT, rootTrusted: true, keep: false, ownerChecked: true, tally };
  const group = (pattern: string | null = "live-*", over: Partial<ResourceRecord> = {}) => sampleGroupRecord(pattern, over);
  const run = (evidence: Partial<GroupEvidence> = {}, row: ResourceRecord = group(), context: ClassifierContext = CONTEXT) =>
    classifyGroup(row, { ...good, ...evidence }, context, NOW);
  const said = (verdict: ReturnType<typeof classifyGroup>) => ({
    state: verdict.result.state,
    reasons: verdict.result.reasons,
    fix: verdict.result.fix,
    prevent: verdict.result.prevent,
    eligible: verdict.eligible,
    eligibleBytes: verdict.eligibleBytes,
  });
  const unverified = { state: "needs_review", reasons: ["unverified"], fix: null, prevent: null, eligible: null, eligibleBytes: null };

  test("one eligible member makes it safe with unreferenced_temp, offers clean, and carries the count and its bytes", () => {
    expect(said(run())).toEqual({ state: "safe", reasons: ["unreferenced_temp"], fix: "clean", prevent: null, eligible: 3, eligibleBytes: 900 });
    expect(said(run({ tally: { eligible: 1, eligibleBytes: 0, recent: 0, inUse: 0 } }))).toMatchObject({ state: "safe", eligible: 1, eligibleBytes: 0 });
    expect(run().result.checkedAt).toBe(NOW.toISOString());
    // A pattern discovery learned, or a registered repository's label, is the temp rule's too.
    for (const pattern of ["vitest-*", "alpha-*"]) expect(said(run({}, group(pattern))).state, pattern).toBe("safe");
  });

  test("with none eligible it is needs_review for what holds the members back, offers nothing, and says zero", () => {
    const zero = (recent: number, inUse: number) => said(run({ tally: { eligible: 0, eligibleBytes: 0, recent, inUse } }));
    expect(zero(2, 0)).toEqual({ state: "needs_review", reasons: ["recently_active"], fix: null, prevent: null, eligible: 0, eligibleBytes: 0 });
    expect(zero(0, 1)).toEqual({ state: "needs_review", reasons: ["in_use"], fix: null, prevent: null, eligible: 0, eligibleBytes: 0 });
    expect(zero(2, 1)).toEqual({ state: "needs_review", reasons: ["in_use", "recently_active"], fix: null, prevent: null, eligible: 0, eligibleBytes: 0 });
    // Nothing is known to hold them back (unsized, unreadable, of unknown age): no number stands beside unverified.
    expect(zero(0, 0)).toEqual(unverified);
  });

  test("what could not be established is unverified with no numbers: no count, no keep list, an unresolved or moved root, an unchecked owner, a pattern no rule names", () => {
    for (const [name, evidence] of [
      ["no count", { tally: null }],
      ["no keep list", { keep: null }],
      ["root unresolved", { rootReal: null }],
      ["root resolves elsewhere", { rootReal: "/fixture/elsewhere/T" }],
      ["root in another case", { rootReal: "/fixture/t" }],
      ["owner unchecked", { ownerChecked: false }],
    ] as const) {
      expect(said(run(evidence)), name).toEqual(unverified);
    }
    // No rule names the pattern, the rule is not shipped, or the row is not the temp rule's kind or tool.
    expect(said(run({}, group("live-git-zzz-*")))).toEqual(unverified);
    expect(said(run({}, group("ab-*"), { ...CONTEXT, tempPatterns: ["ab-*"] }))).toEqual(unverified);
    expect(said(run({}, group("vitest-*"), { ...CONTEXT, tempPatterns: [] }))).toEqual(unverified);
    expect(said(run({}, group("live-*", { ruleId: null })))).toEqual(unverified);
    expect(said(run({}, group("live-*", { tool: "unknown" })))).toEqual(unverified);
    expect(said(run({}, group("live-*", { kind: "cache" })))).toEqual(unverified);
    expect(said(run({}, group("live-*"), { ...CONTEXT, catalog: [] }))).toEqual(unverified);
  });

  test("a catalog that names the pattern is not enough: the row must be a temp row and its entry must say unreferenced_temp", () => {
    const temp = enabledRules("darwin").find((rule) => rule.id === "S1")!;
    const entry = temp.entries.find((one) => one.tool === "test-harness")!;
    // A rule of another kind that names the same pattern with the temp reason: a cache row it matches is no temp group.
    const asCache = { ...CONTEXT, catalog: [{ ...temp, kind: "cache" as const }] };
    expect(said(run({}, group("live-*", { kind: "cache" }), asCache))).toEqual(unverified);
    expect(said(run({}, group("live-*"), asCache))).toEqual(unverified);
    // The temp rule's entry, its every other reason in place of unreferenced_temp.
    for (const reason of RESOURCE_SAFE_REASONS.filter((one) => one !== "unreferenced_temp")) {
      const other = { ...CONTEXT, catalog: [{ ...temp, entries: [{ ...entry, safeReasons: [reason] }] }] };
      expect(said(run({}, group(), other)), reason).toEqual(unverified);
    }
    // The same catalog with the reason back is safe: the cases above fail for the kind and the reason alone.
    expect(said(run({}, group(), { ...CONTEXT, catalog: [{ ...temp, entries: [{ ...entry, safeReasons: ["unreferenced_temp"] }] }] })).state).toBe("safe");
  });

  test("a live owner holds every member: in_use, zero, whatever the count", () => {
    const live = group("live-*", { owner: { sessionId: "s-1", agent: "codex", attribution: "lineage", state: "live", command: null } });
    expect(said(run({}, live))).toEqual({ state: "needs_review", reasons: ["in_use"], fix: null, prevent: null, eligible: 0, eligibleBytes: 0 });
    for (const state of ["ended", "archived", "unknown"] as const) {
      expect(said(run({}, group("live-*", { owner: { ...live.owner, state } }))).state, state).toBe("safe");
    }
  });

  test("a protected or kept temp root protects the group, by either spelling, before anything else is asked", () => {
    const none = { fix: null, prevent: null, eligible: null, eligibleBytes: null };
    expect(said(run({ keep: true }))).toEqual({ state: "protected", reasons: ["keep_list"], ...none });
    expect(said(run({ keep: true, tally: null, ownerChecked: false }))).toMatchObject({ state: "protected", reasons: ["keep_list"] });
    // The Seorak folder sits inside the temp root as it resolves.
    expect(said(run({ rootReal: CONTEXT.seorakDir }))).toEqual({ state: "protected", reasons: ["seorak_store"], ...none });
    expect(said(run({}, group("live-*"), { ...CONTEXT, seorakDir: `${TEMP_ROOT}/live-1/.seorak` }))).toEqual({ state: "protected", reasons: ["seorak_store"], ...none });
    expect(said(run({ keep: true }, group("live-*"), { ...CONTEXT, registeredCheckouts: [TEMP_ROOT] }))).toEqual({
      state: "protected",
      reasons: ["source", "keep_list"],
      ...none,
    });
  });

  test("the other temp entries stay needs_review with owner_unknown, offer nothing, and never carry a count", () => {
    const other = said(run({}, group(null)));
    expect(other).toEqual({ state: "needs_review", reasons: ["owner_unknown"], fix: null, prevent: null, eligible: null, eligibleBytes: null });
    expect(said(run({ keep: true, tally: null }, group(null)))).toEqual(other);
  });

  test("its fingerprint is the group's: it moves with the state and the reasons, never with the counts, and a row that is no group is refused", () => {
    const row = group();
    const of = (state: "safe" | "needs_review" | "protected", reasons: ResourceReason[]) =>
      groupFingerprint({ ruleId: "S1", root: TEMP_ROOT, pattern: "live-*", state, reasons });
    expect(run().result.fingerprint).toBe(of("safe", ["unreferenced_temp"]));
    expect(run({ tally: { eligible: 9_000, eligibleBytes: 1, recent: 0, inUse: 7 } }).result.fingerprint).toBe(run().result.fingerprint);
    expect(run({ tally: null }).result.fingerprint).toBe(of("needs_review", ["unverified"]));
    expect(run({ tally: { ...tally, eligible: 0, eligibleBytes: 0 } }).result.fingerprint).toBe(of("needs_review", ["in_use", "recently_active"]));
    expect(run({ keep: true }).result.fingerprint).toBe(of("protected", ["keep_list"]));
    expect(run({}, group(null)).result.fingerprint).toBe(groupFingerprint({ ruleId: null, root: TEMP_ROOT, pattern: null, state: "needs_review", reasons: ["owner_unknown"] }));
    expect(row.ruleId).toBe("S1");
    expect(() => classifyGroup(record({ kind: "temp_dir", path: `${TEMP_ROOT}/live-1`, tool: "test-harness" }), good, CONTEXT, NOW)).toThrow();
  });

  test("a member's walk disqualifies it for every refusal of the runner's it records, and for nothing else", () => {
    const flag = TEMP_MEMBER_FLAGS;
    // U6b3a B1: a special file inside, more entries than a removal visits, a folder not this user's alone, facts unread.
    expect(GROUP_MEMBER_DISQUALIFIERS).toBe(
      flag.unreadable | flag.dataless | flag.checkoutInside | flag.credentialNames | flag.specialInside | flag.tooLarge | flag.notPrivate | flag.factsUnknown,
    );
    expect(GROUP_MEMBER_DISQUALIFIERS).toBe(TEMP_MEMBER_FLAGS_ALL & ~flag.sharedHardLinks);
    // The runner skips a member holding a credential name, so its bytes are never freed; shared links it does not refuse.
    expect(GROUP_MEMBER_DISQUALIFIERS & flag.credentialNames).toBe(flag.credentialNames);
    expect(GROUP_MEMBER_DISQUALIFIERS & flag.sharedHardLinks).toBe(0);
  });
});
