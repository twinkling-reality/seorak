/**
 * A hosted deletion ends the hash chain of every installation of the owner, and the cell
 * asks for a fresh baseline only until the first of them answers.
 */
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CompactSyncBatch, SessionEvent } from "@seorak/types";
import { afterEach, describe, expect, it } from "vitest";
import { drainManagedCompactSync } from "../src/compact-sync.ts";
import { appendLocalEvent } from "../src/local-store.ts";
import { applyLocalRebaseline, dropPendingCompactSync, readLocalManagedSyncState } from "../src/local-sync-store.ts";
import { noteGivenUpBatch, signedInToAnotherHome, syncsWithAnotherHome } from "../src/compact-sync/status.ts";
import { managedSyncHomePath } from "../src/paths.ts";
import { managedCellAnswer } from "./support/managed-cell.ts";

const temporary: string[] = [];
afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
});

const NOW = Date.parse("2026-12-09T12:00:00.000Z");
const HOUR = 60 * 60_000;

/** An owner cell that keeps a chain and the hours of each installation, and can lose both. */
function cell(owner = "owner-1") {
  const chains = new Map<string, CompactSyncBatch[]>();
  const hours = new Map<string, { revision: number; toolCalls: number }>();
  const posts: string[] = [];
  let epoch = 0;
  let acknowledged = 0;
  let first: string | null = null;
  let loseAnswer = false;
  let loseReceipt = false;
  let unavailable = false;
  let before: string | null = null;
  let broken = false;
  let requests = 0;
  let tellsChains = true;
  let refuse = false;
  const status = (nowMs: number) => ({
    schemaVersion: 1,
    descriptor: {
      protocolVersion: 1,
      authority: "remote",
      operator: "seorak-managed",
      surfaces: ["live", "overview", "sessions"],
      credentialRequired: true,
    },
    coverage: {
      schemaVersion: 1,
      state: "backfilling",
      synchronizedThrough: null,
      pendingFrom: null,
      backlog: null,
      lastAcceptedAt: null,
      lastAttemptAt: null,
      lastError: null,
      managedCopyComplete: false,
      observedAt: new Date(nowMs).toISOString(),
    },
    lifecycle: null,
    rebaseline: {
      schemaVersion: 1,
      required: epoch > acknowledged,
      baselineEpoch: epoch,
      reason: epoch > acknowledged ? "hosted-copy-deleted" : null,
      managedCopyEmptySince: null,
      issuedAt: new Date(NOW).toISOString(),
    },
  });
  let clock = NOW;
  const fetchImpl = (nowMs: number): typeof fetch => {
    clock = nowMs;
    return answerTo;
  };
  // One function for every drain, as in the daemon, so what was served is remembered.
  const answerTo: typeof fetch = async (url, init) => {
      const nowMs = clock;
      const path = new URL(String(url)).pathname;
      requests += 1;
      if (requests > 100) throw new Error("the drain does not end");
      if (broken && path === "/sync/v1/data-plane") acknowledged = epoch += 1;
      const json = (value: unknown, code = 200) => new Response(JSON.stringify(value), { status: code });
      if (path === "/sync/v1/data-plane") {
        if (!unavailable) return json(status(nowMs));
        unavailable = false;
        return json({}, 503);
      }
      if (path === "/sync/v1/rebaseline") {
        if (loseAnswer) {
          loseAnswer = false;
          throw new Error("connection lost");
        }
        const answer = JSON.parse(String(init?.body));
        if (before !== null) {
          acknowledged = epoch;
          first = before;
          before = null;
        }
        // Whoever answers ends its own chain, but the first one only once.
        if (answer.baselineEpoch === epoch && !(acknowledged === epoch && first === answer.installationId)) {
          chains.delete(answer.installationId);
        }
        if (acknowledged < answer.baselineEpoch) {
          acknowledged = answer.baselineEpoch;
          first = answer.installationId;
        }
        return json({ ok: true });
      }
      if (tellsChains && path.startsWith("/sync/v1/chains/")) {
        const asked = new URL(String(url)).searchParams.get("sequence");
        const newest = chains.get(path.split("/").at(-1)!)?.at(asked === null ? -1 : Number(asked) - 1);
        return json({ receipt: newest === undefined ? null : managedCellAnswer("/sync/v1/batches", "POST", JSON.stringify(newest), Date.parse(newest.createdAt), []) });
      }
      const sent: CompactSyncBatch[] = [];
      const answer = managedCellAnswer(path, init?.method, String(init?.body), nowMs, sent);
      const batch = sent[0];
      if (batch !== undefined) {
        const chain = chains.get(batch.installationId) ?? [];
        const follows =
          !broken &&
          !refuse &&
          batch.sequence === chain.length + 1 &&
          batch.previousBatchSha256 === (chain.at(-1)?.batchSha256 ?? null);
        posts.push(`${batch.installationId}:${batch.sequence}${follows ? "" : " refused"}`);
        refuse = false;
        if (!follows) {
          return json({ error: "compact sync rejected", code: "sequence_conflict" }, 409);
        }
        chains.set(batch.installationId, [...chain, batch]);
        for (const { hour, revision, toolCalls } of batch.hours) {
          const name = `${batch.installationId} ${hour.slice(11, 13)}`;
          if (revision >= (hours.get(name)?.revision ?? 0)) hours.set(name, { revision, toolCalls });
        }
        if (loseReceipt) {
          loseReceipt = false;
          throw new Error("connection lost");
        }
      }
      if (path === "/entitlements") return json({ ...(answer as object), subject: { kind: "personal", id: owner } });
      return json(answer, answer === null ? 404 : 200);
  };
  return {
    fetchImpl,
    posts,
    /** The newest baseline that an installation has answered. */
    answered: () => acknowledged,
    hours: () => Object.fromEntries([...hours].map(([name, { toolCalls }]) => [name, toolCalls]).sort()),
    loseNextAnswer: () => {
      loseAnswer = true;
    },
    loseNextBatchAnswer: () => {
      loseReceipt = true;
    },
    answerFirst: (installationId: string) => {
      before = installationId;
    },
    /** From now on it refuses every batch and names a higher epoch each time it is asked. */
    breakDown: () => {
      broken = true;
      requests = 0;
    },
    requests: () => requests,
    /** A cell from before the question about the chain of an installation. */
    tellNoChains: () => {
      tellsChains = false;
    },
    refuseNextBatch: () => {
      refuse = true;
    },
    batches: (installationId: string) => chains.get(installationId) ?? [],
    /** The database of the cell as it was after `batches` batches of this installation. */
    restore: (installationId: string, batches: number, served: number, chain = chains.get(installationId) ?? []) => {
      chains.set(installationId, chain.slice(0, batches));
      hours.clear();
      acknowledged = epoch = served;
    },
    failNextStatus: () => {
      unavailable = true;
    },
    /** A baseline that another installation has answered, and that left this chain whole. */
    raiseOnly: () => {
      acknowledged = epoch += 1;
    },
    deleteHostedCopy: () => {
      chains.clear();
      hours.clear();
      epoch += 1;
    },
  };
}

