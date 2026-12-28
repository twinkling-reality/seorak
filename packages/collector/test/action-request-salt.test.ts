/*
 * The queue path closes the ledger it opened even when the salt cannot be read
 * (U4 audit finding 8). The salt reader is replaced here so it throws, and the
 * read-only ledger opener is wrapped to count closes. Every store lives in a
 * temp directory the test removes.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resourceIdFor } from "../src/resources/ids.ts";
import { openResourceStore } from "../src/resources/store.ts";
import { NOW, sampleRecord } from "./fixtures/resources/records.ts";

const closes = vi.hoisted(() => ({ opened: 0, closed: 0 }));

vi.mock("../src/git.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/git.ts")>()),
  readOrCreateSalt: () => {
    throw new Error("the salt cannot be read");
  },
}));

vi.mock("../src/resources/store.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/resources/store.ts")>();
  return {
    ...actual,
    openResourceStoreReadOnly: (directory?: string) => {
      const store = actual.openResourceStoreReadOnly(directory);
      if (store === null) return null;
      closes.opened += 1;
      const close = store.close.bind(store);
      return Object.assign(Object.create(Object.getPrototypeOf(store) as object) as object, store, {
        close: () => {
          closes.closed += 1;
          close();
        },
      });
    },
  };
});

const { ResourceActionRefused, RESOURCE_ACTION_REFUSAL_MESSAGES, queueResourceActionRequest } = await import(
  "../src/actions/request.ts"
);

const temporary: string[] = [];

afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe("queueResourceActionRequest when the salt cannot be read", () => {
  it("refuses ledger_unavailable and still closes the ledger it opened", () => {
    const dir = mkdtempSync(join(tmpdir(), "seorak-action-salt-"));
    temporary.push(dir);
    const path = "/fixture/a/node_modules";
    const opened = openResourceStore({ directory: dir });
    if (!opened.ok) throw new Error(opened.reason);
    try {
      opened.store.writeState("pass", { completedAt: NOW }, NOW);
      opened.store.upsertResource(
        sampleRecord({
          resourceId: resourceIdFor("dependencies", { type: "path", path }),
          location: { type: "path", path },
          classification: { state: "safe", reasons: ["restores_from_lockfile"], checkedAt: NOW, fingerprint: "1".repeat(64) },
          fix: "clean",
        }),
      );
    } finally {
      opened.store.close();
    }

    let refused: unknown = null;
    try {
      queueResourceActionRequest(
        { action: "clean", resourceRef: `rsc_${"0".repeat(32)}`, fingerprint: "0".repeat(64), acknowledged: [] },
        { directory: dir, now: new Date(NOW), source: "http" },
      );
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(ResourceActionRefused);
    expect((refused as InstanceType<typeof ResourceActionRefused>).reason).toBe("ledger_unavailable");
    expect((refused as Error).message).toBe(RESOURCE_ACTION_REFUSAL_MESSAGES.ledger_unavailable);
    expect(closes).toEqual({ opened: 1, closed: 1 });
  });
});
