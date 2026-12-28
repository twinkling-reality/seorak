/*
 * `seorak reclaim clean|trash|remove-worktree|clear-lock <rsc_...> [--ack ...]`
 * (ADR 011 decision 8d, U7d): exact refusal order, terminal and agent-session
 * guards, switch inertia, shared rowOffer parity, --ack exact-set checks,
 * confirmation copy, real queue writes with source "terminal", and runCli entry.
 *
 * Every test runs in its own sandbox (fixtures/actions/sandbox.ts) and refuses
 * any machine capacity read.
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import {
  ACTION_EFFECT,
  CONFIRM_WORDS,
  FIX_VIA_EFFECT,
  fixLabel,
  REASON_WORDS,
  readGroup,
  RESOURCE_ACTION_LIMITS,
  rowOffer,
  type ResourceRow,
} from "@seorak/types";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { writeActionRequest, type ActionRequestFile } from "../src/actions/inbox.ts";
import { queueResourceActionRequest, ResourceActionRefused } from "../src/actions/request.ts";
import { run as runCli } from "../src/cli.ts";
import { forgetKeptSaltsForTests, readOrCreateSalt } from "../src/git.ts";
import { firstPartyResources, resourceRefFor, servedResourceFingerprintFor } from "../src/local-resource-queries.ts";
import { actionInboxDirectory, actionsDirectory, LAUNCHD_LABEL } from "../src/paths.ts";
import { cmdReclaim, readAnswerLine, type ReclaimCliDeps } from "../src/reclaim-cli.ts";
import {
  ACK_NOT_NEEDED,
  AGENT_SESSION,
  NOT_A_TERMINAL,
  NOT_QUEUED,
  QUEUE_REFUSED_WORDS,
  QUEUED,
  REFUSED_WORDS,
  VERB_ACTIONS,
} from "../src/reclaim-words.ts";
import { resourceIdFor } from "../src/resources/ids.ts";
import { layerFor } from "../src/resources/model.ts";
import { resourcesDatabasePath } from "../src/resources/paths.ts";
import { openResourceStore, type ResourceRecord } from "../src/resources/store.ts";
import { sandbox, type Sandbox } from "./fixtures/actions/sandbox.ts";
import { sampleGroupRecord, sampleRecord } from "./fixtures/resources/records.ts";

/** Nothing in this file may sample the machine's capacity reader. */
const capacity = vi.hoisted(() => ({ reads: 0 }));
vi.mock("../src/capacity-observation.ts", async (actual) => ({
  ...(await actual<typeof import("../src/capacity-observation.ts")>()),
  readCapacity: () => {
    capacity.reads += 1;
    throw new Error("a test reached the machine's capacity reader");
  },
}));

/** Optional row transform for testing served shapes SQLite's strict schema cannot write directly (e.g. an unreadable future group). */
const queryHooks = vi.hoisted(() => ({
  mapRow: null as ((row: ResourceRow) => ResourceRow) | null,
}));
vi.mock("../src/local-resource-queries.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/local-resource-queries.ts")>();
  return {
    ...actual,
    queryLocalResources: ((...args: Parameters<typeof actual.queryLocalResources>) => {
      const page = actual.queryLocalResources(...args);
      if (queryHooks.mapRow === null) return page;
      return { ...page, resources: page.resources.map(queryHooks.mapRow) };
    }) as typeof actual.queryLocalResources,
  };
});

const DAY_MS = 24 * 60 * 60_000;
const NOW = new Date(Math.floor(Date.now() / 1_000) * 1_000);
const CHECKED_AT = new Date(NOW.getTime() - 60_000).toISOString();
const OLD_CHECKED_AT = new Date(NOW.getTime() - 30 * DAY_MS).toISOString();
const STORED_FP = "b".repeat(64);
const CHANGED_FP = "c".repeat(64);
const VALID_REF = `rsc_${"a".repeat(32)}`;
const REPO_A = "a".repeat(64);

let sb: Sandbox;
let out: string[] = [];
let err: string[] = [];

beforeEach(() => {
  capacity.reads = 0;
  sb = sandbox();
  out = [];
  err = [];
});

afterEach(() => {
  queryHooks.mapRow = null;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  sb.restore();
  expect(capacity.reads, "readings that reached the machine's capacity reader").toBe(0);
});

function snapshot(root: string): string[] {
  const rows: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const seen = lstatSync(path);
      const kind = seen.isDirectory() ? "d" : seen.isSymbolicLink() ? "l" : "f";
      rows.push(`${path} ${kind} ${seen.size} ${seen.mode.toString(8)} ${seen.mtimeMs}`);
      if (seen.isDirectory()) walk(path);
    }
  };
  const top = lstatSync(root);
  rows.push(`${root} d ${top.mode.toString(8)} ${top.mtimeMs}`);
  walk(root);
  return rows;
}

function inboxFiles(): string[] {
  const dir = actionInboxDirectory(sb.seorak);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => name.endsWith(".json")).sort();
}

function fakeStreams(
  chunks: readonly string[],
  options: { stdinTTY?: boolean; stdoutTTY?: boolean } = {},
) {
  let index = 0;
  let reads = 0;
  const stdin = new Readable({
    read() {
      reads += 1;
      if (index < chunks.length) this.push(chunks[index++]!);
      else this.push(null);
    },
  }) as Readable & { isTTY?: boolean };
  stdin.isTTY = options.stdinTTY ?? true;
  const stdout = { isTTY: options.stdoutTTY ?? true };
  return { streams: { stdin, stdout }, readCount: () => reads };
}

function withLedger(write: (store: ReturnType<typeof openStore>) => void): void {
  const store = openStore();
  try {
    write(store);
  } finally {
    store.close();
  }
}

function openStore() {
  const opened = openResourceStore({ directory: sb.seorak });
  if (!opened.ok) throw new Error(opened.reason);
  return opened.store;
}