function computer(name: string, home: ReturnType<typeof cell>, copy?: string, prefix = name) {
  const directory = copy ?? mkdtempSync(join(tmpdir(), "seorak-second-installation-"));
  temporary.push(directory);
  let events = 0;
  return {
    directory,
    work(at: string, calls = 1, ends = false, session = at) {
      const event = (kind: string, more: object) =>
        appendLocalEvent(
          { kind, eventId: `${prefix}-${(events += 1)}`, sessionId: `${prefix}-${session}`, at, ...more } as SessionEvent,
          directory,
          NOW,
        );
      if (session === at) event("session.start", { repoId: "a".repeat(64), repoLabel: "atlas", agent: "codex", agentVersion: "1" });
      for (let call = 0; call < calls; call += 1) event("tool.call", { toolName: "Bash", errored: false, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 });
      if (ends) event("session.end", { reason: "clear" });
    },
    async sync(nowMs: number, at = home, workerUrl = "https://worker.test") {
      const drained = await drainManagedCompactSync({
        workerUrl,
        installationId: name,
        directory,
        nowMs,
        fetchImpl: at.fetchImpl(nowMs),
      });
      if (drained.kind !== "handled") throw new Error("expected the managed route");
      return drained.result.blocked;
    },
    state: () => readLocalManagedSyncState(directory),
  };
}

