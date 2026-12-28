/**
 * Leak findings engine and learned temp-pattern derivation (ADR 011 decision 10,
 * gaps B5 and B6).
 *
 * Pure evaluation over birth/survival evidence plus read-only SQLite queries
 * against `resources.sqlite` v6 (which already retains gone `temp_member` and
 * `resource` rows for survival calculation). Writes only `leak_finding` rows
 * and `scan_state["learnedTempPatterns"]` when `refreshLeaks` is called.
 *
 * Never reads files on disk, never spawns tools, and never persists paths.
 */

import { createHash } from "node:crypto";
import { homedir } from "node:os";
import {
  MACHINE_COMMAND_DESCRIPTOR_PATTERN,
  RESOURCE_READ_LIMITS,
  type LeakConfidence,
  type LeakRangeDays,
  type LeakStatus,
  type ResourceKind,
  type ResourceTool,
} from "@seorak/types";
import { commandSegments, correlatedCommand } from "./attribution.ts";
import {
  hasLiteralPrefix,
  LEARNED_PATTERN_LITERAL_PREFIX,
  SEED_TEMP_PATTERNS,
  segmentMatcher,
  TEMP_NEVER,
} from "./catalog.ts";
import { leakIdFor } from "./ids.ts";
import { isCredentialName } from "./protection.ts";
import type { CommandWindow } from "./sessions.ts";
import { locationInText, rowToRecord, type LeakRecord, type ResourceStore } from "./store.ts";

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

/** Decision 10 thresholds and bounds. */
export const LEAK_THRESHOLDS = {
  /** Births per day strictly exceeding this trigger a finding. */
  bornPerDayMinExclusive: 50,
  /** Bytes per day strictly exceeding this trigger a finding (500 MB decimal). */
  bytesPerDayMinExclusive: 500_000_000,
  /** Minimum survival rate among items born more than 1 hour ago. */
  survivalRateMin: 0.9,
  /** Minimum age in ms before an item enters the survival denominator. */
  survivalAgeMs: HOUR_MS,
  /** Quiet duration without surviving births before a finding transitions to `fixed`. */
  fixedQuietMs: 3 * DAY_MS,
  /** Maximum number of learned temp patterns stored in `scan_state`. */
  learnedPatternsMax: 64,
} as const;

const TEMP_NEVER_MATCHERS = TEMP_NEVER.map(segmentMatcher);
const SEED_TEMP_SET = new Set(SEED_TEMP_PATTERNS);
const SAFE_TEMP_PATTERN = /^[A-Za-z0-9._-]+\*$/;
const DIGIT_SUFFIX = /^([A-Za-z][A-Za-z0-9.]*?[A-Za-z.])\d{3,}$/;
const HEX_SUFFIX = /^([A-Za-z][A-Za-z0-9.]*?[G-Zg-z.])[0-9a-f]{6,}$/i;

/** One resource or temp-member birth record evaluated for leak findings. */
export interface LeakBirth {
  kind: ResourceKind;
  tool: ResourceTool;
  pattern: string;
  repoId: string | null;
  repoLabel: string | null;
  birthMs: number;
  goneMs: number | null;
  privateBytes: number | null;
  command: string | null;
  commandEndedAtMs: number | null;
  sessionId: string | null;
  attribution: LeakConfidence;
}

export interface EvaluateLeaksOptions {
  births: readonly LeakBirth[];
  windowDays: LeakRangeDays;
  nowMs: number;
  existing?: readonly LeakRecord[];
  home?: string;
}

export interface DeriveLearnedTempPatternsOptions {
  /** Existing learned patterns whose temp group still holds present members (`gone_ms IS NULL`). */
  presentLearnedPatterns?: readonly string[];
  home?: string;
  max?: number;
}

export interface ReadLeakBirthsOptions {
  nowMs: number;
  commands?: readonly CommandWindow[];
  home?: string;
}

