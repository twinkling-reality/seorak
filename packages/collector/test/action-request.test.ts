/*
 * The action request validator and the inbox it writes (ADR 011 decision 8a).
 * The plane's `POST /actions` and, later, `seorak reclaim` both call it. It
 * checks a request against the ledger as it stands, writes one file into the
 * inbox, and does nothing else: no runner, no removal, no signal.
 *
 * Every store, salt, and inbox lives in a temp directory the test removes.
 */
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  REQUEST_REF_PATTERN,
  RESOURCE_ACTION_LIMITS,
  RESOURCE_READ_LIMITS,
  type ResourceActionRequest,
  type ResourceFixAction,
  type ResourcePreventAction,
  type ResourceReason,
  type ResourceState,
} from "@seorak/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readPendingActionRequests, readTakenRequest, writeActionRequest } from "../src/actions/inbox.ts";
import {
  RESOURCE_ACTION_REFUSAL_MESSAGES,
  ResourceActionRefused,
  parseResourceActionRequest,
  queueResourceActionRequest,
} from "../src/actions/request.ts";
import { readOrCreateSalt } from "../src/git.ts";
import { resourceRefFor, servedResourceFingerprintFor } from "../src/local-resource-queries.ts";
import { actionInboxDirectory, actionStagingDirectory, actionTakenDirectory, actionsDirectory, repoSaltPath } from "../src/paths.ts";
import { resourceIdFor } from "../src/resources/ids.ts";
import { openResourceStore } from "../src/resources/store.ts";
import { NOW, sampleRecord } from "./fixtures/resources/records.ts";

const NOW_MS = Date.parse(NOW);
const HEX = "0123456789abcdef".repeat(4);
const temporary: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
});

function directory(): string {
  const dir = mkdtempSync(join(tmpdir(), "seorak-action-request-"));
  temporary.push(dir);
  return dir;
}

interface Seed {
  path: string;
  state: ResourceState;
  reasons: ResourceReason[];
  fix: ResourceFixAction | null;
  prevent?: ResourcePreventAction | null;
  gone?: boolean;
}

const ROWS = {
  safe: {
    path: "/fixture/a/node_modules",
    state: "safe",
    reasons: ["restores_from_lockfile"],
    fix: "clean",
  },
  review: {
    path: "/fixture/a/.claude/worktrees/x",
    state: "needs_review",
    reasons: ["unmerged", "dirty"],
    fix: "remove_worktree",
  },
  protectedSource: {
    path: "/fixture/a/src",
    state: "protected",
    reasons: ["source"],
    fix: null,
  },
  // A stored row that names a fix beside a protected state: the state still wins.
  protectedWithFix: {
    path: "/fixture/a/vendor",
    state: "protected",
    reasons: ["source"],
    fix: "clean",
  },
  preventable: {
    path: "/fixture/b/node_modules",
    state: "safe",
    reasons: ["restores_from_lockfile"],
    fix: "clean",
    prevent: "auto",
  },
  gone: {
    path: "/fixture/c/node_modules",
    state: "safe",
    reasons: ["restores_from_lockfile"],
    fix: "clean",
    gone: true,
  },
} satisfies Record<string, Seed>;

type RowName = keyof typeof ROWS;

/** A ledger holding ROWS, plus `filler` more present rows that sort before them. */
function seeded(filler = 0): string {
  const dir = directory();
  const opened = openResourceStore({ directory: dir });
  if (!opened.ok) throw new Error(opened.reason);
  const store = opened.store;
  try {
    store.writeState("pass", { completedAt: NOW }, NOW);
    for (const [name, seed] of Object.entries(ROWS) as Array<[RowName, Seed]>) {
      store.upsertResource(
        sampleRecord({
          resourceId: idOf(name),
          location: { type: "path", path: seed.path },
          // Small, so every filler row sorts ahead of these: a lookup has to page.
          bytes: { apparent: 2, private: 1, basis: "apfs_private", measuredAt: NOW, topMtimeMs: 1 },
          classification: { state: seed.state, reasons: seed.reasons, checkedAt: NOW, fingerprint: stored(name) },
          fix: seed.fix,
          prevent: seed.prevent ?? null,
          goneAt: seed.gone === true ? NOW : null,
        }),
      );
    }
    for (let index = 0; index < filler; index += 1) {
      const path = `/fixture/filler/${index}/node_modules`;
      store.upsertResource(
        sampleRecord({
          resourceId: resourceIdFor("dependencies", { type: "path", path }),
          location: { type: "path", path },
          bytes: { apparent: 2_000_000, private: 1_000_000 + index, basis: "apfs_private", measuredAt: NOW, topMtimeMs: 1 },
        }),
      );
    }
  } finally {
    store.close();
  }
  return dir;
}