it("sends the history of both installations again after a hosted deletion", async () => {
  const home = cell();
  const [one, two] = [computer("one", home), computer("two", home)];
  one.work("2026-12-09T08:10:00.000Z");
  two.work("2026-12-09T09:10:00.000Z");
  for (const each of [one, two]) expect(await each.sync(NOW)).toBe(false);
  const before = home.hours();
  expect(before).toEqual({ "one 08": 1, "two 09": 1 });

  home.deleteHostedCopy();
  expect(await one.sync(NOW + HOUR)).toBe(false);
  two.work("2026-12-09T10:10:00.000Z");
  expect(await two.sync(NOW + HOUR)).toBe(false);
  expect(home.hours()).toEqual({ ...before, "two 10": 1 });
  expect(two.state()).toMatchObject({ baselineEpoch: 1, lastErrorReason: null, pendingBatchJson: null });

  home.posts.length = 0;
  expect(await two.sync(NOW + 2 * HOUR)).toBe(false);
  expect(home.posts).toEqual([]);
});

it("finds out about the deletion on a computer that has nothing new to send", async () => {
  const home = cell();
  const [one, two] = [computer("one", home), computer("two", home)];
  one.work("2026-12-09T08:10:00.000Z");
  two.work("2026-12-09T09:10:00.000Z");
  for (const each of [one, two]) await each.sync(NOW);
  home.deleteHostedCopy();
  await one.sync(NOW + HOUR);
  expect(await two.sync(NOW + HOUR)).toBe(false);
  expect(home.hours()).toEqual({ "one 08": 1, "two 09": 1 });
});

it("asks the cell again when the baseline it remembers is older than the refusal", async () => {
  const home = cell();
  const [one, two] = [computer("one", home), computer("two", home)];
  one.work("2026-12-09T08:10:00.000Z");
  two.work("2026-12-09T09:10:00.000Z");
  for (const each of [one, two]) await each.sync(NOW);
  home.deleteHostedCopy();
  await one.sync(NOW + HOUR);
  two.work("2026-12-09T10:10:00.000Z");
  expect(await two.sync(NOW + 60_000)).toBe(false);
  expect(home.hours()).toEqual({ "two 09": 1, "two 10": 1, "one 08": 1 });
});

it("asks with an hour that can go out when a newer one waits for its time", async () => {
  const home = cell();
  const [one, two] = [computer("one", home), computer("two", home)];
  one.work("2026-12-09T08:10:00.000Z");
  two.work("2026-12-09T09:10:00.000Z");
  two.work("2027-03-09T09:10:00.000Z");
  for (const each of [one, two]) await each.sync(NOW);
  home.deleteHostedCopy();
  await one.sync(NOW + HOUR);
  await two.sync(NOW + HOUR);
  expect(two.state().baselineEpoch).toBe(1);
  expect(home.hours()).toMatchObject({ "two 09": 1 });
});

it("starts again after a deletion also when nothing says which home the chain is at", async () => {
  const home = cell();
  const one = computer("one", home);
  one.work("2026-12-09T08:10:00.000Z");
  await one.sync(NOW);
  // As an older build left it, which wrote down no home.
  rmSync(managedSyncHomePath(one.directory));
  home.deleteHostedCopy();
  expect(await one.sync(NOW + HOUR)).toBe(false);
  expect(home.hours()).toEqual({ "one 08": 1 });
  expect(one.state()).toMatchObject({ baselineEpoch: 1, lastErrorReason: null });
});

it("goes on with a chain that began after the deletion, and asks about it once", async () => {
  const home = cell();
  const [one, later] = [computer("one", home), computer("later", home)];
  one.work("2026-12-09T08:10:00.000Z");
  await one.sync(NOW);
  home.deleteHostedCopy();
  await one.sync(NOW + HOUR);
  later.work("2026-12-09T09:10:00.000Z");
  await later.sync(NOW + HOUR);
  expect(later.state()).toMatchObject({ nextSequence: 2, baselineEpoch: 1 });

  // As an older build left it, which did not take over the epoch.
  const { DatabaseSync } = await import("node:sqlite");
  const { localHistoryDatabasePath } = await import("../src/paths.ts");
  const database = new DatabaseSync(localHistoryDatabasePath(later.directory));
  database.exec("UPDATE local_sync_state SET baseline_epoch = 0");
  database.close();
  home.posts.length = 0;
  expect(await later.sync(NOW + 2 * HOUR)).toBe(false);
  expect(await later.sync(NOW + 3 * HOUR)).toBe(false);
  expect(home.posts).toEqual(["later:2"]);
  expect(later.state()).toMatchObject({ nextSequence: 3, baselineEpoch: 1 });
});