function recordAt(path: string, overrides: Partial<ResourceRecord> = {}): ResourceRecord {
  const kind = overrides.kind ?? "dependencies";
  const scope = overrides.scope ?? "project";
  const location = { type: "path" as const, path };
  return sampleRecord({
    resourceId: resourceIdFor(kind, location),
    kind,
    scope,
    repoId: scope === "project" ? REPO_A : null,
    repoLabel: scope === "project" ? "alpha" : null,
    layer: layerFor(kind, scope),
    location,
    root: scope === "project" ? "/fixture/alpha" : "/fixture/home",
    label: path.split("/").slice(-1)[0]!,
    classification: { state: "safe", reasons: ["restores_from_lockfile"], checkedAt: CHECKED_AT, fingerprint: STORED_FP },
    fix: "clean",
    ...overrides,
  });
}

function seed(...records: ResourceRecord[]): Map<string, ResourceRow> {
  withLedger((store) => {
    store.writeState("pass", { completedAt: CHECKED_AT }, CHECKED_AT);
    for (const rec of records) store.upsertResource(rec);
  });
  const served = firstPartyResources(new URL("http://plane/resources"), { directory: sb.seorak, now: NOW })!.resources;
  const salt = readOrCreateSalt(sb.seorak);
  const byId = new Map<string, ResourceRow>();
  for (const rec of records) {
    const ref = resourceRefFor(salt, rec.resourceId);
    const match = served.find((r) => r.resourceRef === ref);
    if (match) byId.set(rec.resourceId, match);
  }
  return byId;
}

function deps(overrides: Partial<ReclaimCliDeps> = {}): ReclaimCliDeps {
  return {
    env: { HOME: sb.home, SEORAK_DIR: sb.seorak, TMPDIR: sb.tmp },
    out: (text) => out.push(text),
    err: (text) => err.push(text),
    uid: process.getuid!(),
    runReclaim: async () => {
      throw new Error("queue tests do not invoke runReclaim");
    },
    now: () => NOW,
    ...overrides,
  };
}

const printed = () => out.join("");
const refusedWith = () => err.join("");

describe("A. Refusal order: each refusal fires before the next step and writes nothing", () => {
  it("A1. refuses malformed arguments and flags before checking the terminal or touching state", async () => {
    const before = snapshot(sb.seorak);
    let ttyReads = 0;
    const stdin = new Readable({ read() {} }) as Readable & { isTTY?: boolean };
    Object.defineProperty(stdin, "isTTY", {
      get() {
        ttyReads += 1;
        return false;
      },
    });
    const streams = {
      stdin,
      stdout: {
        get isTTY() {
          ttyReads += 1;
          return false;
        },
      },
    };
    const cases: Array<[string[], Record<string, string | boolean>, RegExp]> = [
      [["clean"], {}, /needs one resource ref/i],
      [["clean", VALID_REF, "extra"], {}, /unexpected reclaim clean argument: extra/],
      [["clean", `prj_${"a".repeat(32)}`], {}, /not a resource ref/i],
      [["clean", "rsc_1234"], {}, /not a resource ref/i],
      [["clean", `rsc_${"A".repeat(32)}`], {}, /not a resource ref/i],
      [["clean", VALID_REF], { yes: true }, /unknown reclaim clean flag: --yes/],
      [["clean", VALID_REF], { ack: true }, /--ack/],
      [["clean", VALID_REF], { ack: "" }, /--ack/],
      [["clean", VALID_REF], { ack: "nope" }, /nope/],
      [["clean", VALID_REF], { ack: "source" }, /source/],
      [["clean", VALID_REF], { ack: "unmerged,unmerged" }, /twice|duplicate/i],
      [["clean", VALID_REF], { ack: "unmerged," }, /--ack/],
    ];
    for (const [argv, flags, pattern] of cases) {
      out = [];
      err = [];
      expect(await cmdReclaim(argv, flags, deps({ streams })), JSON.stringify([argv, flags])).toBe(1);
      expect(refusedWith(), JSON.stringify([argv, flags])).toMatch(pattern);
      expect(printed()).toBe("");
    }
    expect(ttyReads).toBe(0);
    expect(snapshot(sb.seorak)).toEqual(before);
    expect(existsSync(join(sb.seorak, "repo-salt"))).toBe(false);
    expect(inboxFiles()).toEqual([]);
  });

  it("A2. refuses unless both stdin and stdout are TTYs, without reading stdin or writing state", async () => {
    const before = snapshot(sb.seorak);
    for (const [stdinTTY, stdoutTTY] of [
      [true, false],
      [false, true],
      [false, false],
    ] as const) {
      out = [];
      err = [];
      const fake = fakeStreams(["y\n"], { stdinTTY, stdoutTTY });
      expect(await cmdReclaim(["clean", VALID_REF], {}, deps({ streams: fake.streams }))).toBe(1);
      expect(refusedWith()).toBe(`✘ ${NOT_A_TERMINAL}\n`);
      expect(printed()).toBe("");
      expect(fake.readCount()).toBe(0);
    }
    expect(snapshot(sb.seorak)).toEqual(before);
    expect(existsSync(join(sb.seorak, "repo-salt"))).toBe(false);
  });

  it("A3. refuses inside a known agent session at a terminal, naming the marker, and passes GEMINI_CLI=0", async () => {
    const before = snapshot(sb.seorak);
    const blocked: Array<[Record<string, string | undefined>, string]> = [
      [{ CLAUDECODE: "1" }, "CLAUDECODE"],
      [{ CLAUDECODE: "" }, "CLAUDECODE"],
      [{ AI_AGENT: "x" }, "AI_AGENT"],
      [{ AI_AGENT: "" }, "AI_AGENT"],
      [{ GEMINI_CLI: "1" }, "GEMINI_CLI"],
    ];
    for (const [extraEnv, marker] of blocked) {
      out = [];
      err = [];
      const fake = fakeStreams(["y\n"]);
      expect(
        await cmdReclaim(
          ["clean", VALID_REF],
          {},
          deps({ env: { HOME: sb.home, SEORAK_DIR: sb.seorak, TMPDIR: sb.tmp, ...extraEnv }, streams: fake.streams }),
        ),
        marker,
      ).toBe(1);
      expect(refusedWith(), marker).toBe(`✘ ${AGENT_SESSION.replace("{marker}", marker)}\n`);
      expect(refusedWith()).toContain(marker);
      expect(refusedWith()).toContain("from a terminal no agent started");
      expect(fake.readCount()).toBe(0);
    }
    expect(snapshot(sb.seorak)).toEqual(before);

    // GEMINI_CLI=0 and unset markers pass step 3 and reach the ledger read (no ledger -> ledger_unavailable, creates nothing).
    for (const extraEnv of [{ GEMINI_CLI: "0" }, {}]) {
      out = [];
      err = [];
      const fake = fakeStreams(["y\n"]);
      expect(
        await cmdReclaim(
          ["clean", VALID_REF],
          {},
          deps({ env: { HOME: sb.home, SEORAK_DIR: sb.seorak, TMPDIR: sb.tmp, ...extraEnv }, streams: fake.streams }),
        ),
      ).toBe(1);
      expect(refusedWith()).toBe(`✘ ${QUEUE_REFUSED_WORDS.ledger_unavailable}\n`);
    }
    expect(snapshot(sb.seorak)).toEqual(before);
  });

  it("A4. refuses when SEORAK_ACTIONS=0 with the runner's disabled words", async () => {
    const before = snapshot(sb.seorak);
    const fake = fakeStreams(["y\n"]);
    expect(
      await cmdReclaim(
        ["clean", VALID_REF],
        {},
        deps({ env: { HOME: sb.home, SEORAK_DIR: sb.seorak, TMPDIR: sb.tmp, SEORAK_ACTIONS: "0" }, streams: fake.streams }),
      ),
    ).toBe(1);
    expect(refusedWith()).toBe(`✘ ${REFUSED_WORDS.disabled}\n`);
    expect(fake.readCount()).toBe(0);
    expect(snapshot(sb.seorak)).toEqual(before);
  });

  it("A5. reaches the ledger and prompts by default with no readiness switch (O5)", async () => {
    // No ledger and no salt at all: refuses ledger_unavailable and creates neither directory nor repo-salt.
    const emptyBefore = snapshot(sb.seorak);
    const emptyFake = fakeStreams(["y\n"]);
    expect(await cmdReclaim(["clean", VALID_REF], {}, deps({ streams: emptyFake.streams }))).toBe(1);
    expect(refusedWith()).toBe(`✘ ${QUEUE_REFUSED_WORDS.ledger_unavailable}\n`);
    expect(emptyFake.readCount()).toBe(0);
    expect(snapshot(sb.seorak)).toEqual(emptyBefore);
    expect(existsSync(join(sb.seorak, "repo-salt"))).toBe(false);

    // With a measured ledger: queues directly on y confirmation with no runnerReady option!
    const rec = recordAt("/fixture/alpha/node_modules");
    const rows = seed(rec);
    const ref = rows.get(rec.resourceId)!.resourceRef;
    out = [];
    err = [];
    const fake = fakeStreams(["y\n"]);
    expect(await cmdReclaim(["clean", ref], {}, deps({ streams: fake.streams }))).toBe(0);
    expect(out.join("")).toContain("Queued as req_");
    expect(inboxFiles()).toHaveLength(1);
  });

  it("A6. pins step ordering across steps (args -> terminal -> agent -> SEORAK_ACTIONS)", async () => {
    // Agent marker with switch on AND SEORAK_ACTIONS=0 still refuses at agent marker (step 3 before 4 & 5).
    const fake = fakeStreams(["y\n"]);
    expect(
      await cmdReclaim(
        ["clean", VALID_REF],
        {},
        deps({
          env: { HOME: sb.home, SEORAK_DIR: sb.seorak, TMPDIR: sb.tmp, CLAUDECODE: "1", SEORAK_ACTIONS: "0" },
          streams: fake.streams,
        }),
      ),
    ).toBe(1);
    expect(refusedWith()).toBe(`✘ ${AGENT_SESSION.replace("{marker}", "CLAUDECODE")}\n`);

    // Bad --ack with non-TTY streams still gives the argument refusal (step 1 before step 2).
    out = [];
    err = [];
    const nonTty = fakeStreams(["y\n"], { stdinTTY: false, stdoutTTY: false });
    expect(await cmdReclaim(["clean", VALID_REF], { ack: "nope" }, deps({ streams: nonTty.streams }))).toBe(1);
    expect(refusedWith()).toMatch(/nope/);
  });
});