export interface RefreshLeaksResult {
  findingsByWindow: Record<LeakRangeDays, LeakRecord[]>;
  learnedTempPatterns: string[];
}

/** Deterministic 64-hex SHA-256 fingerprint over the 6 contract fields (ADR 011:731). */
export function leakFingerprint(input: {
  pattern: string;
  kind: ResourceKind;
  tool: ResourceTool;
  repoId: string | null;
  command: string | null;
  status: LeakStatus;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        "leak-fp-v1",
        input.pattern,
        input.kind,
        input.tool,
        input.repoId,
        input.command,
        input.status,
      ]),
    )
    .digest("hex");
}

function stripTempPrefix(pattern: string): string {
  return pattern.startsWith("$TMP/") ? pattern.slice("$TMP/".length) : pattern;
}

/**
 * Whether `pattern` is safe to store in `learnedTempPatterns` and pass into
 * test-harness temp discovery: bounded length, single trailing `*`, no dot
 * entry, no `TEMP_NEVER` match, at least `LEARNED_PATTERN_LITERAL_PREFIX`
 * alphanumeric prefix characters, no credential-catalog match, and no location.
 */
export function isSafeLearnedTempPattern(pattern: string, home: string = homedir()): boolean {
  if (
    pattern.length === 0 ||
    pattern.length > RESOURCE_READ_LIMITS.patternCharacters ||
    !SAFE_TEMP_PATTERN.test(pattern) ||
    pattern.startsWith(".")
  ) {
    return false;
  }
  if (!hasLiteralPrefix(pattern, LEARNED_PATTERN_LITERAL_PREFIX)) {
    return false;
  }
  const prefix = pattern.slice(0, -1);
  const trimmed = prefix.replace(/[-_.]+$/, "");
  const probes = trimmed.length > 0 ? [prefix, `${prefix}x`, trimmed] : [prefix, `${prefix}x`];
  for (const probe of probes) {
    if (TEMP_NEVER_MATCHERS.some((matches) => matches(probe))) return false;
    if (isCredentialName(probe)) return false;
  }
  if (isCredentialName(`${prefix}x.json`)) return false;
  if (locationInText(pattern, home) !== null) return false;
  return true;
}

function isVariableToken(token: string): boolean {
  if (/^\d+$/.test(token)) return true;
  if (/^[0-9a-f]{6,}$/i.test(token)) return true;
  return /^(?=.*\d)[a-z0-9]{6,}$/i.test(token) && !/^[a-z]+\d{1,2}$/i.test(token);
}

/**
 * Derive a safe temp prefix pattern (e.g. `acme-e2e-*`) from an unmatched
 * `"other temp entries"` member name, or null when no safe prefix applies.
 */
export function tempPrefixPattern(name: string, home: string = homedir()): string | null {
  if (
    name.length === 0 ||
    name.includes("/") ||
    name.includes("\0") ||
    name.startsWith(".") ||
    TEMP_NEVER_MATCHERS.some((matches) => matches(name))
  ) {
    return null;
  }

  let candidate: string | null = null;
  const parts = name.split(/([-_])/);
  if (parts.length >= 3) {
    const words: string[] = [];
    const seps: string[] = [];
    for (let i = 0; i < parts.length; i += 1) {
      if (i % 2 === 0) words.push(parts[i]!);
      else seps.push(parts[i]!);
    }
    // Drop the trailing mkdtemp/random suffix segment.
    let kept = words.length - 1;
    // Also drop immediately preceding timestamp/hex/random segments when a safe literal prefix remains.
    while (kept >= 2 && isVariableToken(words[kept - 1]!)) {
      let nextPrefix = words[0]!;
      for (let i = 1; i < kept - 1; i += 1) {
        nextPrefix += seps[i - 1]! + words[i]!;
      }
      const nextSep = seps[kept - 2] ?? "-";
      if (!hasLiteralPrefix(`${nextPrefix}${nextSep}*`, LEARNED_PATTERN_LITERAL_PREFIX)) break;
      kept -= 1;
    }
    if (kept >= 1 && words[0]!.length > 0) {
      let prefix = words[0]!;
      for (let i = 1; i < kept; i += 1) {
        prefix += seps[i - 1]! + words[i]!;
      }
      const trailingSep = seps[kept - 1] ?? "-";
      candidate = `${prefix}${trailingSep}*`;
    }
  } else {
    const digitMatch = DIGIT_SUFFIX.exec(name);
    if (digitMatch !== null) {
      candidate = `${digitMatch[1]!}*`;
    } else {
      const hexMatch = HEX_SUFFIX.exec(name);
      if (hexMatch !== null) candidate = `${hexMatch[1]!}*`;
    }
  }

  if (candidate === null) return null;
  return isSafeLearnedTempPattern(candidate, home) ? candidate : null;
}