it("starts again when its answer to the deletion was lost and another computer answered first", async () => {
  const home = cell();
  const [one, two] = [computer("one", home), computer("two", home)];
  one.work("2026-12-09T08:10:00.000Z");
  for (const each of [one, two]) await each.sync(NOW);
  home.deleteHostedCopy();
  // The first batch of this computer goes out before it hears of the deletion.
  two.work("2026-12-09T09:10:00.000Z");
  expect(await two.sync(NOW + 60_000)).toBe(false);
  home.loseNextAnswer();
  expect(await two.sync(NOW + HOUR)).toBe(true);
  expect(two.state()).toMatchObject({ nextSequence: 1, baselineEpoch: 1 });
  expect(await one.sync(NOW + HOUR)).toBe(false);
  expect(await two.sync(NOW + 2 * HOUR)).toBe(false);
  expect(two.state()).toMatchObject({ nextSequence: 2, lastErrorReason: null });
  expect(home.hours()).toEqual({ "one 08": 1, "two 09": 1 });
});

it("answers a deletion in the next drain when its answer was lost, also when it is the only computer", async () => {
  const home = cell();
  const one = computer("one", home);
  one.work("2026-12-09T08:10:00.000Z");
  await one.sync(NOW);
  home.deleteHostedCopy();
  home.loseNextAnswer();
  expect(await one.sync(NOW + HOUR)).toBe(true);
  expect(home.answered()).toBe(0);
  expect(await one.sync(NOW + 2 * HOUR)).toBe(false);
  expect(home.answered()).toBe(1);
  expect(home.hours()).toEqual({ "one 08": 1 });
});

it("keeps the baseline it took when the cell names a lower one with a batch", async () => {
  const home = cell();
  const one = computer("one", home);
  one.work("2026-12-09T08:10:00.000Z");
  applyLocalRebaseline(2, one.directory);
  expect(await one.sync(NOW)).toBe(false);
  expect(one.state()).toMatchObject({ nextSequence: 2, baselineEpoch: 2 });
});

it("does not answer a remembered request again once the cell has taken a batch after it", async () => {
  const home = cell();
  const [one, two] = [computer("one", home), computer("two", home)];
  one.work("2026-12-09T08:10:00.000Z");
  two.work("2026-12-09T09:10:00.000Z");
  for (const each of [one, two]) await each.sync(NOW);
  home.deleteHostedCopy();
  // This computer reads the request, another one answers it first, and then its own answer arrives.
  home.answerFirst("one");
  expect(await two.sync(NOW + HOUR)).toBe(false);
  expect(two.state()).toMatchObject({ nextSequence: 2, baselineEpoch: 1 });

  two.work("2026-12-09T10:10:00.000Z");
  home.failNextStatus();
  expect(await two.sync(NOW + 2 * HOUR)).toBe(false);
  expect(home.posts.at(-1)).toBe("two:2");
});

it.each([
  ["that another computer answered already", true],
  ["that nobody answered yet", false],
])("goes on with its own home after a visit to one with a deletion %s", async (_name, answered) => {
  const [home, other] = [cell(), cell("owner-2")];
  const one = computer("one", home);
  const three = computer("three", other);
  three.work("2026-12-09T07:10:00.000Z");
  await three.sync(NOW);
  other.deleteHostedCopy();
  if (answered) await three.sync(NOW + 1_000);

  one.work("2026-12-09T08:10:00.000Z");
  await one.sync(NOW);
  one.work("2026-12-09T09:10:00.000Z");
  expect(await one.sync(NOW + 60_000, other, "https://other.test")).toBe(true);
  expect(one.state()).toMatchObject({ nextSequence: 2, baselineEpoch: 0 });
  expect(await one.sync(NOW + 120_000)).toBe(false);
  expect(home.hours()).toEqual({ "one 08": 1, "one 09": 1 });

  // The visit left nothing behind that hides a deletion at its own home.
  home.deleteHostedCopy();
  one.work("2026-12-09T10:10:00.000Z");
  expect(await one.sync(NOW + HOUR)).toBe(false);
  expect(home.hours()).toEqual({ "one 08": 1, "one 09": 1, "one 10": 1 });
});