function idOf(name: RowName): string {
  return resourceIdFor("dependencies", { type: "path", path: ROWS[name].path });
}

/** The stored (unkeyed) fingerprint of a fixture row. */
function stored(name: RowName): string {
  return HEX.slice(0, 63) + String(Object.keys(ROWS).indexOf(name));
}

/** The request a read of `name` would let the developer make. */
function requestFor(
  dir: string,
  name: RowName,
  overrides: Partial<{ action: string; fingerprint: string; acknowledged: string[] }> = {},
): Extract<ResourceActionRequest, { resourceRef: string }> {
  const salt = readOrCreateSalt(dir);
  const seed: Seed = ROWS[name];
  return {
    action: (overrides.action ?? seed.fix ?? "clean") as ResourceFixAction,
    resourceRef: resourceRefFor(salt, idOf(name)),
    fingerprint: overrides.fingerprint ?? servedResourceFingerprintFor(salt, stored(name)),
    acknowledged: (overrides.acknowledged ?? (seed.state === "needs_review" ? seed.reasons : [])) as never,
  };
}

function refusal(work: () => unknown): ResourceActionRefused {
  try {
    work();
  } catch (error) {
    if (error instanceof ResourceActionRefused) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

const at = (offsetMs = 0) => new Date(NOW_MS + offsetMs);

function inboxFiles(dir: string): string[] {
  const inbox = actionInboxDirectory(dir);
  return existsSync(inbox) ? readdirSync(inbox).sort() : [];
}

describe("parseResourceActionRequest", () => {
  const valid = {
    action: "clean",
    resourceRef: `rsc_${HEX.slice(0, 32)}`,
    fingerprint: HEX,
    acknowledged: [],
  };

  it("accepts a well-formed request and returns only its own fields", () => {
    expect(parseResourceActionRequest(valid)).toEqual(valid);
    const review = { ...valid, action: "trash", acknowledged: ["dirty", "unmerged"] };
    expect(parseResourceActionRequest(review)).toEqual(review);
  });

  it("accepts the prevent and leak shapes the type allows, which the queue then refuses", () => {
    const prevent = { ...valid, action: "auto" };
    expect(parseResourceActionRequest(prevent)).toEqual(prevent);
    const leak = { action: "fix_at_source", leakRef: `leak_${HEX.slice(0, 32)}`, fingerprint: HEX, acknowledged: [] };
    expect(parseResourceActionRequest(leak)).toEqual(leak);
  });

  it("refuses anything else as invalid_request", () => {
    const { resourceRef: _ref, ...withoutRef } = valid;
    for (const [label, value] of [
      ["null", null],
      ["array", [valid]],
      ["string", JSON.stringify(valid)],
      ["unknown key", { ...valid, force: true }],
      ["no ref", withoutRef],
      ["both refs", { ...valid, leakRef: `leak_${HEX.slice(0, 32)}` }],
      ["bad resource ref", { ...valid, resourceRef: `rsc_${HEX.slice(0, 31)}` }],
      ["upper-case ref", { ...valid, resourceRef: `rsc_${HEX.slice(0, 32).toUpperCase()}` }],
      ["bad leak ref", { ...withoutRef, leakRef: `rsc_${HEX.slice(0, 32)}`, action: "fix_at_source" }],
      ["fix action on a leak", { ...withoutRef, leakRef: `leak_${HEX.slice(0, 32)}`, action: "clean" }],
      ["unknown action", { ...valid, action: "delete" }],
      ["short fingerprint", { ...valid, fingerprint: HEX.slice(0, 32) }],
      ["upper-case fingerprint", { ...valid, fingerprint: HEX.toUpperCase() }],
      ["acknowledged not a list", { ...valid, acknowledged: "dirty" }],
      ["acknowledged absent", { action: valid.action, resourceRef: valid.resourceRef, fingerprint: valid.fingerprint }],
      ["unknown reason", { ...valid, acknowledged: ["whatever"] }],
      ["a safe reason", { ...valid, acknowledged: ["restores_from_lockfile"] }],
      ["a protected reason", { ...valid, acknowledged: ["source"] }],
      ["a repeated reason", { ...valid, acknowledged: ["dirty", "dirty"] }],
    ] as const) {
      const refused = refusal(() => parseResourceActionRequest(value));
      expect(`${label}: ${refused.reason}`).toBe(`${label}: invalid_request`);
    }
  });
});

describe("queueResourceActionRequest", () => {
  it("queues valid requests directly for both http and terminal sources with no readiness switch (O5)", () => {
    const dir = seeded();
    const httpQueued = queueResourceActionRequest(requestFor(dir, "safe"), { directory: dir, now: at(), source: "http" });
    expect(httpQueued.requestRef).toMatch(REQUEST_REF_PATTERN);
    const termQueued = queueResourceActionRequest(requestFor(dir, "review"), { directory: dir, now: at(), source: "terminal" });
    expect(termQueued.requestRef).toMatch(REQUEST_REF_PATTERN);
    expect(inboxFiles(dir)).toHaveLength(2);
  });

  it("refuses with one fixed message per reason, keeping paths and errors as detail for the local log", () => {
    const dir = seeded();
    const elsewhere = directory();
    mkdirSync(actionsDirectory(dir), { mode: 0o700 });
    symlinkSync(elsewhere, actionInboxDirectory(dir));
    const linked = refusal(() => queueResourceActionRequest(requestFor(dir, "safe"), { directory: dir, now: at(), source: "http" }));
    expect(linked.reason).toBe("inbox_unavailable");
    expect(linked.message).toBe(RESOURCE_ACTION_REFUSAL_MESSAGES.inbox_unavailable);
    expect(linked.message.includes(dir)).toBe(false);
    expect(linked.detail).toContain(actionInboxDirectory(dir));

    const unknown = refusal(() =>
      queueResourceActionRequest({ ...requestFor(dir, "safe"), resourceRef: `rsc_${"f".repeat(32)}` }, { directory: dir, now: at(), source: "http" }),
    );
    expect(unknown.message).toBe(RESOURCE_ACTION_REFUSAL_MESSAGES.unknown_ref);
    const parsed = refusal(() => parseResourceActionRequest({ action: "clean" }));
    expect(parsed.message).toBe(RESOURCE_ACTION_REFUSAL_MESSAGES.invalid_request);
    expect(parsed.detail).not.toBe("");
    // Every reason has its own message, and none names a path.
    for (const message of Object.values(RESOURCE_ACTION_REFUSAL_MESSAGES)) expect(message).not.toMatch(/\//);
    expect(new Set(Object.values(RESOURCE_ACTION_REFUSAL_MESSAGES)).size).toBe(Object.keys(RESOURCE_ACTION_REFUSAL_MESSAGES).length);
  });

  it("checks a click against the row as served at its own instant: a safe row checked 2 h before is fail-closed, so its safe fingerprint is stale", () => {
    const dir = seeded();
    const refused = refusal(() =>
      queueResourceActionRequest(requestFor(dir, "safe"), { directory: dir, now: at(2 * 60 * 60_000), source: "http" }),
    );
    expect(refused.reason).toBe("stale_fingerprint");
    expect(inboxFiles(dir)).toEqual([]);
    // The same click inside the bound queues.
    expect(queueResourceActionRequest(requestFor(dir, "safe"), { directory: dir, now: at(30 * 60_000), source: "http" }).requestRef).toMatch(REQUEST_REF_PATTERN);
  });

  it("queues a safe item as one inbox file, owner-only, through staging, lapsing after the request lifetime", () => {
    const dir = seeded();
    const request = requestFor(dir, "safe");
    const queued = queueResourceActionRequest(request, { directory: dir, now: at(), source: "http" });

    expect(queued.requestRef).toMatch(REQUEST_REF_PATTERN);
    expect(queued.queuedAt).toBe(NOW);
    // ADR 011 decision 8a: a click lapses after 10 minutes if the runner has not taken it.
    expect(Date.parse(queued.expiresAt) - Date.parse(queued.queuedAt)).toBe(RESOURCE_ACTION_LIMITS.requestLifetimeMs);
    expect(RESOURCE_ACTION_LIMITS.requestLifetimeMs).toBe(10 * 60_000);

    expect(inboxFiles(dir)).toEqual([`${queued.requestRef}.json`]);
    const file = join(actionInboxDirectory(dir), `${queued.requestRef}.json`);
    expect(lstatSync(file).mode & 0o777).toBe(0o600);
    for (const folder of [actionsDirectory(dir), actionInboxDirectory(dir), actionStagingDirectory(dir)]) {
      expect(lstatSync(folder).mode & 0o777).toBe(0o700);
    }
    expect(readdirSync(actionStagingDirectory(dir))).toEqual([]);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      version: 1,
      requestRef: queued.requestRef,
      queuedAt: queued.queuedAt,
      expiresAt: queued.expiresAt,
      source: "http",
      action: "clean",
      resourceRef: request.resourceRef,
      resourceId: idOf("safe"),
      fingerprint: request.fingerprint,
      acknowledged: [],
    });
  });

  it("records where the click came from", () => {
    const dir = seeded();
    const queued = queueResourceActionRequest(requestFor(dir, "safe"), { directory: dir, now: at(), source: "terminal" });
    const file = join(actionInboxDirectory(dir), `${queued.requestRef}.json`);
    expect(JSON.parse(readFileSync(file, "utf8")).source).toBe("terminal");
  });

  it("finds a row past the first page of the ledger", () => {
    const dir = seeded(RESOURCE_READ_LIMITS.listPageMax + 20);
    const queued = queueResourceActionRequest(requestFor(dir, "review"), { directory: dir, now: at(), source: "http" });
    expect(inboxFiles(dir)).toEqual([`${queued.requestRef}.json`]);
  });

  it("needs every needs_review reason acknowledged, in any order, and nothing more", () => {
    const dir = seeded();
    for (const acknowledged of [["unmerged"], ["dirty"], [], ["unmerged", "dirty", "in_use"]]) {
      const refused = refusal(() =>
        queueResourceActionRequest(requestFor(dir, "review", { acknowledged }), { directory: dir, now: at(), source: "http" }),
      );
      expect(`${acknowledged.join(",")}: ${refused.reason}`).toBe(`${acknowledged.join(",")}: unacknowledged`);
    }
    // A safe item acknowledges nothing.
    const safe = refusal(() =>
      queueResourceActionRequest(requestFor(dir, "safe", { acknowledged: ["dirty"] }), { directory: dir, now: at(), source: "http" }),
    );
    expect(safe.reason).toBe("unacknowledged");
    expect(inboxFiles(dir)).toEqual([]);

    queueResourceActionRequest(requestFor(dir, "review", { acknowledged: ["dirty", "unmerged"] }), {
      directory: dir,
      now: at(),
      source: "http",
    });
    expect(inboxFiles(dir)).toHaveLength(1);
  });

  it("refuses a ref the ledger does not hold, or holds only as gone", () => {
    const dir = seeded();
    const salt = readOrCreateSalt(dir);
    for (const resourceRef of [`rsc_${HEX.slice(0, 32)}`, resourceRefFor(salt, idOf("gone"))]) {
      const refused = refusal(() =>
        queueResourceActionRequest({ ...requestFor(dir, "safe"), resourceRef }, { directory: dir, now: at(), source: "http" }),
      );
      expect(refused.reason).toBe("unknown_ref");
    }
    // The local id is not a ref: it would let a caller confirm a guessed path.
    const local = refusal(() =>
      queueResourceActionRequest({ ...requestFor(dir, "safe"), resourceRef: idOf("safe") }, { directory: dir, now: at(), source: "http" }),
    );
    expect(local.reason).toBe("unknown_ref");
    expect(inboxFiles(dir)).toEqual([]);
  });

  it("refuses a fingerprint the row was not read with, including the unkeyed stored one", () => {
    const dir = seeded();
    for (const fingerprint of [HEX, stored("safe"), servedResourceFingerprintFor(readOrCreateSalt(dir), stored("review"))]) {
      const refused = refusal(() =>
        queueResourceActionRequest(requestFor(dir, "safe", { fingerprint }), { directory: dir, now: at(), source: "http" }),
      );
      expect(refused.reason).toBe("stale_fingerprint");
    }
    expect(inboxFiles(dir)).toEqual([]);
  });

  it("refuses an action the row does not offer", () => {
    const dir = seeded();
    for (const [name, action] of [
      ["safe", "trash"],
      ["safe", "stop"],
      ["review", "clean"],
      ["protectedSource", "clean"],
      ["protectedSource", "trash"],
      ["protectedWithFix", "clean"],
    ] as const) {
      const refused = refusal(() =>
        queueResourceActionRequest(requestFor(dir, name, { action }), { directory: dir, now: at(), source: "http" }),
      );
      expect(`${name} ${action}: ${refused.reason}`).toBe(`${name} ${action}: not_offered`);
    }
    expect(inboxFiles(dir)).toEqual([]);
  });

  it("refuses every prevent action and every leak request until something can act on them, without reading the ledger", () => {
    // No ledger at all: the refusal does not depend on one.
    const dir = directory();
    const preventRef = `rsc_${HEX.slice(0, 32)}`;
    for (const request of [
      { action: "auto", resourceRef: preventRef, fingerprint: HEX, acknowledged: [] },
      { action: "disable_supervisor", resourceRef: preventRef, fingerprint: HEX, acknowledged: [] },
      { action: "fix_at_source", leakRef: `leak_${HEX.slice(0, 32)}`, fingerprint: HEX, acknowledged: [] },
      { action: "config_change", leakRef: `leak_${HEX.slice(0, 32)}`, fingerprint: HEX, acknowledged: [] },
    ] as ResourceActionRequest[]) {
      const refused = refusal(() => queueResourceActionRequest(request, { directory: dir, now: at(), source: "http" }));
      expect(`${request.action}: ${refused.reason}`).toBe(`${request.action}: not_offered`);
    }
    // And on a row that does carry a prevent action.
    const seededDir = seeded();
    const refused = refusal(() =>
      queueResourceActionRequest(requestFor(seededDir, "preventable", { action: "auto" }), {
        directory: seededDir,
        now: at(),
        source: "http",
      }),
    );
    expect(refused.reason).toBe("not_offered");
    expect(inboxFiles(dir)).toEqual([]);
    expect(inboxFiles(seededDir)).toEqual([]);
  });

  it("refuses when there is no ledger to check against", () => {
    const dir = directory();
    const refused = refusal(() =>
      queueResourceActionRequest(
        { action: "clean", resourceRef: `rsc_${HEX.slice(0, 32)}`, fingerprint: HEX, acknowledged: [] },
        { directory: dir, now: at(), source: "http" },
      ),
    );
    expect(refused.reason).toBe("ledger_unavailable");
    expect(inboxFiles(dir)).toEqual([]);
  });

  it("answers a second click on a queued item with the request already pending, until it lapses", () => {
    const dir = seeded();
    const first = queueResourceActionRequest(requestFor(dir, "safe"), { directory: dir, now: at(), source: "http" });
    // The same click again, from either source, is not a second request.
    for (const offset of [0, RESOURCE_ACTION_LIMITS.requestLifetimeMs - 1]) {
      const again = refusal(() =>
        queueResourceActionRequest(requestFor(dir, "safe"), { directory: dir, now: at(offset), source: "terminal" }),
      );
      expect(again.reason).toBe("already_pending");
      expect(again.requestRef).toBe(first.requestRef);
    }
    // Another item is not blocked by it.
    queueResourceActionRequest(requestFor(dir, "review"), { directory: dir, now: at(), source: "http" });

    // Once lapsed, a fresh click queues a fresh request.
    const later = queueResourceActionRequest(requestFor(dir, "safe"), {
      directory: dir,
      now: at(RESOURCE_ACTION_LIMITS.requestLifetimeMs),
      source: "http",
    });
    expect(later.requestRef).not.toBe(first.requestRef);
    expect(inboxFiles(dir)).toHaveLength(3);
  });

  it("names the earliest queued request when two name one item, for the row and the refusal alike", () => {
    const dir = seeded();
    const request = requestFor(dir, "safe");
    // Two requests for one item can only come from two writers racing; write them directly.
    const file = (requestRef: string, queuedAt: string) => ({
      version: 1 as const,
      requestRef,
      queuedAt,
      expiresAt: new Date(Date.parse(queuedAt) + RESOURCE_ACTION_LIMITS.requestLifetimeMs).toISOString(),
      source: "terminal" as const,
      action: "clean" as const,
      resourceRef: request.resourceRef,
      resourceId: idOf("safe"),
      fingerprint: request.fingerprint,
      acknowledged: [],
    });
    const earlier = `req_${"f".repeat(32)}`;
    writeActionRequest(dir, file(`req_${"a".repeat(32)}`, new Date(NOW_MS + 1_000).toISOString()));
    writeActionRequest(dir, file(earlier, NOW));
    expect(readPendingActionRequests(dir, at(2_000)).get(idOf("safe"))).toEqual({ requestRef: earlier, queuedAt: NOW });
    const again = refusal(() => queueResourceActionRequest(request, { directory: dir, now: at(2_000), source: "http" }));
    expect(again.reason).toBe("already_pending");
    expect(again.requestRef).toBe(earlier);
  });

  it("counts a link or a FIFO in the inbox, and reads neither as a request, without waiting on the FIFO", () => {
    const dir = seeded();
    const inbox = actionInboxDirectory(dir);
    const safe = queueResourceActionRequest(requestFor(dir, "safe"), { directory: dir, now: at(), source: "http" });
    // A whole, valid request for another item, reachable only through a link in the inbox.
    const review = queueResourceActionRequest(requestFor(dir, "review"), { directory: dir, now: at(), source: "http" });
    const linkedName = `${review.requestRef}.json`;
    renameSync(join(inbox, linkedName), join(dir, "elsewhere.json"));
    symlinkSync(join(dir, "elsewhere.json"), join(inbox, linkedName));
    execFileSync("/usr/bin/mkfifo", [join(inbox, `req_${"d".repeat(32)}.json`)]);
    expect(inboxFiles(dir)).toHaveLength(3);
    const pending = readPendingActionRequests(dir, at(1_000));
    expect([...pending.keys()]).toEqual([idOf("safe")]);
    expect(pending.get(idOf("safe"))?.requestRef).toBe(safe.requestRef);
  });

  it("reads a request file of up to 16 KiB, and counts but never reads a longer one, in the inbox and once taken", () => {
    const dir = seeded();
    const inbox = actionInboxDirectory(dir);
    const queued = queueResourceActionRequest(requestFor(dir, "safe"), { directory: dir, now: at(), source: "http" });
    const name = `${queued.requestRef}.json`;
    const text = readFileSync(join(inbox, name), "utf8");
    // Still the same request, padded with JSON whitespace to the bound and one byte past it.
    const padded = (bytes: number) => text + " ".repeat(bytes - Buffer.byteLength(text));
    writeFileSync(join(inbox, name), padded(16 * 1024));
    expect([...readPendingActionRequests(dir, at(1_000)).keys()]).toEqual([idOf("safe")]);
    writeFileSync(join(inbox, name), padded(16 * 1024 + 1));
    expect(readPendingActionRequests(dir, at(1_000)).size).toBe(0);
    expect(inboxFiles(dir)).toHaveLength(1);

    const taken = actionTakenDirectory(dir);
    mkdirSync(taken, { recursive: true, mode: 0o700 });
    writeFileSync(join(taken, name), padded(16 * 1024));
    expect(readTakenRequest(dir, name)?.requestRef).toBe(queued.requestRef);
    writeFileSync(join(taken, name), padded(16 * 1024 + 1));
    expect(readTakenRequest(dir, name)).toBeNull();
  });

  it("caps the request files waiting in the inbox, counting every one there, lapsed or unreadable", () => {
    const dir = seeded();
    const inbox = actionInboxDirectory(dir);
    mkdirSync(inbox, { recursive: true, mode: 0o700 });
    // Files the runner has not retired yet: none is a pending request for this item.
    for (let index = 0; index < RESOURCE_ACTION_LIMITS.inboxRequestFilesMax - 1; index += 1) {
      writeFileSync(join(inbox, `req_${index.toString(16).padStart(32, "0")}.json`), "not json", { mode: 0o600 });
    }
    queueResourceActionRequest(requestFor(dir, "safe"), { directory: dir, now: at(), source: "http" });
    expect(inboxFiles(dir)).toHaveLength(RESOURCE_ACTION_LIMITS.inboxRequestFilesMax);

    const full = refusal(() => queueResourceActionRequest(requestFor(dir, "review"), { directory: dir, now: at(), source: "http" }));
    expect(full.reason).toBe("inbox_full");
    expect(inboxFiles(dir)).toHaveLength(RESOURCE_ACTION_LIMITS.inboxRequestFilesMax);
  });

  it("refuses to write through a symlinked actions folder and leaves its target untouched", () => {
    const dir = seeded();
    const elsewhere = directory();
    symlinkSync(elsewhere, actionsDirectory(dir));
    const refused = refusal(() => queueResourceActionRequest(requestFor(dir, "safe"), { directory: dir, now: at(), source: "http" }));
    expect(refused.reason).toBe("inbox_unavailable");
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  it("refuses to write through a symlinked inbox", () => {
    const dir = seeded();
    const elsewhere = directory();
    mkdirSync(actionsDirectory(dir), { mode: 0o700 });
    symlinkSync(elsewhere, actionInboxDirectory(dir));
    const refused = refusal(() => queueResourceActionRequest(requestFor(dir, "safe"), { directory: dir, now: at(), source: "http" }));
    expect(refused.reason).toBe("inbox_unavailable");
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  it("writes in staging first, so a request that cannot be staged never reaches the inbox", () => {
    const dir = seeded();
    mkdirSync(actionInboxDirectory(dir), { recursive: true, mode: 0o700 });
    // Owner-only but not writable: staging refuses the new file.
    mkdirSync(actionStagingDirectory(dir), { mode: 0o500 });
    try {
      const refused = refusal(() => queueResourceActionRequest(requestFor(dir, "safe"), { directory: dir, now: at(), source: "http" }));
      expect(refused.reason).toBe("inbox_unavailable");
      expect(inboxFiles(dir)).toEqual([]);
    } finally {
      chmodSync(actionStagingDirectory(dir), 0o700);
    }
  });

  it("removes its staged file when the rename into the inbox fails", () => {
    const dir = seeded();
    mkdirSync(actionsDirectory(dir), { mode: 0o700 });
    mkdirSync(actionStagingDirectory(dir), { mode: 0o700 });
    // Owner-only but not writable: the rename into it fails after the staged write.
    mkdirSync(actionInboxDirectory(dir), { mode: 0o500 });
    chmodSync(actionInboxDirectory(dir), 0o500);
    try {
      const refused = refusal(() => queueResourceActionRequest(requestFor(dir, "safe"), { directory: dir, now: at(), source: "http" }));
      expect(refused.reason).toBe("inbox_unavailable");
      expect(readdirSync(actionStagingDirectory(dir))).toEqual([]);
      expect(inboxFiles(dir)).toEqual([]);
    } finally {
      chmodSync(actionInboxDirectory(dir), 0o700);
    }
  });

  it("writes only a new staged file: never over one there, and never through a link", () => {
    const dir = seeded();
    const request = requestFor(dir, "safe");
    const requestRef = `req_${"c".repeat(32)}`;
    const file = {
      version: 1 as const,
      requestRef,
      queuedAt: NOW,
      expiresAt: new Date(NOW_MS + RESOURCE_ACTION_LIMITS.requestLifetimeMs).toISOString(),
      source: "http" as const,
      action: "clean" as const,
      resourceRef: request.resourceRef,
      resourceId: idOf("safe"),
      fingerprint: request.fingerprint,
      acknowledged: [],
    };
    mkdirSync(actionStagingDirectory(dir), { recursive: true, mode: 0o700 });
    const staged = join(actionStagingDirectory(dir), `${requestRef}.json`);

    // A file already there is not overwritten, and is not removed as if it were ours.
    writeFileSync(staged, "someone else's", { mode: 0o600 });
    expect(() => writeActionRequest(dir, file)).toThrow();
    expect(readFileSync(staged, "utf8")).toBe("someone else's");
    expect(inboxFiles(dir)).toEqual([]);
    rmSync(staged);

    // A link there is not written through.
    const outside = join(directory(), "target");
    writeFileSync(outside, "untouched", { mode: 0o600 });
    symlinkSync(outside, staged);
    expect(() => writeActionRequest(dir, file)).toThrow();
    expect(readFileSync(outside, "utf8")).toBe("untouched");
    expect(lstatSync(staged).isSymbolicLink()).toBe(true);
    expect(inboxFiles(dir)).toEqual([]);
  });

  it("tightens actions folders it finds open to group or others", () => {
    const dir = seeded();
    mkdirSync(actionInboxDirectory(dir), { recursive: true, mode: 0o755 });
    queueResourceActionRequest(requestFor(dir, "safe"), { directory: dir, now: at(), source: "http" });
    for (const folder of [actionsDirectory(dir), actionInboxDirectory(dir)]) {
      expect(lstatSync(folder).mode & 0o777).toBe(0o700);
    }
  });

  it("refuses with actions_disabled when SEORAK_ACTIONS=0 without touching disk (U7d Q6, S2)", () => {
    const dir = seeded();
    const request = requestFor(dir, "safe");
    const refused = refusal(() =>
      queueResourceActionRequest(request, { directory: dir, now: at(), source: "http", env: { SEORAK_ACTIONS: "0" } }),
    );
    expect(refused.reason).toBe("actions_disabled");
    expect(refused.message).toBe(RESOURCE_ACTION_REFUSAL_MESSAGES.actions_disabled);
    expect(refused.detail).toBe("SEORAK_ACTIONS=0");
    expect(existsSync(actionsDirectory(dir))).toBe(false);

    // Runs ahead of ledger/salt reads so an absent SEORAK_DIR is never created or answered ledger_unavailable.
    const absent = join(directory(), "never-created");
    const absentRefused = refusal(() =>
      queueResourceActionRequest(request, { directory: absent, now: at(), source: "http", env: { SEORAK_ACTIONS: "0" } }),
    );
    expect(absentRefused.reason).toBe("actions_disabled");
    expect(existsSync(absent)).toBe(false);

    // Only exact "0" disables queueing; unset, "", "1", and "false" remain allowed.
    for (const value of [undefined, "", "1", "false"] as const) {
      const target = seeded();
      const queued = queueResourceActionRequest(requestFor(target, "safe"), {
        directory: target,
        now: at(),
        source: "http",
        env: value === undefined ? {} : { SEORAK_ACTIONS: value },
      });
      expect(queued.requestRef).toMatch(REQUEST_REF_PATTERN);
      expect(inboxFiles(target)).toHaveLength(1);
    }

    // options.env isolates callers from ambient process.env; omitting options.env falls back to process.env.
    vi.stubEnv("SEORAK_ACTIONS", "0");
    const defaultEnvRefused = refusal(() => queueResourceActionRequest(request, { directory: dir, now: at(), source: "http" }));
    expect(defaultEnvRefused.reason).toBe("actions_disabled");
    const isolated = seeded();
    const queuedIsolated = queueResourceActionRequest(requestFor(isolated, "safe"), {
      directory: isolated,
      now: at(),
      source: "http",
      env: {},
    });
    expect(queuedIsolated.requestRef).toMatch(REQUEST_REF_PATTERN);
  });
});