describe("B. The row and its offer (shared rowOffer parity)", () => {
  it("B7. refuses every verb on any row the web would not offer, through the shared rowOffer rule", async () => {
    const protectedRec = recordAt("/fixture/alpha/protected-cache", {
      kind: "cache",
      scope: "machine",
      classification: { state: "protected", reasons: ["app_managed"], checkedAt: CHECKED_AT, fingerprint: STORED_FP },
      fix: "clean",
    });
    const unreadableGroupRec = sampleGroupRecord("bad-group-*", {
      classification: { state: "safe", reasons: ["unreferenced_temp"], checkedAt: CHECKED_AT, fingerprint: STORED_FP },
      fix: "clean",
      group: { members: 3, measuredMembers: 2, eligible: 1, eligibleBytes: 10 },
    });
    const nullFixRec = recordAt("/fixture/alpha/in-use-cache", {
      classification: { state: "needs_review", reasons: ["in_use"], checkedAt: CHECKED_AT, fingerprint: STORED_FP },
      fix: null,
    });
    const pastBoundRec = recordAt("/fixture/alpha/stale-safe", {
      // Safe classification past its freshness bound is served as needs_review unverified with fix: null.
      classification: { state: "safe", reasons: ["restores_from_lockfile"], checkedAt: OLD_CHECKED_AT, fingerprint: STORED_FP },
      fix: "clean",
    });
    const rows = seed(protectedRec, unreadableGroupRec, nullFixRec, pastBoundRec);
    const unreadableRef = rows.get(unreadableGroupRec.resourceId)!.resourceRef;
    const unreadableServed = {
      ...rows.get(unreadableGroupRec.resourceId)!,
      group: { members: 3 },
    } as unknown as ResourceRow;
    queryHooks.mapRow = (row) => (row.resourceRef === unreadableRef ? unreadableServed : row);
    const targets = [
      ["protected", rows.get(protectedRec.resourceId)!],
      ["unreadable group", unreadableServed],
      ["fix: null", rows.get(nullFixRec.resourceId)!],
      ["safe past bound", rows.get(pastBoundRec.resourceId)!],
    ] as const;

    expect(readGroup(unreadableServed)).toBe("unreadable");
    expect(rows.get(pastBoundRec.resourceId)!).toMatchObject({ state: "needs_review", reasons: ["unverified"], fix: null });

    const ledgerBefore = readFileSync(resourcesDatabasePath(sb.seorak));
    for (const [label, servedRow] of targets) {
      expect(rowOffer(servedRow).fix, label).toBeNull();
      for (const verb of Object.keys(VERB_ACTIONS)) {
        out = [];
        err = [];
        const fake = fakeStreams(["y\n"]);
        expect(await cmdReclaim([verb, servedRow.resourceRef], {}, deps({ streams: fake.streams })), `${label} ${verb}`).toBe(1);
        expect(refusedWith(), `${label} ${verb}`).toBe(`✘ ${QUEUE_REFUSED_WORDS.not_offered}\n`);
        expect(fake.readCount()).toBe(0);
      }
    }
    expect(inboxFiles()).toEqual([]);
    expect(existsSync(actionsDirectory(sb.seorak))).toBe(false);
    expect(readFileSync(resourcesDatabasePath(sb.seorak)).equals(ledgerBefore)).toBe(true);

    // Pin that reclaim-cli.ts reads the shared rowOffer from @seorak/types rather than duplicating the rule.
    const cliSource = readFileSync(new URL("../src/reclaim-cli.ts", import.meta.url), "utf8");
    expect(cliSource).toMatch(/import\s*\{[^}]*\browOffer\b[^}]*\}\s*from\s*"@seorak\/types"/s);
    expect(cliSource).toContain("rowOffer(row)");
  });

  it("B8. lets each verb queue only its own fix, naming what the row does offer, and has no stop verb", async () => {
    const cleanRec = recordAt("/fixture/alpha/node_modules", { fix: "clean" });
    const wtRec = recordAt("/fixture/alpha/.claude/worktrees/old", {
      kind: "worktree",
      classification: { state: "safe", reasons: ["recreatable_worktree"], checkedAt: CHECKED_AT, fingerprint: STORED_FP },
      fix: "remove_worktree",
    });
    const trashRec = recordAt("/fixture/alpha/.codex/worktrees/dirty", {
      kind: "worktree",
      classification: { state: "needs_review", reasons: ["unmerged"], checkedAt: CHECKED_AT, fingerprint: STORED_FP },
      fix: "trash",
    });
    const rows = seed(cleanRec, wtRec, trashRec);

    const mismatches: Array<[string, ResourceRow, string, string]> = [
      ["trash", rows.get(cleanRec.resourceId)!, "Clean Up", "seorak reclaim clean"],
      ["clean", rows.get(wtRec.resourceId)!, "Remove Worktree", "seorak reclaim remove-worktree"],
      ["clear-lock", rows.get(trashRec.resourceId)!, "Move to Trash", "seorak reclaim trash"],
    ];
    for (const [verb, target, expectedLabel, expectedCmd] of mismatches) {
      out = [];
      err = [];
      const fake = fakeStreams(["y\n"]);
      expect(await cmdReclaim([verb, target.resourceRef], {}, deps({ streams: fake.streams }))).toBe(1);
      expect(refusedWith()).toContain(QUEUE_REFUSED_WORDS.not_offered);
      expect(refusedWith()).toContain(`It offers ${expectedLabel}`);
      expect(refusedWith()).toContain(expectedCmd);
      expect(fake.readCount()).toBe(0);
    }

    // No stop verb.
    out = [];
    err = [];
    expect(await cmdReclaim(["stop", VALID_REF], {}, deps({ streams: fakeStreams(["y\n"]).streams }))).toBe(1);
    expect(refusedWith()).toContain("unknown reclaim command: stop");
    expect(VERB_ACTIONS).toEqual({
      clean: "clean",
      trash: "trash",
      "remove-worktree": "remove_worktree",
      "clear-lock": "clear_lock",
    });
  });

  it("B9. refuses an unknown ref with unknown_ref words and writes no inbox file", async () => {
    seed(recordAt("/fixture/alpha/node_modules"));
    const fake = fakeStreams(["y\n"]);
    expect(await cmdReclaim(["clean", VALID_REF], {}, deps({ streams: fake.streams }))).toBe(1);
    expect(refusedWith()).toBe(`✘ ${QUEUE_REFUSED_WORDS.unknown_ref}\n`);
    expect(fake.readCount()).toBe(0);
    expect(inboxFiles()).toEqual([]);
  });

  it("B10. refuses a pending row before prompting, printing the queued req_ ref and exiting 1", async () => {
    const rec = recordAt("/fixture/alpha/node_modules");
    const rows = seed(rec);
    const served = rows.get(rec.resourceId)!;
    const reqRef = `req_${"1".repeat(32)}`;
    const pendingFile: ActionRequestFile = {
      version: 1,
      requestRef: reqRef,
      queuedAt: new Date(NOW.getTime() - 1_000).toISOString(),
      expiresAt: new Date(NOW.getTime() - 1_000 + RESOURCE_ACTION_LIMITS.requestLifetimeMs).toISOString(),
      source: "terminal",
      action: "clean",
      resourceRef: served.resourceRef,
      resourceId: rec.resourceId,
      fingerprint: served.fingerprint,
      acknowledged: [],
    };
    writeActionRequest(sb.seorak, pendingFile);

    const fake = fakeStreams(["y\n"]);
    expect(await cmdReclaim(["clean", served.resourceRef], {}, deps({ streams: fake.streams }))).toBe(1);
    expect(refusedWith()).toContain(QUEUE_REFUSED_WORDS.already_pending);
    expect(refusedWith()).toContain(reqRef);
    expect(fake.readCount()).toBe(0);
    expect(inboxFiles()).toEqual([`${reqRef}.json`]);
  });
});

