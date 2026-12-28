/**
 * codex-tailer-roots.test.ts — the extra Codex sessions roots
 * (SEORAK_CODEX_EXTRA_DIRS).
 *
 * Under test, end to end against sandboxed rollout trees + a collector dir:
 *   - parsing: absolute paths only, the one wildcard is a whole `*` segment,
 *     empty items ignored, duplicates collapsed;
 *   - the default is unchanged when the setting is absent: only the primary
 *     root is tailed and the state file gains no `roots` key;
 *   - a second root is tailed beside the primary, under the native session id;
 *   - a directory of homes (`<dir>/<star>/sessions`), including a home created
 *     while the daemon runs, picked up on the next tick with no restart;
 *   - each extra root's OWN activation cutoff, so adding a root late never
 *     floods its history in as live work;
 *   - one root's failed listing never prunes another root's cursors, and a
 *     root taken out of the setting forgets its files and its activation.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEvent } from "@seorak/types";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CODEX_EXTRA_DIRS_ENV,
  codexRootEntries,
  parseCodexExtraDirs,
  sweepCodexRollouts,
  type CodexTailState,
} from "../src/codex-tailer.ts";
import { codexTailStatePath, eventsLogPath } from "../src/paths.ts";

let sandbox: string;
let primary: string;
const saved = {
  dir: process.env.SEORAK_DIR,
  codexDir: process.env.SEORAK_CODEX_DIR,
  extra: process.env[CODEX_EXTRA_DIRS_ENV],
  momentum: process.env.SEORAK_MOMENTUM,
};

beforeAll(() => {
  process.env.SEORAK_MOMENTUM = "0";
});

afterAll(() => {
  for (const [key, env] of [
    ["dir", "SEORAK_DIR"],
    ["codexDir", "SEORAK_CODEX_DIR"],
    ["extra", CODEX_EXTRA_DIRS_ENV],
    ["momentum", "SEORAK_MOMENTUM"],
  ] as const) {
    const v = saved[key];
    if (v === undefined) delete process.env[env];
    else process.env[env] = v;
  }
});

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "seorak-codexroots-"));
  primary = join(sandbox, "codex", "sessions");
  process.env.SEORAK_DIR = join(sandbox, "seorak");
  mkdirSync(process.env.SEORAK_DIR, { recursive: true });
  process.env.SEORAK_CODEX_DIR = primary;
  delete process.env[CODEX_EXTRA_DIRS_ENV];
  mkdirSync(primary, { recursive: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(sandbox, { recursive: true, force: true });
});

const ACTIVATED_LONG_AGO = "2020-01-01T00:00:00.000Z";
const AT = "2026-07-10T12:12:14.512Z";

/** A rollout for one native session id, written under `root` in Codex's dated
 *  tree. Returns its absolute path. */
function writeRollout(root: string, sessionId: string): string {
  const dir = join(root, "2026", "07", "10");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `rollout-2026-07-10T12-12-14-${sessionId}.jsonl`);
  const meta = JSON.stringify({
    timestamp: AT,
    type: "session_meta",
    payload: { id: sessionId, cwd: "/tmp/seorak-roots-test-cwd", cli_version: "0.142.5" },
  });
  writeFileSync(path, `${meta}\n`, "utf8");
  return path;
}