function normalizeBirthPattern(birth: LeakBirth, home: string): string | null {
  const raw = birth.kind === "temp_dir" ? stripTempPrefix(birth.pattern) : birth.pattern;
  if (
    raw.length === 0 ||
    raw === "*" ||
    raw.length > RESOURCE_READ_LIMITS.patternCharacters ||
    locationInText(raw, home) !== null
  ) {
    return null;
  }
  return raw;
}

function sanitizeCommand(command: string | null, home: string): string | null {
  if (command === null) return null;
  if (!MACHINE_COMMAND_DESCRIPTOR_PATTERN.test(command)) return null;
  if (locationInText(command, home) !== null) return null;
  return command;
}

function itemSurvived(item: LeakBirth): boolean {
  if (item.goneMs === null) return true;
  if (!Number.isFinite(item.goneMs) || item.goneMs < item.birthMs) return false;
  if (item.commandEndedAtMs !== null && Number.isFinite(item.commandEndedAtMs)) {
    return item.goneMs > item.commandEndedAtMs;
  }
  return item.goneMs - item.birthMs > LEAK_THRESHOLDS.survivalAgeMs;
}

function parseFiniteMs(iso: string): number | null {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function pickCommand(items: readonly LeakBirth[], fallback: string | null): string | null {
  const counts = new Map<string, number>();
  for (const item of items) {
    if (item.command !== null) {
      counts.set(item.command, (counts.get(item.command) ?? 0) + 1);
    }
  }
  if (counts.size === 0) return fallback;
  return [...counts.entries()].sort(
    ([aCmd, aCount], [bCmd, bCount]) => bCount - aCount || (aCmd < bCmd ? -1 : aCmd > bCmd ? 1 : 0),
  )[0]![0];
}

function pickSessionIds(items: readonly LeakBirth[], fallback: readonly string[]): string[] {
  const stats = new Map<string, { count: number; latestMs: number }>();
  for (const item of items) {
    if (item.sessionId === null || item.sessionId.length === 0) continue;
    const prev = stats.get(item.sessionId);
    if (prev === undefined) {
      stats.set(item.sessionId, { count: 1, latestMs: item.birthMs });
    } else {
      prev.count += 1;
      if (item.birthMs > prev.latestMs) prev.latestMs = item.birthMs;
    }
  }
  if (stats.size === 0) {
    return fallback.slice(0, RESOURCE_READ_LIMITS.leakSessionRefsMax);
  }
  return [...stats.entries()]
    .sort(
      ([aId, a], [bId, b]) =>
        b.count - a.count || b.latestMs - a.latestMs || (aId < bId ? -1 : aId > bId ? 1 : 0),
    )
    .slice(0, RESOURCE_READ_LIMITS.leakSessionRefsMax)
    .map(([id]) => id);
}

function pickRepoLabel(items: readonly LeakBirth[], fallback: string | null): string | null {
  let chosen: string | null = null;
  let newestMs = Number.NEGATIVE_INFINITY;
  for (const item of items) {
    if (item.repoLabel !== null && item.birthMs >= newestMs) {
      chosen = item.repoLabel;
      newestMs = item.birthMs;
    }
  }
  return chosen ?? fallback;
}

function deriveConfidence(
  items: readonly LeakBirth[],
  sessionIds: readonly string[],
  command: string | null,
  fallback: LeakConfidence | null,
): LeakConfidence {
  if (items.length === 0 && fallback !== null) return fallback;
  if (sessionIds.length > 0) return "joined";
  if (command !== null || items.some((item) => item.attribution === "correlated")) {
    return "correlated";
  }
  return "pattern";
}

interface BirthGroup {
  leakId: string;
  tool: ResourceTool;
  kind: ResourceKind;
  pattern: string;
  repoId: string | null;
  items: LeakBirth[];
}

/** Pure leak evaluation for one window (`7` or `30` days) at `nowMs`. */
export function evaluateLeaks(options: EvaluateLeaksOptions): LeakRecord[] {
  const { births, windowDays, nowMs } = options;
  const home = options.home ?? homedir();
  const windowStartMs = nowMs - windowDays * DAY_MS;
  const survivalCutoffMs = nowMs - LEAK_THRESHOLDS.survivalAgeMs;
  const computedAt = new Date(nowMs).toISOString();

  const existingById = new Map<string, LeakRecord>();
  for (const record of options.existing ?? []) {
    existingById.set(record.leakId, record);
  }

  const groups = new Map<string, BirthGroup>();
  for (const raw of births) {
    if (!Number.isFinite(raw.birthMs) || raw.birthMs < windowStartMs || raw.birthMs > nowMs) {
      continue;
    }
    const pattern = normalizeBirthPattern(raw, home);
    if (pattern === null) continue;
    const command = sanitizeCommand(raw.command, home);
    const leakId = leakIdFor({
      tool: raw.tool,
      kind: raw.kind,
      pattern,
      repoId: raw.repoId,
    });
    const normalized: LeakBirth = { ...raw, pattern, command };
    const group = groups.get(leakId);
    if (group === undefined) {
      groups.set(leakId, {
        leakId,
        tool: raw.tool,
        kind: raw.kind,
        pattern,
        repoId: raw.repoId,
        items: [normalized],
      });
    } else {
      group.items.push(normalized);
    }
  }

  const allIds = new Set<string>([...groups.keys(), ...existingById.keys()]);
  const out: LeakRecord[] = [];

  for (const leakId of allIds) {
    const group = groups.get(leakId);
    const existing = existingById.get(leakId);
    const items = group?.items ?? [];

    const bornPerDay = items.length / windowDays;
    let measuredCount = 0;
    let measuredBytes = 0;
    for (const item of items) {
      if (item.privateBytes !== null && Number.isFinite(item.privateBytes) && item.privateBytes >= 0) {
        measuredCount += 1;
        measuredBytes += item.privateBytes;
      }
    }
    const bytesPerDay = measuredCount === 0 ? null : measuredBytes / windowDays;

    const eligible = items.filter((item) => item.birthMs <= survivalCutoffMs);
    const survived = eligible.filter(itemSurvived);
    const survivalRate = eligible.length === 0 ? 0 : survived.length / eligible.length;

    const aboveRate =
      bornPerDay > LEAK_THRESHOLDS.bornPerDayMinExclusive ||
      (bytesPerDay !== null && bytesPerDay > LEAK_THRESHOLDS.bytesPerDayMinExclusive);
    const triggers =
      aboveRate && eligible.length > 0 && survivalRate >= LEAK_THRESHOLDS.survivalRateMin;

    let maxSurvivedBirthMs: number | null = null;
    for (const item of survived) {
      if (maxSurvivedBirthMs === null || item.birthMs > maxSurvivedBirthMs) {
        maxSurvivedBirthMs = item.birthMs;
      }
    }
    const existingLastBornMs = existing === undefined ? null : parseFiniteMs(existing.lastBornAt);
    const referenceSurvivingMs = maxSurvivedBirthMs ?? existingLastBornMs;
    const quietForThreeDays =
      referenceSurvivingMs === null || nowMs - referenceSurvivingMs >= LEAK_THRESHOLDS.fixedQuietMs;

    let status: LeakStatus;
    let fix: LeakRecord["fix"];
    if (existing === undefined) {
      if (!triggers) continue;
      status = "open";
      fix = null;
    } else if (existing.status === "fixed") {
      if (triggers && !quietForThreeDays) {
        status = "open";
        fix = null;
      } else {
        status = "fixed";
        fix = existing.fix;
      }
    } else {
      status = quietForThreeDays ? "fixed" : existing.status;
      fix = existing.fix;
    }

    const pattern = group !== undefined ? group.pattern : existing!.pattern;
    const kind = group !== undefined ? group.kind : existing!.kind;
    const tool = group !== undefined ? group.tool : existing!.tool;
    const repoId = group !== undefined ? group.repoId : existing!.repoId;
    const repoLabel = pickRepoLabel(items, existing?.repoLabel ?? null);
    const command = pickCommand(items, existing?.command ?? null);
    const sessionIds = pickSessionIds(items, existing?.sessionIds ?? []);
    const confidence = deriveConfidence(items, sessionIds, command, existing?.confidence ?? null);

    let minBirthMs = existing === undefined ? Number.POSITIVE_INFINITY : (parseFiniteMs(existing.firstSeenAt) ?? Number.POSITIVE_INFINITY);
    let maxBirthMs = existingLastBornMs ?? Number.NEGATIVE_INFINITY;
    for (const item of items) {
      if (item.birthMs < minBirthMs) minBirthMs = item.birthMs;
      if (item.birthMs > maxBirthMs) maxBirthMs = item.birthMs;
    }
    const firstSeenAt = Number.isFinite(minBirthMs) ? new Date(minBirthMs).toISOString() : computedAt;
    const lastBornAt = Number.isFinite(maxBirthMs) ? new Date(maxBirthMs).toISOString() : computedAt;

    out.push({
      leakId,
      windowDays,
      pattern,
      kind,
      tool,
      repoId,
      repoLabel,
      command,
      sessionIds,
      confidence,
      bornPerDay,
      bytesPerDay,
      survivalRate,
      firstSeenAt,
      lastBornAt,
      status,
      fix,
      fingerprint: leakFingerprint({ pattern, kind, tool, repoId, command, status }),
      computedAt,
    });
  }

  return out.sort(
    (a, b) =>
      b.bornPerDay - a.bornPerDay || (a.leakId < b.leakId ? -1 : a.leakId > b.leakId ? 1 : 0),
  );
}

/**
 * Derive safe `learnedTempPatterns` (gap B6) from leak findings across windows,
 * optionally retaining previously-learned patterns whose temp group still has
 * present members (`gone_ms IS NULL`). Excludes `SEED_TEMP_PATTERNS`, unsafe
 * patterns, credential-catalog prefixes, and caps at `learnedPatternsMax` (64).
 */
export function deriveLearnedTempPatterns(
  findings: readonly LeakRecord[],
  options: DeriveLearnedTempPatternsOptions = {},
): string[] {
  const home = options.home ?? homedir();
  const max = Math.max(0, options.max ?? LEAK_THRESHOLDS.learnedPatternsMax);
  const scores = new Map<string, number>();

  for (const finding of findings) {
    if (finding.kind !== "temp_dir" || finding.status === "fixed") continue;
    const pattern = stripTempPrefix(finding.pattern);
    if (SEED_TEMP_SET.has(pattern) || !isSafeLearnedTempPattern(pattern, home)) continue;
    const prev = scores.get(pattern);
    if (prev === undefined || finding.bornPerDay > prev) {
      scores.set(pattern, finding.bornPerDay);
    }
  }

  for (const raw of options.presentLearnedPatterns ?? []) {
    const pattern = stripTempPrefix(raw);
    if (SEED_TEMP_SET.has(pattern) || !isSafeLearnedTempPattern(pattern, home)) continue;
    if (!scores.has(pattern)) {
      scores.set(pattern, -1);
    }
  }

  return [...scores.entries()]
    .sort(([aPat, aScore], [bPat, bScore]) => bScore - aScore || (aPat < bPat ? -1 : aPat > bPat ? 1 : 0))
    .slice(0, max)
    .map(([pattern]) => pattern);
}

interface TempMemberLeakRow {
  name: string;
  born_ms: number | null;
  first_seen_ms: number;
  gone_ms: number | null;
  bytes_private: number | null;
  other: number;
  group_pattern: string | null;
  tool: string;
}

/**
 * Read 30-day birth/survival evidence from `resources.sqlite` v6 (both
 * `temp_member` rows and correlated / `temp_dir` non-group `resource` rows).
 * Strictly read-only on `store.db`.
 */
export function readLeakBirths(store: ResourceStore, options: ReadLeakBirthsOptions): LeakBirth[] {
  const { nowMs } = options;
  const home = options.home ?? homedir();
  const maxWindowDays = Math.max(...RESOURCE_READ_LIMITS.leakRangeDays);
  const lookbackStartMs = nowMs - maxWindowDays * DAY_MS;
  const segments = commandSegments(options.commands ?? [], nowMs);
  const births: LeakBirth[] = [];

  const memberRows = store.db
    .prepare(
      `SELECT m.name, m.born_ms, m.first_seen_ms, m.gone_ms, m.bytes_private,
              g.other, r.group_pattern, r.tool
         FROM temp_member m
         JOIN temp_group g ON g.group_no = m.group_no
         JOIN resource r ON r.resource_id = g.resource_id
        WHERE coalesce(m.born_ms, m.first_seen_ms) >= ?
          AND coalesce(m.born_ms, m.first_seen_ms) <= ?`,
    )
    .all(lookbackStartMs, nowMs) as unknown as TempMemberLeakRow[];

  for (const row of memberRows) {
    const hasBornMs = row.born_ms !== null && row.born_ms !== undefined;
    const birthMs = hasBornMs ? Number(row.born_ms) : Number(row.first_seen_ms);
    if (!Number.isFinite(birthMs)) continue;
    const pattern =
      row.other === 0 && typeof row.group_pattern === "string"
        ? stripTempPrefix(row.group_pattern)
        : tempPrefixPattern(String(row.name), home);
    if (pattern === null) continue;
    // Unmatched temp families get promoted to `test-harness`, so their leakId stays stable before and after learning.
    const tool = row.other === 0 ? String(row.tool) : "test-harness";
    const match = hasBornMs ? correlatedCommand(segments, birthMs) : null;
    births.push({
      kind: "temp_dir",
      tool,
      pattern,
      repoId: match?.repoId ?? null,
      repoLabel: match?.repoLabel ?? null,
      birthMs,
      goneMs: row.gone_ms === null || row.gone_ms === undefined ? null : Number(row.gone_ms),
      privateBytes: row.bytes_private === null || row.bytes_private === undefined ? null : Number(row.bytes_private),
      command: match?.command ?? null,
      commandEndedAtMs: match?.endedAtMs ?? null,
      sessionId: match?.sessionId ?? null,
      attribution: match?.sessionId ? "joined" : match !== null ? "correlated" : "pattern",
    });
  }

  const resourceRows = store.db
    .prepare(
      `SELECT * FROM resource
        WHERE location_type <> 'group'
          AND pattern IS NOT NULL
          AND (kind = 'temp_dir' OR attribution = 'correlated')`,
    )
    .all() as Array<Record<string, unknown>>;

  for (const rawRow of resourceRows) {
    const record = rowToRecord(rawRow);
    const hasBornAt = record.bornAt !== null;
    const birthMs = parseFiniteMs(record.bornAt ?? record.firstSeenAt);
    if (birthMs === null || birthMs < lookbackStartMs || birthMs > nowMs) continue;
    const goneMs = record.goneAt === null ? null : parseFiniteMs(record.goneAt);
    const correlatedFact =
      record.facts.correlated !== null &&
      typeof record.facts.correlated === "object" &&
      !Array.isArray(record.facts.correlated)
        ? (record.facts.correlated as { repoId?: unknown; repoLabel?: unknown })
        : null;
    const repoId =
      record.repoId ?? (typeof correlatedFact?.repoId === "string" ? correlatedFact.repoId : null);
    const repoLabel =
      record.repoLabel ??
      (typeof correlatedFact?.repoLabel === "string" ? correlatedFact.repoLabel : null);
    const cmdMatch = hasBornAt ? correlatedCommand(segments, birthMs) : null;
    const command = record.owner.command ?? cmdMatch?.command ?? null;
    const commandEndedAtMs =
      cmdMatch !== null && (record.owner.command === null || cmdMatch.command === record.owner.command)
        ? cmdMatch.endedAtMs
        : null;
    const sessionId = record.owner.sessionId ?? cmdMatch?.sessionId ?? null;
    births.push({
      kind: record.kind,
      tool: record.tool,
      pattern: record.pattern!,
      repoId,
      repoLabel,
      birthMs,
      goneMs,
      privateBytes: record.bytes.private,
      command,
      commandEndedAtMs,
      sessionId,
      attribution:
        sessionId !== null
          ? "joined"
          : record.owner.attribution === "correlated" || command !== null
            ? "correlated"
            : "pattern",
    });
  }

  return births;
}

function readPresentTempPatterns(store: ResourceStore): Set<string> {
  const rows = store.db
    .prepare(
      `SELECT DISTINCT r.group_pattern
         FROM temp_member m
         JOIN temp_group g ON g.group_no = m.group_no
         JOIN resource r ON r.resource_id = g.resource_id
        WHERE m.gone_ms IS NULL AND r.group_pattern IS NOT NULL`,
    )
    .all() as Array<{ group_pattern: string }>;
  return new Set(rows.map((row) => stripTempPrefix(String(row.group_pattern))));
}

/**
 * Evaluate both 7-day and 30-day leak windows against `store`, persist findings
 * via `store.upsertLeak`, and update `scan_state["learnedTempPatterns"]`.
 */
export function refreshLeaks(
  store: ResourceStore,
  options: ReadLeakBirthsOptions,
): RefreshLeaksResult {
  const home = options.home ?? homedir();
  const births = readLeakBirths(store, { ...options, home });
  const existing7 = store.listLeakRecords(7);
  const existing30 = store.listLeakRecords(30);

  const findings7 = evaluateLeaks({
    births,
    windowDays: 7,
    nowMs: options.nowMs,
    existing: existing7,
    home,
  });
  const findings30 = evaluateLeaks({
    births,
    windowDays: 30,
    nowMs: options.nowMs,
    existing: existing30,
    home,
  });

  const existingLearnedRaw = store.readState("learnedTempPatterns");
  const existingLearned = Array.isArray(existingLearnedRaw)
    ? existingLearnedRaw.filter((entry): entry is string => typeof entry === "string")
    : [];
  const presentTempPatterns = readPresentTempPatterns(store);
  const presentLearnedPatterns = existingLearned.filter((pattern) =>
    presentTempPatterns.has(stripTempPrefix(pattern)),
  );

  const learnedTempPatterns = deriveLearnedTempPatterns([...findings7, ...findings30], {
    presentLearnedPatterns,
    home,
  });

  const updatedAt = new Date(options.nowMs).toISOString();
  store.transaction(() => {
    for (const record of findings7) store.upsertLeak(record);
    for (const record of findings30) store.upsertLeak(record);
    store.writeState("learnedTempPatterns", learnedTempPatterns, updatedAt);
  });

  return {
    findingsByWindow: { 7: findings7, 30: findings30 },
    learnedTempPatterns,
  };
}