describe("C. Acknowledgement and confirm", () => {
  it("C11. requires exact --ack set on a needs-review row, listing owed reasons in row order without reading stdin", async () => {
    const reviewRec = recordAt("/fixture/alpha/.codex/worktrees/dirty", {
      kind: "worktree",
      classification: { state: "needs_review", reasons: ["unmerged", "dirty"], checkedAt: CHECKED_AT, fingerprint: STORED_FP },
      fix: "trash",
    });
    const safeRec = recordAt("/fixture/alpha/node_modules");
    const rows = seed(reviewRec, safeRec);
    const reviewRow = rows.get(reviewRec.resourceId)!;
    const safeRow = rows.get(safeRec.resourceId)!;

    for (const flags of [{}, { ack: "unmerged" }, { ack: "unmerged,dirty,synced" }] as Array<Record<string, string>>) {
      out = [];
      err = [];
      const fake = fakeStreams(["y\n"]);
      expect(await cmdReclaim(["trash", reviewRow.resourceRef], flags, deps({ streams: fake.streams })), JSON.stringify(flags)).toBe(1);
      expect(refusedWith()).toBe(
        `✘ ${QUEUE_REFUSED_WORDS.unacknowledged}\n  ${REASON_WORDS.unmerged} (--ack unmerged)\n  ${REASON_WORDS.dirty} (--ack dirty)\n`,
      );
      expect(fake.readCount()).toBe(0);
      expect(inboxFiles()).toEqual([]);
    }

    // A safe row rejects stray --ack reasons before prompting with its own plain message (L1).
    out = [];
    err = [];
    const safeFake = fakeStreams(["y\n"]);
    expect(await cmdReclaim(["clean", safeRow.resourceRef], { ack: "unmerged" }, deps({ streams: safeFake.streams }))).toBe(1);
    expect(refusedWith()).toBe(`✘ ${ACK_NOT_NEEDED}\n`);
    expect(safeFake.readCount()).toBe(0);
    expect(inboxFiles()).toEqual([]);
  });

  it("C12. refuses a needs-review row carrying no needs-review reasons as not_offered before prompting", async () => {
    const bareRec = recordAt("/fixture/alpha/.codex/worktrees/bare", {
      kind: "worktree",
      classification: { state: "needs_review", reasons: ["source"], checkedAt: CHECKED_AT, fingerprint: STORED_FP },
      fix: "trash",
    });
    const rows = seed(bareRec);
    const bareRow = rows.get(bareRec.resourceId)!;
    const fake = fakeStreams(["y\n"]);
    expect(await cmdReclaim(["trash", bareRow.resourceRef], {}, deps({ streams: fake.streams }))).toBe(1);
    expect(refusedWith()).toBe(`✘ ${QUEUE_REFUSED_WORDS.not_offered}\n`);
    expect(fake.readCount()).toBe(0);
    expect(inboxFiles()).toEqual([]);
  });

  it("C13. confirms every safe row using the shared planRow format, accepting only exact y/Y/yes/YES", async () => {
    const rec = recordAt("/fixture/alpha/node_modules");
    const rows = seed(rec);
    const served = rows.get(rec.resourceId)!;

    // Capture the exact row lines from `plan` to prove the confirm prints the same shared planRow output.
    expect(await cmdReclaim(["plan"], {}, deps())).toBe(0);
    const planLines = printed().split("\n").slice(2, -1).join("\n");

    for (const declined of [["n\n"], ["\n"], ["yesterday\n"], [" y\n"], ["y \n"], ["Yes\n"], []] as const) {
      out = [];
      err = [];
      const fake = fakeStreams(declined);
      expect(await cmdReclaim(["clean", served.resourceRef], {}, deps({ streams: fake.streams })), JSON.stringify(declined)).toBe(1);
      expect(printed()).toContain(planLines);
      expect(printed()).toContain(`Queue ${fixLabel(served)} for ${served.label}? [y/N]`);
      expect(printed()).toContain(NOT_QUEUED);
      expect(refusedWith()).toBe("");
      expect(inboxFiles()).toEqual([]);
    }

    for (const accepted of [["y\n"], ["Y\n"], ["yes\n"], ["YES\n"], ["y\r\n"], ["y\r", "\n"], [`y\n${"x".repeat(128 * 1024)}`]] as const) {
      // Remove any previous inbox file between iterations so each confirms cleanly.
      rmSync(actionsDirectory(sb.seorak), { recursive: true, force: true });
      out = [];
      err = [];
      const fake = fakeStreams(accepted);
      expect(await cmdReclaim(["clean", served.resourceRef], {}, deps({ streams: fake.streams })), JSON.stringify(accepted.map((s) => s.slice(0, 12)))).toBe(0);
      expect(inboxFiles()).toHaveLength(1);
    }

    // Oversized single line (> 64 KiB) is bounded in readAnswerLine and declined without queueing (S3).
    rmSync(actionsDirectory(sb.seorak), { recursive: true, force: true });
    out = [];
    err = [];
    const bigChunks = ["a".repeat(64 * 1024), "a".repeat(64 * 1024), "a".repeat(64 * 1024), "a".repeat(64 * 1024), "\n"];
    expect(await readAnswerLine(fakeStreams(bigChunks).streams.stdin)).toBe("");
    expect(await readAnswerLine(fakeStreams(bigChunks.slice(0, 4)).streams.stdin)).toBe("");
    expect(await readAnswerLine(fakeStreams([]).streams.stdin)).toBeNull();
    expect(await readAnswerLine(fakeStreams(["y\r", "\n"]).streams.stdin)).toBe("y");
    expect(await readAnswerLine(fakeStreams([`y\n${"x".repeat(128 * 1024)}`]).streams.stdin)).toBe("y");
    const bigFake = fakeStreams(bigChunks);
    expect(await cmdReclaim(["clean", served.resourceRef], {}, deps({ streams: bigFake.streams }))).toBe(1);
    expect(printed()).toContain(NOT_QUEUED);
    expect(refusedWith()).toBe("");
    expect(inboxFiles()).toEqual([]);
  });

  it("C14. prints ACTION_EFFECT, CONFIRM_WORDS, and acknowledged reasons on a needs-review confirm", async () => {
    const rec = recordAt("/fixture/alpha/.codex/worktrees/dirty", {
      kind: "worktree",
      classification: { state: "needs_review", reasons: ["unmerged", "dirty"], checkedAt: CHECKED_AT, fingerprint: STORED_FP },
      fix: "trash",
    });
    const rows = seed(rec);
    const served = rows.get(rec.resourceId)!;

    const fake = fakeStreams(["n\n"]);
    expect(await cmdReclaim(["trash", served.resourceRef], { ack: "dirty,unmerged" }, deps({ streams: fake.streams }))).toBe(1);
    const text = printed();
    expect(text).toContain(ACTION_EFFECT.trash);
    expect(text).toContain(CONFIRM_WORDS.trash);
    expect(text).toContain(`You acknowledged: ${REASON_WORDS.unmerged}; ${REASON_WORDS.dirty}.`);
    expect(text).toContain(`Queue Move to Trash for ${served.label}? [y/N]`);
    expect(text.indexOf(ACTION_EFFECT.trash)).toBeLessThan(text.indexOf(CONFIRM_WORDS.trash));
    expect(text.indexOf(CONFIRM_WORDS.trash)).toBeLessThan(text.indexOf("You acknowledged:"));
    expect(text.indexOf("You acknowledged:")).toBeLessThan(text.indexOf("Queue Move to Trash"));
  });

  it("C15. names the tool and prints FIX_VIA_EFFECT.tool_prune on a tool-prune clean", async () => {
    const uv = recordAt("/fixture/home/.cache/uv", {
      kind: "cache",
      tool: "uv",
      scope: "machine",
      repoId: null,
      repoLabel: null,
      ruleId: "S6",
      pattern: "~/.cache/uv",
      label: "uv cache",
      classification: { state: "safe", reasons: ["refetches_from_registry"], checkedAt: CHECKED_AT, fingerprint: STORED_FP },
      fix: "clean",
    });
    const rows = seed(uv);
    const served = rows.get(uv.resourceId)!;
    expect(served.fixVia).toBe("tool_prune");

    const fake = fakeStreams(["n\n"]);
    expect(await cmdReclaim(["clean", served.resourceRef], {}, deps({ streams: fake.streams }))).toBe(1);
    expect(printed()).toContain(FIX_VIA_EFFECT.tool_prune);
    expect(printed()).toContain(`Queue Prune with uv for ${served.label}? [y/N]`);
  });
});