it("takes no baseline of a home it visited while the status of its own cannot be read", async () => {
  const [home, other] = [cell(), cell("owner-2")];
  // One function for both homes, as in the daemon.
  let now = NOW;
  const net: typeof fetch = (url, init) =>
    (String(url).startsWith("https://other.test") ? other : home).fetchImpl(now)(url, init);
  const both = { ...home, fetchImpl: (nowMs: number) => ((now = nowMs), net) };
  const one = computer("one", both);
  other.deleteHostedCopy();
  other.deleteHostedCopy();
  one.work("2026-12-09T08:10:00.000Z");
  await one.sync(NOW);
  one.work("2026-12-09T09:10:00.000Z");
  expect(await one.sync(NOW + 60_000, both, "https://other.test")).toBe(true);
  home.failNextStatus();
  expect(await one.sync(NOW + 120_000, both)).toBe(false);
  expect(one.state()).toMatchObject({ nextSequence: 3, baselineEpoch: 0 });
});

it("remembers its home anew when its chain begins at another one", async () => {
  const [home, other] = [cell(), cell("owner-2")];
  const one = computer("one", home);
  one.work("2026-12-09T08:10:00.000Z");
  await one.sync(NOW);
  home.deleteHostedCopy();
  home.loseNextAnswer();
  await one.sync(NOW + HOUR);
  expect(one.state()).toMatchObject({ nextSequence: 1, baselineEpoch: 1 });

  expect(await one.sync(NOW + 2 * HOUR, other, "https://other.test")).toBe(false);
  other.deleteHostedCopy();
  other.deleteHostedCopy();
  one.work("2026-12-09T09:10:00.000Z");
  expect(await one.sync(NOW + 3 * HOUR, other, "https://other.test")).toBe(false);
  expect(other.hours()).toEqual({ "one 08": 1, "one 09": 1 });
});

it("remembers the home that goes on with its chain after another one took the same first batch", async () => {
  const [home, other] = [cell(), cell("owner-2")];
  const one = computer("one", home);
  one.work("2026-12-09T08:10:00.000Z");
  home.loseNextBatchAnswer();
  expect(await one.sync(NOW)).toBe(true);
  expect(await one.sync(NOW + 60_000, other, "https://other.test")).toBe(false);
  one.work("2026-12-09T09:10:00.000Z");
  // The grant of the other home is due again, and its own home gives a new one.
  expect(await one.sync(NOW + 7 * HOUR)).toBe(false);

  home.deleteHostedCopy();
  one.work("2026-12-09T10:10:00.000Z");
  expect(await one.sync(NOW + 8 * HOUR)).toBe(false);
  expect(home.hours()).toEqual({ "one 08": 1, "one 09": 1, "one 10": 1 });
});

it("does not trust the noted home after an older build has begun the chain anew at another one", async () => {
  const [home, other] = [cell(), cell("owner-2")];
  const one = computer("one", home);
  one.work("2026-12-09T08:10:00.000Z");
  await one.sync(NOW);
  // An older build moved to the other home at its baseline, and noted nothing.
  other.deleteHostedCopy();
  const note = readFileSync(managedSyncHomePath(one.directory), "utf8");
  applyLocalRebaseline(1, one.directory);
  await one.sync(NOW + HOUR, other, "https://other.test");
  writeFileSync(managedSyncHomePath(one.directory), note);

  other.deleteHostedCopy();
  one.work("2026-12-09T09:10:00.000Z");
  expect(await one.sync(NOW + 8 * HOUR, other, "https://other.test")).toBe(false);
  expect(other.hours()).toEqual({ "one 08": 1, "one 09": 1 });
});