function startedSessions(): string[] {
  if (!existsSync(eventsLogPath())) return [];
  return readFileSync(eventsLogPath(), "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as SessionEvent)
    .filter((e) => e.kind === "session.start")
    .map((e) => e.sessionId)
    .sort();
}

function tailState(): CodexTailState {
  return JSON.parse(readFileSync(codexTailStatePath(), "utf8")) as CodexTailState;
}

const OWN = "019f4ccd-0000-7000-8000-000000000001";
const OPEN_HOME = "019f4ccd-0000-7000-8000-000000000002";
const HOME_A = "019f4ccd-0000-7000-8000-00000000000a";
const HOME_B = "019f4ccd-0000-7000-8000-00000000000b";

describe("parseCodexExtraDirs", () => {
  it("splits on colons, ignores empty items, and collapses duplicates", () => {
    expect(parseCodexExtraDirs("/a/sessions::/b/sessions/:/a/sessions:")).toEqual({
      entries: ["/a/sessions", "/b/sessions"],
      rejected: [],
    });
  });

  it("reads absent and empty as no extra roots", () => {
    expect(parseCodexExtraDirs(undefined)).toEqual({ entries: [], rejected: [] });
    expect(parseCodexExtraDirs("")).toEqual({ entries: [], rejected: [] });
  });

  it("accepts a whole * segment and refuses relative paths and any other glob", () => {
    expect(
      parseCodexExtraDirs(
        "/h/codex-confined/*/sessions:sessions:~/x:/h/k*/sessions:/h/**/sessions:/h/?/s",
      ),
    ).toEqual({
      entries: ["/h/codex-confined/*/sessions"],
      rejected: ["sessions", "~/x", "/h/k*/sessions", "/h/**/sessions", "/h/?/s"],
    });
  });

  it("drops an extra entry equal to the primary root", () => {
    expect(
      codexRootEntries({ SEORAK_CODEX_DIR: "/p/sessions", [CODEX_EXTRA_DIRS_ENV]: "/p/sessions/:/q" }),
    ).toEqual({ primary: "/p/sessions", extras: ["/q"], rejected: [] });
  });
});

describe("the default, with the setting absent", () => {
  it("tails only the primary root and writes no roots key", async () => {
    writeRollout(primary, OWN);
    writeRollout(join(sandbox, "launcher", "codex-home", "sessions"), OPEN_HOME);

    await sweepCodexRollouts(ACTIVATED_LONG_AGO);

    expect(startedSessions()).toEqual([OWN]);
    expect(Object.hasOwn(tailState(), "roots")).toBe(false);
  });
});

describe("a second root", () => {
  it("is tailed beside the primary, each session under its native id", async () => {
    const openHome = join(sandbox, "launcher", "codex-home", "sessions");
    writeRollout(primary, OWN);
    const extraFile = writeRollout(openHome, OPEN_HOME);
    process.env[CODEX_EXTRA_DIRS_ENV] = openHome;

    await sweepCodexRollouts(ACTIVATED_LONG_AGO);

    expect(startedSessions()).toEqual([OWN, OPEN_HOME].sort());
    expect(tailState().roots).toEqual({ [openHome]: ACTIVATED_LONG_AGO });
    expect(tailState().files[extraFile]!.skip).toBe(false);
    // A re-tick re-emits nothing: the extra root's cursor persisted. It runs
    // inside ABANDONED_THRESHOLD_MS of the rollout's last row, so the idle
    // inference (one inferred end per quiet session) stays out of the count.
    expect(await sweepCodexRollouts("2026-07-10T12:20:00.000Z")).toBe(0);
    // Past the threshold, the extra root's session goes quiet like the
    // primary's: one inferred end each, and only once.
    expect(await sweepCodexRollouts("2026-07-11T00:00:00.000Z")).toBe(2);
    expect(await sweepCodexRollouts("2026-07-11T00:01:00.000Z")).toBe(0);
  });

  it("gets its OWN activation, so a root added late does not flood its history", async () => {
    writeRollout(primary, OWN);
    await sweepCodexRollouts(ACTIVATED_LONG_AGO); // the primary activated long ago

    // The launcher's root is added now. One of its sessions ended two hours
    // ago (history), another is live.
    const openHome = join(sandbox, "launcher", "codex-home", "sessions");
    const old = writeRollout(openHome, OPEN_HOME);
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(old, twoHoursAgo, twoHoursAgo);
    const live = writeRollout(join(openHome, "later"), HOME_A);
    process.env[CODEX_EXTRA_DIRS_ENV] = openHome;
    const now = new Date().toISOString();

    await sweepCodexRollouts(now);

    expect(tailState().activatedAt).toBe(ACTIVATED_LONG_AGO);
    expect(tailState().roots).toEqual({ [openHome]: now });
    expect(tailState().files[old]!.skip).toBe(true);
    expect(tailState().files[live]!.skip).toBe(false);
    expect(startedSessions()).toEqual([OWN, HOME_A].sort());
  });
});

describe("a directory of homes", () => {
  it("tails every home's sessions, and a home created later on the next tick", async () => {
    const homes = join(sandbox, "launcher", "codex-confined");
    const entry = join(homes, "*", "sessions");
    writeRollout(join(homes, "0123456789abcdef", "sessions"), HOME_A);
    // Not a sessions root: an archive beside it, and a dot directory.
    writeRollout(join(homes, "0123456789abcdef", "archived_sessions"), OPEN_HOME);
    writeRollout(join(homes, ".tmp", "sessions"), OWN);
    process.env[CODEX_EXTRA_DIRS_ENV] = entry;

    await sweepCodexRollouts(ACTIVATED_LONG_AGO);
    expect(startedSessions()).toEqual([HOME_A]);

    // A new execution folder gets its own confined home while the daemon runs.
    writeRollout(join(homes, "fedcba9876543210", "sessions"), HOME_B);
    await sweepCodexRollouts("2026-07-11T00:00:00.000Z");

    expect(startedSessions()).toEqual([HOME_A, HOME_B].sort());
    // One activation for the entry, not one per home.
    expect(tailState().roots).toEqual({ [entry]: ACTIVATED_LONG_AGO });
  });

  it("is a quiet no-op while the homes directory does not exist yet", async () => {
    writeRollout(primary, OWN);
    process.env[CODEX_EXTRA_DIRS_ENV] = join(sandbox, "not-yet", "*", "sessions");
    await sweepCodexRollouts(ACTIVATED_LONG_AGO);
    expect(startedSessions()).toEqual([OWN]);
  });
});

describe("pruning stays per root", () => {
  it("a root whose listing fails keeps its cursors, and nothing re-emits when it returns", async () => {
    const openHome = join(sandbox, "launcher", "codex-home", "sessions");
    writeRollout(primary, OWN);
    const extraFile = writeRollout(openHome, OPEN_HOME);
    process.env[CODEX_EXTRA_DIRS_ENV] = openHome;
    await sweepCodexRollouts(ACTIVATED_LONG_AGO);
    const cursor = tailState().files[extraFile]!.offset;

    // The volume blips: the root is unlistable for one tick. Both ticks stay
    // inside ABANDONED_THRESHOLD_MS of the rollouts' last row, so only a
    // re-read could make the count non-zero, not the idle inference.
    const aside = join(sandbox, "launcher", "aside");
    renameSync(openHome, aside);
    await sweepCodexRollouts("2026-07-10T12:20:00.000Z");
    expect(tailState().files[extraFile]!.offset).toBe(cursor);

    renameSync(aside, openHome);
    expect(await sweepCodexRollouts("2026-07-10T12:21:00.000Z")).toBe(0);
    expect(startedSessions()).toEqual([OWN, OPEN_HOME].sort());
  });

  it("a root taken out of the setting forgets its files and its activation", async () => {
    const openHome = join(sandbox, "launcher", "codex-home", "sessions");
    const ownFile = writeRollout(primary, OWN);
    const extraFile = writeRollout(openHome, OPEN_HOME);
    process.env[CODEX_EXTRA_DIRS_ENV] = openHome;
    await sweepCodexRollouts(ACTIVATED_LONG_AGO);

    delete process.env[CODEX_EXTRA_DIRS_ENV];
    await sweepCodexRollouts("2026-07-11T00:00:00.000Z");

    const state = tailState();
    expect(Object.keys(state.files)).toEqual([ownFile]);
    expect(state.files[extraFile]).toBeUndefined();
    expect(Object.hasOwn(state, "roots")).toBe(false);
  });

  it("logs a refused entry once, and still tails the accepted ones", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const openHome = join(sandbox, "launcher", "codex-home", "sessions");
    writeRollout(openHome, OPEN_HOME);
    process.env[CODEX_EXTRA_DIRS_ENV] = `relative/sessions:${openHome}`;

    await sweepCodexRollouts(ACTIVATED_LONG_AGO);
    await sweepCodexRollouts("2026-07-11T00:00:00.000Z");

    expect(startedSessions()).toEqual([OPEN_HOME]);
    const refusals = error.mock.calls.filter((c) => String(c[0]).includes("relative/sessions"));
    expect(refusals).toHaveLength(1);
  });
});