describe("D. Through the real queue", () => {
  it("D16. writes one 0600 terminal inbox file with served fingerprint on safe confirm, and plan shows Queued", async () => {
    const rec = recordAt("/fixture/alpha/node_modules");
    const rows = seed(rec);
    const served = rows.get(rec.resourceId)!;

    const fake = fakeStreams(["y\n"]);
    expect(await cmdReclaim(["clean", served.resourceRef], {}, deps({ streams: fake.streams }))).toBe(0);
    const files = inboxFiles();
    expect(files).toHaveLength(1);
    const filePath = join(actionInboxDirectory(sb.seorak), files[0]!);
    expect(lstatSync(filePath).mode & 0o777).toBe(0o600);
    const written = JSON.parse(readFileSync(filePath, "utf8")) as ActionRequestFile;
    expect(written).toMatchObject({
      version: 1,
      source: "terminal",
      action: "clean",
      resourceRef: served.resourceRef,
      resourceId: rec.resourceId,
      fingerprint: served.fingerprint,
      acknowledged: [],
    });
    expect(printed()).toContain(QUEUED.replace("{requestRef}", written.requestRef).replace("{expiresAt}", written.expiresAt));
    expect(refusedWith()).toBe("");

    // `seorak reclaim plan` afterwards shows the queued request on that row.
    out = [];
    expect(await cmdReclaim(["plan"], {}, deps())).toBe(0);
    expect(printed()).toContain(`Queued as ${written.requestRef}`);
  });

  it("D17. queues a needs-review row with --ack in any order, storing acknowledged in row order, and supports all four verbs", async () => {
    const trashRec = recordAt("/fixture/alpha/.codex/worktrees/dirty", {
      kind: "worktree",
      classification: { state: "needs_review", reasons: ["unmerged", "dirty"], checkedAt: CHECKED_AT, fingerprint: STORED_FP },
      fix: "trash",
    });
    const wtRec = recordAt("/fixture/alpha/.claude/worktrees/clean-wt", {
      kind: "worktree",
      classification: { state: "safe", reasons: ["recreatable_worktree"], checkedAt: CHECKED_AT, fingerprint: STORED_FP },
      fix: "remove_worktree",
    });
    const lockRec = recordAt("/fixture/alpha/.claude/worktrees/locked", {
      kind: "worktree",
      classification: { state: "needs_review", reasons: ["stale_lock"], checkedAt: CHECKED_AT, fingerprint: STORED_FP },
      fix: "clear_lock",
    });
    const rows = seed(trashRec, wtRec, lockRec);

    const trashRow = rows.get(trashRec.resourceId)!;
    expect(
      await cmdReclaim(["trash", trashRow.resourceRef], { ack: "dirty,unmerged" }, deps({ streams: fakeStreams(["yes\n"]).streams })),
    ).toBe(0);
    const wtRow = rows.get(wtRec.resourceId)!;
    expect(
      await cmdReclaim(["remove-worktree", wtRow.resourceRef], {}, deps({ streams: fakeStreams(["y\n"]).streams })),
    ).toBe(0);
    const lockRow = rows.get(lockRec.resourceId)!;
    expect(
      await cmdReclaim(["clear-lock", lockRow.resourceRef], { ack: "stale_lock" }, deps({ streams: fakeStreams(["Y\n"]).streams })),
    ).toBe(0);

    const written = inboxFiles().map((name) => JSON.parse(readFileSync(join(actionInboxDirectory(sb.seorak), name), "utf8")) as ActionRequestFile);
    expect(written).toHaveLength(3);
    expect(written.find((w) => w.action === "trash")).toMatchObject({ source: "terminal", acknowledged: ["unmerged", "dirty"] });
    expect(written.find((w) => w.action === "remove_worktree")).toMatchObject({ source: "terminal", acknowledged: [] });
    expect(written.find((w) => w.action === "clear_lock")).toMatchObject({ source: "terminal", acknowledged: ["stale_lock"] });
  });

  it("D18. passes the pre-prompt fingerprint so a row that changes during the prompt refuses with stale_fingerprint", async () => {
    const rec = recordAt("/fixture/alpha/node_modules");
    const rows = seed(rec);
    const served = rows.get(rec.resourceId)!;

    // Mutate the ledger while the person is deciding at the prompt: both the pre-prompt fingerprint
    // and refusal of any post-prompt re-read are proven here.
    let mutated = false;
    const stdinDuringPrompt = new Readable({
      read() {
        if (!mutated) {
          mutated = true;
          withLedger((store) => {
            store.upsertResource({
              ...rec,
              classification: { ...rec.classification, fingerprint: CHANGED_FP },
            });
          });
          this.push("y\n");
        } else {
          this.push(null);
        }
      },
    }) as Readable & { isTTY?: boolean };
    stdinDuringPrompt.isTTY = true;
    const streams = { stdin: stdinDuringPrompt, stdout: { isTTY: true } };

    expect(await cmdReclaim(["clean", served.resourceRef], {}, deps({ streams }))).toBe(1);
    expect(refusedWith()).toBe(`✘ ${QUEUE_REFUSED_WORDS.stale_fingerprint}\n`);
    expect(inboxFiles()).toEqual([]);

    // Paired control: when nothing mutates in between, the same fingerprint queues.
    out = [];
    err = [];
    const freshServed = firstPartyResources(new URL("http://plane/resources"), { directory: sb.seorak, now: NOW })!.resources[0]!;
    expect(freshServed.fingerprint).toBe(servedResourceFingerprintFor(readOrCreateSalt(sb.seorak), CHANGED_FP));
    expect(await cmdReclaim(["clean", freshServed.resourceRef], {}, deps({ streams: fakeStreams(["y\n"]).streams }))).toBe(0);
    expect(inboxFiles()).toHaveLength(1);
  });

  it("D19. says each other queue refusal in its own words and exits 1 (inbox_full, inbox_unavailable, ledger_unavailable)", async () => {
    const rec = recordAt("/fixture/alpha/node_modules");
    const rows = seed(rec);
    const served = rows.get(rec.resourceId)!;

    // inbox_full: fill inbox to cap with unrelated request files.
    mkdirSync(actionInboxDirectory(sb.seorak), { recursive: true, mode: 0o700 });
    for (let i = 0; i < RESOURCE_ACTION_LIMITS.inboxRequestFilesMax; i += 1) {
      writeFileSync(join(actionInboxDirectory(sb.seorak), `req_${i.toString(16).padStart(32, "0")}.json`), "{}\n", { mode: 0o600 });
    }
    expect(await cmdReclaim(["clean", served.resourceRef], {}, deps({ streams: fakeStreams(["y\n"]).streams }))).toBe(1);
    expect(refusedWith()).toBe(`✘ ${QUEUE_REFUSED_WORDS.inbox_full}\n`);

    // inbox_unavailable: a plain file where the inbox folder goes.
    rmSync(actionsDirectory(sb.seorak), { recursive: true, force: true });
    mkdirSync(actionsDirectory(sb.seorak), { recursive: true, mode: 0o700 });
    writeFileSync(actionInboxDirectory(sb.seorak), "not a folder", { mode: 0o600 });
    out = [];
    err = [];
    expect(await cmdReclaim(["clean", served.resourceRef], {}, deps({ streams: fakeStreams(["y\n"]).streams }))).toBe(1);
    expect(refusedWith()).toBe(`✘ ${QUEUE_REFUSED_WORDS.inbox_unavailable}\n`);

    // ledger_unavailable: remove the ledger between read and queue via the seam.
    rmSync(actionsDirectory(sb.seorak), { recursive: true, force: true });
    out = [];
    err = [];
    const removeLedgerThenQueue: typeof queueResourceActionRequest = (request, options) => {
      rmSync(resourcesDatabasePath(sb.seorak), { force: true });
      return queueResourceActionRequest(request, options);
    };
    expect(
      await cmdReclaim(["clean", served.resourceRef], {}, deps({ streams: fakeStreams(["y\n"]).streams, queue: removeLedgerThenQueue })),
    ).toBe(1);
    expect(refusedWith()).toBe(`✘ ${QUEUE_REFUSED_WORDS.ledger_unavailable}\n`);

    // actions_disabled: step 8 forwards deps.env (ignoring ambient process.env.SEORAK_ACTIONS=0) and prints QUEUE_REFUSED_WORDS.actions_disabled when refused.
    withLedger((store) => {
      store.writeState("pass", { completedAt: CHECKED_AT }, CHECKED_AT);
      store.upsertResource(rec);
    });
    out = [];
    err = [];
    const disabledQueue: typeof queueResourceActionRequest = () => {
      throw new ResourceActionRefused("actions_disabled", "SEORAK_ACTIONS=0");
    };
    expect(
      await cmdReclaim(["clean", served.resourceRef], {}, deps({ streams: fakeStreams(["y\n"]).streams, queue: disabledQueue })),
    ).toBe(1);
    expect(refusedWith()).toBe("✘ Actions are turned off in this shell's environment, so nothing was queued.\n");

    vi.stubEnv("SEORAK_ACTIONS", "0");
    out = [];
    err = [];
    expect(await cmdReclaim(["clean", served.resourceRef], {}, deps({ streams: fakeStreams(["y\n"]).streams }))).toBe(0);
    expect(err).toEqual([]);
  });

  it("D20. finds and queues a row beyond the first 100-row page (IM01)", async () => {
    const records: ResourceRecord[] = [];
    for (let i = 0; i < 105; i += 1) {
      records.push(
        recordAt(`/fixture/alpha/pkg-${i.toString().padStart(3, "0")}/node_modules`, {
          bytes: {
            apparent: 2_000 + i,
            private: 10_000 - i,
            basis: "apfs_private",
            measuredAt: CHECKED_AT,
            topMtimeMs: 1,
          },
        }),
      );
    }
    withLedger((store) => {
      store.writeState("pass", { completedAt: CHECKED_AT }, CHECKED_AT);
      for (const rec of records) store.upsertResource(rec);
    });
    const page1 = firstPartyResources(new URL("http://plane/resources?limit=100"), { directory: sb.seorak, now: NOW })!;
    expect(page1.resources).toHaveLength(100);
    expect(page1.nextCursor).not.toBeNull();
    const page1Refs = new Set(page1.resources.map((row) => row.resourceRef));
    const salt = readOrCreateSalt(sb.seorak);
    const page2Rec = records.find((rec) => !page1Refs.has(resourceRefFor(salt, rec.resourceId)))!;
    const page2Ref = resourceRefFor(salt, page2Rec.resourceId);

    expect(await cmdReclaim(["clean", page2Ref], {}, deps({ streams: fakeStreams(["y\n"]).streams }))).toBe(0);
    expect(inboxFiles()).toHaveLength(1);
    const written = JSON.parse(readFileSync(join(actionInboxDirectory(sb.seorak), inboxFiles()[0]!), "utf8")) as ActionRequestFile;
    expect(written).toMatchObject({ source: "terminal", action: "clean", resourceRef: page2Ref, resourceId: page2Rec.resourceId });
  });

  it("D21. prints the queued ref on a post-prompt already_pending race (IM08)", async () => {
    const rec = recordAt("/fixture/alpha/node_modules");
    const rows = seed(rec);
    const served = rows.get(rec.resourceId)!;
    const concurrentRef = `req_${"9".repeat(32)}`;
    let raced = false;
    const stdinRacing = new Readable({
      read() {
        if (!raced) {
          raced = true;
          writeActionRequest(sb.seorak, {
            version: 1,
            requestRef: concurrentRef,
            queuedAt: new Date(NOW.getTime() - 1_000).toISOString(),
            expiresAt: new Date(NOW.getTime() - 1_000 + RESOURCE_ACTION_LIMITS.requestLifetimeMs).toISOString(),
            source: "http",
            action: "clean",
            resourceRef: served.resourceRef,
            resourceId: rec.resourceId,
            fingerprint: served.fingerprint,
            acknowledged: [],
          });
          this.push("y\n");
        } else {
          this.push(null);
        }
      },
    }) as Readable & { isTTY?: boolean };
    stdinRacing.isTTY = true;

    expect(
      await cmdReclaim(["clean", served.resourceRef], {}, deps({ streams: { stdin: stdinRacing, stdout: { isTTY: true } } })),
    ).toBe(1);
    expect(refusedWith()).toBe(`✘ ${QUEUE_REFUSED_WORDS.already_pending}\n  Queued as ${concurrentRef}.\n`);
  });

  it("D22. refuses unreadable actions/ mode 000 with inbox_unavailable and no path leak, and creates nothing on absent SEORAK_DIR (S1, S2)", async () => {
    // S1: actions/ mode 000 never throws an uncaught EACCES or leaks the sandbox path.
    const rec = recordAt("/fixture/alpha/node_modules");
    const rows = seed(rec);
    const served = rows.get(rec.resourceId)!;
    const actionsDir = actionsDirectory(sb.seorak);
    mkdirSync(actionsDir, { recursive: true, mode: 0o700 });
    chmodSync(actionsDir, 0o000);
    try {
      expect(await cmdReclaim(["clean", served.resourceRef], {}, deps({ streams: fakeStreams(["y\n"]).streams }))).toBe(1);
      expect(refusedWith()).toBe(`✘ ${QUEUE_REFUSED_WORDS.inbox_unavailable}\n`);
      expect(refusedWith()).not.toContain(sb.root);
      expect(refusedWith()).not.toContain(sb.seorak);
    } finally {
      chmodSync(actionsDir, 0o700);
    }
    expect(inboxFiles()).toEqual([]);

    // S2: absent SEORAK_DIR refuses ledger_unavailable and creates neither directory nor repo-salt.
    out = [];
    err = [];
    forgetKeptSaltsForTests();
    const absentDir = join(sb.root, "brand-new-seorak");
    expect(existsSync(absentDir)).toBe(false);
    expect(
      await cmdReclaim(
        ["clean", VALID_REF],
        {},
        deps({ env: { HOME: sb.home, SEORAK_DIR: absentDir, TMPDIR: sb.tmp }, streams: fakeStreams(["y\n"]).streams }),
      ),
    ).toBe(1);
    expect(refusedWith()).toBe(`✘ ${QUEUE_REFUSED_WORDS.ledger_unavailable}\n`);
    expect(existsSync(absentDir)).toBe(false);
  });
});