it("still knows its home after a baseline that it learned from a batch", async () => {
  const [home, other] = [cell(), cell("owner-2")];
  const one = computer("one", home);
  one.work("2026-12-09T08:10:00.000Z");
  await one.sync(NOW);
  home.raiseOnly();
  one.work("2026-12-09T09:10:00.000Z");
  await one.sync(NOW + HOUR);
  expect(one.state()).toMatchObject({ nextSequence: 3, baselineEpoch: 1 });
  other.deleteHostedCopy();
  other.deleteHostedCopy();
  one.work("2026-12-09T10:10:00.000Z");
  expect(await one.sync(NOW + 8 * HOUR, other, "https://other.test")).toBe(true);
  expect(other.hours()).toEqual({});
});

it("tells at a switch of homes that the computer already syncs with another one, and changes nothing", async () => {
  const [home, other] = [cell(), cell("owner-2")];
  const one = computer("one", home);
  const connected = (at: typeof home) => ({
    directory: one.directory,
    workerUrl: "https://chosen.test",
    fetchImpl: at.fetchImpl(NOW),
  });
  expect(await signedInToAnotherHome(connected(other))).toBe(false);
  one.work("2026-12-09T08:10:00.000Z");
  await one.sync(NOW);
  const before = one.state();
  expect(await signedInToAnotherHome(connected(home))).toBe(false);
  expect(await signedInToAnotherHome(connected(other))).toBe(true);
  // An answer that names no home proves nothing.
  const silent = { ...connected(other), fetchImpl: (async () => new Response(null, { status: 503 })) as typeof fetch };
  expect(await signedInToAnotherHome(silent)).toBe(false);
  expect(one.state()).toEqual(before);
  expect(syncsWithAnotherHome(one.directory)).toBe(false);

  one.work("2026-12-09T09:10:00.000Z");
  expect(await one.sync(NOW + HOUR, other, "https://other.test")).toBe(true);
  expect(syncsWithAnotherHome(one.directory)).toBe(true);
});

it("knows its home again as soon as it is back from a visit to another one", async () => {
  const [home, other] = [cell(), cell("owner-2")];
  const one = computer("one", home);
  one.work("2026-12-09T08:10:00.000Z");
  await one.sync(NOW);
  one.work("2026-12-09T09:10:00.000Z");
  await one.sync(NOW + HOUR, other, "https://other.test");
  expect(syncsWithAnotherHome(one.directory)).toBe(true);
  expect(await one.sync(NOW + 2 * HOUR)).toBe(false);
  expect(syncsWithAnotherHome(one.directory)).toBe(false);
});

it("ends a drain after a few requests when the cell names a higher epoch each time", async () => {
  const home = cell();
  const one = computer("one", home);
  one.work("2026-12-09T08:10:00.000Z");
  await one.sync(NOW);
  one.work("2026-12-09T09:10:00.000Z");
  home.breakDown();
  expect(await one.sync(NOW + HOUR)).toBe(true);
  expect(home.requests()).toBeLessThan(20);
});

it("stays blocked, with its batch, when the cell refuses the chain at the same epoch", async () => {
  const home = cell();
  home.tellNoChains();
  const one = computer("one", home);
  one.work("2026-12-09T08:10:00.000Z");
  await one.sync(NOW);
  applyLocalRebaseline(1, one.directory);
  expect(await one.sync(NOW + HOUR)).toBe(true);
  expect(home.posts).toEqual(["one:1", "one:1 refused"]);
  expect(one.state()).toMatchObject({ nextSequence: 1, lastErrorReason: "protocol" });
  expect(one.state().pendingBatchJson).not.toBeNull();
});

