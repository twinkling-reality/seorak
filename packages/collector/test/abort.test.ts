import { getEventListeners } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { signalWithTimeout } from "../src/abort.ts";
import { pollConnectedAccountQuotas } from "../src/account-quota-probe.ts";
import { addOrUpdateAccountProfile } from "../src/accounts-registry.ts";
import { timedFetch } from "../src/compact-sync/status.ts";
import { syncCaptureSettings } from "../src/capture-settings.ts";
import { probeWorkerIngestCompatibility } from "../src/ingest-compatibility.ts";
import { shipBatch } from "../src/ship.ts";

setFlagsFromString("--expose-gc");
const collectGarbage = runInNewContext("gc") as () => void;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("signalWithTimeout", () => {
  it("aborts with the reason of its parent, at once when that aborted before", () => {
    const parent = new AbortController();
    const signal = signalWithTimeout(parent.signal, 60_000);
    expect(signal.aborted).toBe(false);
    const reason = new Error("the daemon stops");
    parent.abort(reason);
    expect(signal.reason).toBe(reason);
    expect(signalWithTimeout(parent.signal, 60_000).reason).toBe(reason);
  });

  it.each([true, false])("ends at the limit with the error of AbortSignal.timeout, with a parent: %s", async (hasParent) => {
    const signal = signalWithTimeout(hasParent ? new AbortController().signal : undefined, 10);
    const native = AbortSignal.timeout(10);
    await delay(60);
    const said = ({ reason }: AbortSignal) => [reason instanceof DOMException, reason.name, reason.message, reason.code];
    expect(signal.aborted).toBe(true);
    expect(said(signal)).toEqual(said(native));
  });

  it("is not kept by a parent that lives on", async () => {
    const parent = new AbortController();
    const signals = Array.from({ length: 20 }, () => {
      const signal = signalWithTimeout(parent.signal, 10);
      signal.addEventListener("abort", () => {});
      return new WeakRef(signal);
    });
    await delay(60);
    collectGarbage();
    await delay(10);
    collectGarbage();
    expect(signals.filter((signal) => signal.deref() !== undefined)).toHaveLength(0);
    expect(getEventListeners(parent.signal, "abort")).toHaveLength(0);
  });
});

describe("a request of the daemon", () => {
  const url = "http://127.0.0.1:9";
  /** Each request, and how long it may take. */
  const requests: Record<string, [number, (ask: typeof fetch, stop: AbortSignal) => Promise<unknown>]> = {
    shipBatch: [10_000, (ask, signal) => shipBatch({ url, body: "{}", fetchImpl: ask, signal, maxAttempts: 1 })],
    timedFetch: [10_000, (ask, signal) => timedFetch(ask, url, { signal })],
    syncCaptureSettings: [5_000, (ask, signal) => {
      vi.stubGlobal("fetch", ask);
      return syncCaptureSettings(url, "", signal);
    }],
    probeWorkerIngestCompatibility: [3_000, (ask, signal) =>
      probeWorkerIngestCompatibility(url, ask, undefined, undefined, signal)],
    pollConnectedAccountQuotas: [5_000, async (ask, signal) => {
      const home = mkdtempSync(join(tmpdir(), "seorak-abort-"));
      try {
        addOrUpdateAccountProfile({
          agent: "claude-code", configDir: home, label: "one", quotaPollingEnabled: true,
          installHooks: false, directory: home, homeDir: home,
        });
        await pollConnectedAccountQuotas({
          directory: home, homeDir: home, fetchImpl: ask, signal,
          readAccessToken: () => ({ kind: "token", accessToken: "t" }),
        });
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    }],
  };

  it.each(Object.entries(requests))("ends with the daemon's signal or its limit: %s", async (_name, [limit, request]) => {
    const timers = vi.spyOn(globalThis, "setTimeout");
    const stop = new AbortController();
    let given: AbortSignal | undefined;
    const ask = (async (_url: unknown, init: RequestInit) => {
      given = init.signal!;
      return new Response("", { status: 503 });
    }) as typeof fetch;
    await request(ask, stop.signal);
    expect(given!.aborted).toBe(false);
    // Watched only for as long as the request may take, which AbortSignal.any does not do.
    expect(getEventListeners(stop.signal, "abort")).toHaveLength(1);
    expect(timers.mock.calls.map(([, ms]) => ms)).toContain(limit);
    stop.abort();
    expect(given!.aborted).toBe(true);
  });
});