describe("F. Real entry point (runCli) and ADR 011 8d line", () => {
  it("F23. refuses non-TTY runs through runCli (reading isTTY only for that check) and refuses inside the collector LaunchAgent", async () => {
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      out.push(String(chunk));
      return true;
    });
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      err.push(String(chunk));
      return true;
    });
    let reads = 0;
    for (const stream of [process.stdin, process.stdout]) {
      const own = Object.getOwnPropertyDescriptor(stream, "isTTY");
      Object.defineProperty(stream, "isTTY", {
        configurable: true,
        get() {
          reads += 1;
          return false;
        },
      });
      onTestFinished(() => {
        if (own === undefined) delete (stream as { isTTY?: boolean }).isTTY;
        else Object.defineProperty(stream, "isTTY", own);
      });
    }

    const before = snapshot(sb.seorak);
    // Clear any inherited agent markers so runCli hits the terminal check cleanly.
    vi.stubEnv("CLAUDECODE", undefined);
    vi.stubEnv("AI_AGENT", undefined);
    vi.stubEnv("GEMINI_CLI", undefined);
    vi.stubEnv("XPC_SERVICE_NAME", "");
    expect(await runCli(["reclaim", "clean", VALID_REF])).toBe(1);
    expect(refusedWith()).toBe(`✘ ${NOT_A_TERMINAL}\n`);
    expect(reads).toBe(1);
    expect(out).toEqual([]);
    expect(snapshot(sb.seorak)).toEqual(before);

    // With XPC_SERVICE_NAME set to the LaunchAgent label, refused as `run` is, without reading isTTY.
    reads = 0;
    err = [];
    vi.stubEnv("XPC_SERVICE_NAME", LAUNCHD_LABEL);
    expect(await runCli(["reclaim", "clean", VALID_REF])).toBe(1);
    expect(refusedWith()).toBe(`✘ ${REFUSED_WORDS.daemon}\n`);
    expect(reads).toBe(0);
    expect(snapshot(sb.seorak)).toEqual(before);
  });

  it("F25. documents the four built queueing verbs with comma-separated --ack in ADR 011 section 8d", () => {
    const adr = readFileSync(new URL("../../../docs/adr/011-machine-footprint-ownership-and-approved-reclaim.md", import.meta.url), "utf8");
    expect(adr).toContain("seorak reclaim clean|trash|remove-worktree|clear-lock <rsc_...> [--ack <reason>,...]");
    expect(adr).not.toContain("seorak reclaim clean|trash|stop|remove-worktree");
  });
});