describe("a chain that does not fit the one at the cell", () => {
  function copyOf({ directory }: { directory: string }): string {
    const copy = mkdtempSync(join(tmpdir(), "seorak-second-installation-"));
    temporary.push(copy);
    cpSync(directory, copy, { recursive: true });
    return copy;
  }

  /** A home with three batches of a computer, one for each hour from 8. */
  async function synced(batches = 3) {
    const home = cell();
    const one = computer("one", home);
    const copies: string[] = [];
    for (let batch = 0; batch < batches; batch += 1) {
      one.work(`2026-12-09T0${7 + batch}:10:00.000Z`);
      expect(await one.sync(NOW + batch * 60_000)).toBe(false);
      copies.push(copyOf(one));
    }
    return { home, one, copies };
  }

  it("goes on after the newest batch when the computer comes back from an older copy", async () => {
    const { home, copies } = await synced();
    const back = computer("one", home, copies[0]!, "back");
    back.work("2026-12-09T13:10:00.000Z");
    expect(await back.sync(NOW + 2 * HOUR)).toBe(false);
    // Hours 8 and 9 are at the cell only. The computer cannot send them again.
    expect(home.hours()).toEqual({ "one 07": 1, "one 08": 1, "one 09": 1, "one 13": 1 });
    expect(back.state()).toMatchObject({ nextSequence: 5, lastErrorReason: null });
  });

  it("does not replace an hour that is whole at the cell with the part an older copy has of it", async () => {
    const { home, one } = await synced(1);
    one.work("2026-12-09T09:10:00.000Z", 1);
    const copy = copyOf(one);
    one.work("2026-12-09T09:40:00.000Z", 4);
    await one.sync(NOW + HOUR);
    for (const at of ["2026-12-09T10:10:00.000Z", "2026-12-09T11:10:00.000Z"]) {
      one.work(at);
      await one.sync(NOW + 2 * HOUR);
    }
    const back = computer("one", home, copy, "back");
    expect(await back.sync(NOW + 3 * HOUR)).toBe(false);
    back.work("2026-12-09T14:10:00.000Z");
    expect(await back.sync(NOW + 4 * HOUR)).toBe(false);
    expect(home.hours()).toMatchObject({ "one 09": 5, "one 14": 1 });
  });

  // The count of changes alone would not tell in either case which hour is whole.
  it("does not replace it when the copy is only one batch behind", async () => {
    const { home, one } = await synced(1);
    one.work("2026-12-09T11:10:00.000Z");
    const back = computer("one", home, copyOf(one), "back");
    one.work("2026-12-09T11:20:00.000Z", 1, false, "2026-12-09T11:10:00.000Z");
    await one.sync(NOW + 5 * 60_000);
    expect(home.hours()).toMatchObject({ "one 11": 2 });
    expect(await back.sync(NOW + HOUR)).toBe(false);
    expect(home.hours()).toMatchObject({ "one 11": 2 });
  });

  it("does not replace the hour of the newest batch either", async () => {
    const { home, one } = await synced(1);
    one.work("2026-12-09T12:10:00.000Z");
    const back = computer("one", home, copyOf(one), "back");
    one.work("2026-12-09T12:20:00.000Z", 1, true, "2026-12-09T12:10:00.000Z");
    await one.sync(NOW + 30 * 60_000);
    for (const minute of [31, 32, 33]) {
      one.work(`2026-12-09T10:${minute}:00.000Z`);
      await one.sync(NOW + minute * 60_000);
    }
    expect(home.hours()).toMatchObject({ "one 12": 2 });
    expect(await back.sync(NOW + 2 * HOUR)).toBe(false);
    // What is new in a later hour counts in full.
    back.work("2026-12-09T14:10:00.000Z");
    expect(await back.sync(NOW + 3 * HOUR)).toBe(false);
    expect(home.hours()).toMatchObject({ "one 12": 2, "one 14": 1 });
  });

  it("still sends the hours that neither the older copy nor the computer had sent", async () => {
    const home = cell();
    const one = computer("one", home);
    for (let hour = 0; hour < 60; hour += 1) {
      one.work(new Date(NOW - (60 - hour) * HOUR).toISOString());
    }
    // 24 hours go into one batch.
    await one.sync(NOW);
    const copy = copyOf(one);
    one.work(new Date(NOW - 5 * 60_000).toISOString());
    const back = computer("one", home, copy, "back");
    await one.sync(NOW + 60_000);
    const sent = home.batches("one").flatMap((batch) => batch.hours.map(({ hour }) => hour));
    expect(new Set(sent).size).toBeLessThan(60);
    for (let batch = 0; batch < 4; batch += 1) {
      expect(await back.sync(NOW + 2 * HOUR + batch * 60_000)).toBe(false);
    }
    const all = home.batches("one").flatMap((batch) => batch.hours.map(({ hour }) => hour));
    expect(new Set(all).size).toBeGreaterThanOrEqual(60);
  });

  it("goes on without a noted home only where its own last batch is", async () => {
    const { home, one } = await synced(1);
    rmSync(managedSyncHomePath(one.directory));
    const other = cell("owner-2");
    const visitor = computer("one", other, undefined, "visitor");
    for (const at of ["2026-12-09T07:20:00.000Z", "2026-12-09T08:20:00.000Z"]) {
      visitor.work(at);
      await visitor.sync(NOW);
    }
    one.work("2026-12-09T10:10:00.000Z");
    expect(await one.sync(NOW + HOUR, other, "https://other.test")).toBe(true);
    expect(one.state()).toMatchObject({ nextSequence: 2 });
    expect(await one.sync(NOW + 2 * HOUR, home)).toBe(false);
    expect(home.hours()).toEqual({ "one 07": 1, "one 10": 1 });
  });

  it("sends nothing twice when the cell refuses a chain that it holds in full", async () => {
    const { home, one } = await synced();
    one.work("2026-12-09T10:10:00.000Z");
    home.refuseNextBatch();
    expect(await one.sync(NOW + HOUR)).toBe(true);
    expect(await one.sync(NOW + 2 * HOUR)).toBe(false);
    expect(home.batches("one").at(-1)!.hours).toHaveLength(1);
  });

  it.each([2, 0])("sends everything again when the database of the cell is restored to batch %i", async (batches) => {
    const { home, one } = await synced();
    home.restore("one", batches, 0);
    one.work("2026-12-09T10:10:00.000Z");
    expect(await one.sync(NOW + HOUR)).toBe(false);
    expect(home.hours()).toEqual({ "one 07": 1, "one 08": 1, "one 09": 1, "one 10": 1 });
  });

  it("sends everything again when the cell is restored to a longer chain from before a deletion", async () => {
    const { home, one } = await synced(3);
    const chain = [...home.batches("one")];
    home.deleteHostedCopy();
    one.work("2026-12-09T10:10:00.000Z");
    expect(await one.sync(NOW + HOUR)).toBe(false);
    home.restore("one", 3, 0, chain);
    one.work("2026-12-09T11:10:00.000Z");
    expect(await one.sync(NOW + 2 * HOUR)).toBe(false);
    expect(home.hours()).toEqual({ "one 07": 1, "one 08": 1, "one 09": 1, "one 10": 1, "one 11": 1 });
  });

  it("finds a later deletion also after a restore to a lower baseline", async () => {
    const { home, one } = await synced();
    home.deleteHostedCopy();
    one.work("2026-12-09T10:10:00.000Z");
    await one.sync(NOW + HOUR);
    expect(one.state().baselineEpoch).toBe(1);
    home.restore("one", 0, 0);
    one.work("2026-12-09T10:20:00.000Z");
    await one.sync(NOW + 2 * HOUR);
    home.deleteHostedCopy();
    one.work("2026-12-09T10:30:00.000Z");
    expect(await one.sync(NOW + 9 * HOUR)).toBe(false);
    expect(home.hours()).toEqual({ "one 07": 1, "one 08": 1, "one 09": 1, "one 10": 3 });
  });

  it("goes on when a request it gave up on was stored after all", async () => {
    const { home, one } = await synced();
    // The state of the computer from before the batch, with other work instead of it.
    one.work("2026-12-09T10:10:00.000Z");
    home.loseNextBatchAnswer();
    await one.sync(NOW + HOUR);
    const batch = JSON.parse(one.state().pendingBatchJson!) as CompactSyncBatch;
    noteGivenUpBatch(batch.batchSha256, one.directory);
    dropPendingCompactSync(one.state().pendingBatchJson!, one.directory);
    one.work("2026-12-09T10:20:00.000Z");
    expect(await one.sync(NOW + 2 * HOUR)).toBe(false);
    expect(home.hours()).toMatchObject({ "one 10": 2 });
  });

  it("starts nothing anew at another home that does not know the computer", async () => {
    const { one } = await synced();
    const other = cell("owner-2");
    one.work("2026-12-09T10:10:00.000Z");
    expect(await one.sync(NOW + HOUR, other, "https://other.test")).toBe(true);
    expect(other.hours()).toEqual({});
    expect(one.state()).toMatchObject({ nextSequence: 4, lastErrorReason: "protocol" });
  });
});
