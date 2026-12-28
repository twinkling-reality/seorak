/**
 * The U6a2 re-audit's reproduced inputs (items 2 and 3), each with the outcome
 * the fix gives. Items 1 and 4 are a test over every safe decision's reads and
 * an ADR sentence, not inputs. Fixture strings under the same invented home as
 * the ASK table; nothing is read from disk.
 */
import type { ClassifierContext, ClassifierEvidence } from "../../../src/resources/classifier.ts";
import { ALPHA, CONTEXT, DAY, HOME, IGNORED, NOW_MS, goodEvidence, record, type RecordShape } from "./ask.ts";
import type { AuditFixture } from "./audit-u6a.ts";

const TMP = "/private/var/folders/xy/T";

function audit(
  finding: number,
  item: string,
  shape: RecordShape,
  evidence: Partial<ClassifierEvidence>,
  expected: AuditFixture["expected"],
  context: Partial<ClassifierContext> = {},
): AuditFixture {
  return { finding, item, record: record(shape), evidence: goodEvidence(shape.path, evidence), context: { ...CONTEXT, ...context }, expected };
}

const temp = (name: string, pattern: string): RecordShape => ({
  kind: "temp_dir",
  path: `${TMP}/${name}`,
  tool: "test-harness",
  ruleId: "S1",
  pattern,
  lastActivityAgoMs: 3 * DAY,
});
const unverified = { state: "needs_review" as const, reasons: ["unverified" as const], fix: "trash" as const };
// A temp path row: the runner builds neither clean nor trash for one, so nothing is offered (U7w). The scanner makes temp rows only as groups.
const unverifiedTemp = { ...unverified, fix: null };

// Dependencies a session made, which ended ten days ago; something wrote inside after it ended.
const ownedDeps = (writtenAgoMs: number): RecordShape => ({
  kind: "dependencies",
  path: `${ALPHA}/node_modules`,
  tool: "npm",
  root: ALPHA,
  attribution: "lineage",
  ownerState: "ended",
  lastActivityAgoMs: writtenAgoMs,
});
const depsEvidence = { restore: { source: "lockfile" as const, tracked: true }, build: IGNORED, ownerEndedAtMs: NOW_MS - 10 * DAY };

export const AUDIT_U6A2: readonly AuditFixture[] = [
  audit(2, "a folder named TemporaryItems carrying the learned pattern $TMP/vitest-*, which its name does not match", temp("TemporaryItems", "$TMP/vitest-*"), {}, unverifiedTemp),
  audit(
    2,
    "a cache folder carrying another folder's catalog pattern",
    { kind: "cache", path: `${HOME}/Library/Caches/Google/Chromium`, tool: "chrome", ruleId: "S2", pattern: "~/Library/Caches/Google/Chrome" },
    {},
    unverified,
  ),
  audit(2, "a learned pattern that is only a wildcard names every temp entry, so it names none", temp("anything", "$TMP/*"), {}, unverifiedTemp, { tempPatterns: ["*"] }),
  audit(2, "a learned pattern with one literal character first", temp("a-run", "$TMP/a*"), {}, unverifiedTemp, { tempPatterns: ["a*"] }),
  audit(2, "a learned pattern with two literal characters first", temp("ab-run", "$TMP/ab-*"), {}, unverifiedTemp, { tempPatterns: ["ab-*"] }),
  audit(2, "a learned pattern with three literal characters first names its group", temp("abc-run", "$TMP/abc-*"), {}, {
    state: "safe",
    reasons: ["unreferenced_temp"],
    // A temp path row: the runner builds neither clean nor trash for one, so nothing is offered (U7w). The scanner makes temp rows only as groups.
    fix: null,
  }, { tempPatterns: ["abc-*"] }),
  audit(3, "content written after its owner ended, still inside the quiet window, is recently active", ownedDeps(2 * DAY), depsEvidence, {
    state: "needs_review",
    reasons: ["recently_active"],
    fix: "trash",
  }),
  audit(3, "content written after its owner ended, older than the quiet window, is not recently active forever", ownedDeps(8 * DAY), depsEvidence, {
    state: "safe",
    reasons: ["restores_from_lockfile"],
    fix: "clean",
  }),
];
