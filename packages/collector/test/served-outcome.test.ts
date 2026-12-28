/**
 * The last outcome a row's fix request met, read from the recent audit
 * (actions/last-outcome.ts) for the plane to serve on the row: codes only,
 * the last request line in read order, none where the audit cannot tell, and
 * one bounded tail read per answer. Everything happens in a sandbox the test
 * removes.
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUDIT_ROTATE_BYTES } from "../src/actions/audit-files.ts";
import { LAST_OUTCOME_WINDOW_MS, readLastOutcomes } from "../src/actions/last-outcome.ts";
import { actionAuditPath, actionsDirectory, rotatedAuditName } from "../src/paths.ts";
import { sandbox, type Sandbox } from "./fixtures/actions/sandbox.ts";

const hooks = vi.hoisted(() => ({
  onOpen: null as ((path: string, fd: number) => void) | null,
  beforeRead: null as ((fd: number) => void) | null,
  afterClose: null as ((fd: number) => void) | null,
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    openSync: ((path: Parameters<typeof actual.openSync>[0], ...rest: unknown[]) => {
      const fd = (actual.openSync as (...args: unknown[]) => number)(path, ...rest);
      if (typeof path === "string") hooks.onOpen?.(path, fd);
      return fd;
    }) as typeof actual.openSync,
    readSync: ((fd: number, ...rest: unknown[]) => {
      hooks.beforeRead?.(fd);
      return (actual.readSync as (...args: unknown[]) => number)(fd, ...rest);
    }) as typeof actual.readSync,
    closeSync: ((fd: number) => {
      actual.closeSync(fd);
      hooks.afterClose?.(fd);
    }) as typeof actual.closeSync,
  };
});

const calls = vi.hoisted(() => ({ tails: [] as unknown[][], every: 0 }));
vi.mock("../src/actions/audit-files.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/actions/audit-files.ts")>();
  return {
    ...actual,
    readAuditTails: ((...args: Parameters<typeof actual.readAuditTails>) => {
      calls.tails.push(args);
      return actual.readAuditTails(...args);
    }) as typeof actual.readAuditTails,
    forEachAuditLine: ((...args: Parameters<typeof actual.forEachAuditLine>) => {
      calls.every += 1;
      return actual.forEachAuditLine(...args);
    }) as typeof actual.forEachAuditLine,
  };
});

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
  mkdirSync(actionsDirectory(sb.seorak), { mode: 0o700 });
  calls.tails = [];
  calls.every = 0;
  hooks.onOpen = null;
  hooks.beforeRead = null;
  hooks.afterClose = null;
});
afterEach(() => {
  hooks.onOpen = null;
  hooks.beforeRead = null;
  hooks.afterClose = null;
  sb.restore();
});

const uid = process.getuid!();
const NOW = new Date("2026-12-10T12:00:00.000Z");
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();
const ROW = "res-lock-1";
const OTHER = "res-cache-2";
const LOCATION = "/Users/someone/dev/app/.git/index.lock";
const REQUEST_REF = "req_0123456789abcdef0123456789abcdef";

const request = (resourceId: string | null, at: string, overrides: object = {}) => ({
  v: 1,
  at,
  runId: "run-1",
  phase: "request",
  requestRef: REQUEST_REF,
  resourceId,
  kind: "worktree",
  scope: "project",
  repoId: "repo-1",
  action: "clear_lock",
  source: "web",
  outcome: "done",
  reason: null,
  removed: 1,
  partial: 0,
  bytesFreed: 4096,
  pruned: 0,
  trashed: 0,
  bytesTrashed: 0,
  skipped: {},
  left: 0,
  ...overrides,
});
const before = (at: string) => ({ v: 1, at, runId: "run-1", phase: "before", requestRef: REQUEST_REF, resourceId: ROW, location: LOCATION, setAside: `${LOCATION}.seorak` });
const text = (...lines: unknown[]) => lines.map((line) => `${typeof line === "string" ? line : JSON.stringify(line)}\n`).join("");
const writeAudit = (...lines: unknown[]) => writeFileSync(actionAuditPath(sb.seorak), text(...lines), { mode: 0o600 });
const writeRotated = (endedMinutesAgo: number, ...lines: unknown[]) => {
  const path = join(actionsDirectory(sb.seorak), rotatedAuditName(new Date(NOW.getTime() - endedMinutesAgo * 60_000)));
  writeFileSync(path, text(...lines), { mode: 0o600 });
  return path;
};
const read = () => Object.fromEntries(readLastOutcomes(sb.seorak, NOW, { uid }));

describe("the last outcome a row's fix request met", () => {
  it("serves the codes of a row's last request line, on that row alone", () => {
    writeAudit(before(ago(31)), request(ROW, ago(30), { outcome: "skipped", removed: 0, bytesFreed: 0, skipped: { git_running: 1 } }));
    expect(read()).toEqual({ [ROW]: { at: ago(30), outcome: "skipped", reason: null, left: ["git_running"] } });
  });

  it("takes the last line in read order, never the latest time, across a rotated file and the current one", () => {
    writeRotated(120, request(ROW, ago(150)), request(OTHER, ago(140), { outcome: "bounded", reason: "item_limit" }));
    // The clock moved back: the newer line says an earlier time, and still wins.
    writeAudit(request(ROW, ago(200), { outcome: "failed", reason: "error" }));
    expect(read()).toEqual({
      [ROW]: { at: ago(200), outcome: "failed", reason: "error", left: [] },
      [OTHER]: { at: ago(140), outcome: "bounded", reason: "item_limit", left: [] },
    });
  });

  it("serves nothing for a line outside the day, with no row, of another phase or version, or that does not parse", () => {
    writeAudit(
      request(ROW, ago(24 * 60 + 1)),
      request(null, ago(10), { outcome: "abandoned", reason: null }),
      request("", ago(10)),
      { ...request(OTHER, ago(9)), resourceId: undefined },
      { ...request(OTHER, ago(8)), v: 2 },
      { ...request(OTHER, ago(7)), at: "yesterday" },
      { ...request(OTHER, ago(7)), at: "2026-13-40T00:00:00.000Z" },
      before(ago(6)),
      "{ not json",
    );
    expect(read()).toEqual({});
    expect(LAST_OUTCOME_WINDOW_MS).toBe(24 * 60 * 60_000);
  });

  it("rejects non-ISO RFC 2822 comments in at so hostile paths, request refs, newlines and ANSI escapes never leak", () => {
    const hostileWithComment = `Tue, 15 Dec 2026 15:48:48 GMT (${LOCATION} ${REQUEST_REF} \u001b[31mANSI\u001b[0m)`;
    const hostileWithNewline = `Dec 10 2026 (\n${LOCATION})`;
    for (const badAt of [hostileWithComment, hostileWithNewline, "2026-12-10T11:55:00+00:00"]) {
      writeAudit(request(ROW, badAt));
      const served = read();
      expect(served, badAt).toEqual({});
      expect(JSON.stringify(served)).not.toContain(LOCATION);
      expect(JSON.stringify(served)).not.toContain(REQUEST_REF);
      expect(JSON.stringify(served)).not.toContain("\u001b[31m");
    }
  });

  it("serves none when the last line holds a code it does not list, invalid skip count, wrong version, bad at, or out-of-window at, never the line before", () => {
    for (const bad of [
      { outcome: "paused" },
      { outcome: "in_flight" },
      { reason: "a_new_reason" },
      { skipped: { a_new_skip: 1 } },
      { skipped: { in_use: "1" } },
      { skipped: { git_running: -1 } },
      { skipped: { git_running: 1.5 } },
      { skipped: { git_running: Number.MAX_SAFE_INTEGER + 1 } },
      { skipped: [] },
      { outcome: "toString" },
      { v: 2, outcome: "failed", reason: "error" },
      { at: "not-a-date", outcome: "failed", reason: "error" },
      { at: "2026-13-40T00:00:00.000Z", outcome: "failed", reason: "error" },
      { at: NOW.getTime(), outcome: "failed", reason: "error" },
      { at: `Tue, 15 Dec 2026 15:48:48 GMT (${LOCATION} ${REQUEST_REF} \u001b[31mANSI\u001b[0m)`, outcome: "failed", reason: "error" },
      { at: `Dec 10 2026 (\n${LOCATION})`, outcome: "failed", reason: "error" },
      { at: ago(25 * 60), outcome: "failed", reason: "error" },
    ]) {
      writeAudit(request(ROW, ago(20)), request(ROW, ago(10), bad));
      expect(read(), JSON.stringify(bad)).toEqual({});
    }
    // In normal forward order, a later valid line still replaces an older out-of-window or unreadable line.
    writeAudit(request(ROW, ago(25 * 60)), request(ROW, ago(10), { outcome: "expired", reason: "expired" }));
    expect(read()).toEqual({ [ROW]: { at: ago(10), outcome: "expired", reason: "expired", left: [] } });
    writeAudit(request(ROW, ago(20), { outcome: "paused" }), request(ROW, ago(10), { outcome: "expired", reason: "expired" }));
    expect(read()).toEqual({ [ROW]: { at: ago(10), outcome: "expired", reason: "expired", left: [] } });
  });

  it("rejects non-existent ISO calendar date rollovers and nulls out an older valid line rather than falling back (L4)", () => {
    // Each rollover instant would fall inside the 24 h window if V8 Date.parse rollover were accepted.
    const cases: Array<{ now: string; olderValid: string; rollover: string }> = [
      { now: "2026-03-02T12:00:00.000Z", olderValid: "2026-03-02T01:00:00Z", rollover: "2026-02-30T00:00:00Z" },
      { now: "2026-05-01T18:00:00.000Z", olderValid: "2026-05-01T10:00:00.5Z", rollover: "2026-04-31T12:00:00.5Z" },
      { now: "2026-03-01T12:00:00.000Z", olderValid: "2026-03-01T02:00:00.123Z", rollover: "2026-02-29T00:00:00Z" },
    ];
    for (const { now, olderValid, rollover } of cases) {
      const clock = new Date(now);
      // Standalone rollover is rejected.
      writeAudit(request(ROW, rollover));
      expect(Object.fromEntries(readLastOutcomes(sb.seorak, clock, { uid })), `standalone ${rollover}`).toEqual({});
      // Control: older valid line (with 0, 1, or 3 fractional digits) is served on its own.
      writeAudit(request(ROW, olderValid));
      expect(Object.fromEntries(readLastOutcomes(sb.seorak, clock, { uid })), `valid ${olderValid}`).toEqual({
        [ROW]: { at: olderValid, outcome: "done", reason: null, left: [] },
      });
      // Rollover newer line nulls out the older valid line instead of falling back to it.
      writeAudit(request(ROW, olderValid), request(ROW, rollover, { outcome: "failed", reason: "error" }));
      expect(Object.fromEntries(readLastOutcomes(sb.seorak, clock, { uid })), `nulls older ${rollover}`).toEqual({});
    }
  });

  it("lists why items were left as codes with a count above 0, in catalog order, each once, and never a count", () => {
    writeAudit(request(ROW, ago(5), { outcome: "done", skipped: { git_running: 2, in_use: 1, gone: 0, name_changed: 3 } }));
    expect(read()[ROW]).toEqual({ at: ago(5), outcome: "done", reason: null, left: ["name_changed", "in_use", "git_running"] });
  });

  it("serves no path, location, request ref or count: only the time and the codes", () => {
    writeAudit(before(ago(6)), request(ROW, ago(5), { skipped: { in_use: 4 } }), request(OTHER, ago(4), { outcome: "invalid", reason: "invalid" }));
    const served = read();
    for (const value of Object.values(served)) expect(Object.keys(value).sort()).toEqual(["at", "left", "outcome", "reason"]);
    const strings = JSON.stringify(served);
    for (const secret of [LOCATION, REQUEST_REF, "run-1", "repo-1", "clear_lock", "4096"]) expect(strings).not.toContain(secret);
  });

  it("serves nothing at all where the audit cannot say what happened last", () => {
    // No actions folder.
    rmSync(actionsDirectory(sb.seorak), { recursive: true });
    expect(read()).toEqual({});
    mkdirSync(actionsDirectory(sb.seorak), { mode: 0o700 });
    writeRotated(60, request(ROW, ago(90)));
    // The current file fails the checks every reader makes, so the newest lines are unknown: the rotated line is not served as the last.
    writeAudit(request(OTHER, ago(10)));
    chmodSync(actionAuditPath(sb.seorak), 0o620);
    expect(read()).toEqual({});
    rmSync(actionAuditPath(sb.seorak));
    const elsewhere = join(sb.root, "elsewhere.jsonl");
    writeFileSync(elsewhere, text(request(OTHER, ago(10))), { mode: 0o600 });
    symlinkSync(elsewhere, actionAuditPath(sb.seorak));
    expect(read()).toEqual({});
    rmSync(actionAuditPath(sb.seorak));
    // With no current file, the rotated line is the last one: served.
    expect(read()).toEqual({ [ROW]: { at: ago(90), outcome: "done", reason: null, left: [] } });
    // A rotated file inside the day that fails the checks may hold newer lines than the ones before it.
    const newer = writeRotated(30, request(OTHER, ago(40)));
    chmodSync(newer, 0o602);
    expect(read()).toEqual({});
    rmSync(newer);
    // A folder that group or others may write, or that another user owns, is not trusted.
    for (const mode of [0o770, 0o777, 0o720, 0o702]) {
      chmodSync(actionsDirectory(sb.seorak), mode);
      try {
        expect(read(), mode.toString(8)).toEqual({});
      } finally {
        chmodSync(actionsDirectory(sb.seorak), 0o700);
      }
    }
    expect(Object.fromEntries(readLastOutcomes(sb.seorak, NOW, { uid: uid + 1 }))).toEqual({});
    // A folder that cannot be listed hides the rotated files; one that is a link is not read.
    writeAudit(request(OTHER, ago(5)));
    chmodSync(actionsDirectory(sb.seorak), 0o300);
    try {
      expect(read()).toEqual({});
    } finally {
      chmodSync(actionsDirectory(sb.seorak), 0o700);
    }
    const moved = join(sb.root, "actions-real");
    renameSync(actionsDirectory(sb.seorak), moved);
    symlinkSync(moved, actionsDirectory(sb.seorak));
    expect(read()).toEqual({});
    // A clock that is no instant bounds no day.
    expect(Object.fromEntries(readLastOutcomes(sb.seorak, new Date(Number.NaN), { uid }))).toEqual({});
  });

  it("never falls back to older rotated outcomes on readSync EIO or a mid-read mode change between passes", () => {
    writeRotated(60, request(ROW, ago(90), { outcome: "done", reason: null }));
    writeAudit(request(ROW, ago(5), { outcome: "failed", reason: "error" }));
    const currentPath = actionAuditPath(sb.seorak);
    let currentFd: number | null = null;
    hooks.onOpen = (path, fd) => {
      currentFd = path === currentPath ? fd : null;
    };
    hooks.beforeRead = (fd) => {
      if (fd === currentFd) {
        const error = new Error("I/O error") as NodeJS.ErrnoException;
        error.code = "EIO";
        throw error;
      }
    };
    expect(read()).toEqual({});

    // Single pass: opening current once and changing mode after close cannot force a second pass onto stale rotated lines.
    hooks.beforeRead = null;
    let opens = 0;
    let firstFd: number | null = null;
    hooks.onOpen = (path, fd) => {
      if (path === currentPath) {
        opens += 1;
        if (firstFd === null) firstFd = fd;
      }
    };
    hooks.afterClose = (fd) => {
      if (fd === firstFd) chmodSync(currentPath, 0o620);
    };
    const served = read();
    expect(opens).toBe(1);
    expect(served).toEqual({ [ROW]: { at: ago(5), outcome: "failed", reason: "error", left: [] } });
  });

  it("reads the audit once per answer, as one strict tail within the footprint's budget and the day, never every line", () => {
    writeAudit(request(ROW, ago(5)), request(OTHER, ago(4)));
    expect(Object.keys(read())).toHaveLength(2);
    expect(calls.tails).toEqual([[sb.seorak, uid, AUDIT_ROTATE_BYTES, NOW.getTime() - LAST_OUTCOME_WINDOW_MS, { strict: true }]]);
    expect(calls.every).toBe(0);
  });

  it("imports nothing but the audit's read side and types, so the daemons reach nothing new", () => {
    const source = readFileSync(new URL("../src/actions/last-outcome.ts", import.meta.url), "utf8");
    const runtime = [...source.matchAll(/^import (?!type )[^;]*? from "([^"]+)";/gms)].map((match) => match[1]).sort();
    expect(runtime).toEqual(["./audit-files.ts", "@seorak/types"].sort());
    // The audit's own unions are read as types only: erased at runtime.
    const typeOnly = [...source.matchAll(/^import type [^;]*? from "([^"]+)";/gms)].map((match) => match[1]);
    expect(typeOnly).toEqual(["./audit.ts"]);
  });
});
