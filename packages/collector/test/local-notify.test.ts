/**
 * local-notify.test.ts — the delivery leg, and the reason it cannot be an
 * injection vector.
 *
 * The notification text carries a repo basename the user chose, so the property
 * that matters most here is that NO value ever reaches a script or a shell as
 * text: the AppleScript is a constant and the strings travel as arguments.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Intervention } from "@seorak/types";
import {
  BannerQueue,
  deliverLocalIntervention,
  deliverLocalInterventions,
  MAX_NOTIFICATIONS_PER_SWEEP,
} from "../src/local-notify.ts";
import { runCapture } from "../src/resources/platform/exec.ts";

// The process is replaced here and nowhere else: `local-notify.ts` takes no spawn of its own.
vi.mock("../src/resources/platform/exec.ts", () => ({ runCapture: vi.fn() }));
vi.mock("node:os", async (original) => ({
  ...(await original<typeof import("node:os")>()),
  platform: () => "darwin",
}));
const run = vi.mocked(runCapture);
const shown = { status: 0, stdout: "" };

beforeEach(() => {
  run.mockResolvedValue(shown);
});
afterEach(() => {
  run.mockReset();
});

function fire(overrides: Partial<Intervention> = {}): Intervention {
  return {
    kind: "cost_spike",
    sessionId: "s-1",
    project: "seorak",
    repoId: "a".repeat(64),
    triggeredAt: "2026-08-02T12:00:00.000Z",
    signalLabel: "Cost spike",
    body: "This session has spent $12.40, past your $5 budget.",
    deepLink: "seorak://session/s-1",
    interruptionLevel: "timeSensitive",
    ...overrides,
  };
}

describe("delivery", () => {
  it("passes every value as an argument, never as script text", async () => {
    // A repo basename is a directory name the user picked. If it were
    // interpolated into the script, this one would run a shell command.
    const hostile = 'x" & (do shell script "touch /tmp/pwned") & "';
    await deliverLocalIntervention(fire({ project: hostile }), "darwin");

    const [command, args] = run.mock.calls[0] as unknown as [string, string[]];
    expect(command).toBe("osascript");
    // The script is a constant: it names no value and reads from argv.
    const script = args[1]!;
    expect(script).toContain("on run argv");
    expect(script).not.toContain(hostile);
    expect(script).not.toContain("seorak");
    // And the hostile value is its own argument, byte for byte, unquoted and
    // unescaped, because nothing will ever parse it.
    expect(args).toContain(hostile);
  });

  it("sends project as title, the catalog label as subtitle, and the sentence as body", async () => {
    await deliverLocalIntervention(fire(), "darwin");
    const [, args] = run.mock.calls[0] as unknown as [string, string[]];
    expect(args.slice(2)).toEqual([
      "Cost spike",
      "This session has spent $12.40, past your $5 budget.",
      "seorak",
    ]);
  });

  it("starts the values with the catalog label, because osascript takes a first one like -work for an option", async () => {
    // An account's own name begins the body and is the title.
    await deliverLocalIntervention(
      fire({ project: "-work", body: "-work 7d usage reached 95%, past your 90% alert." }),
      "darwin",
    );
    const [, args] = run.mock.calls[0]!;
    expect(args[2]).toBe("Cost spike");
    expect(args.slice(3)).toEqual(["-work 7d usage reached 95%, past your 90% alert.", "-work"]);
  });

  it("reports an unsupported platform rather than pretending", async () => {
    expect(await deliverLocalIntervention(fire(), "linux")).toEqual({
      delivered: false,
      reason: "unsupported-platform",
    });
    expect(run).not.toHaveBeenCalled();
  });

  it("never throws when the notifier is missing or fails", async () => {
    run.mockResolvedValueOnce(null);
    expect(await deliverLocalIntervention(fire(), "darwin")).toEqual({
      delivered: false,
      reason: "notifier-failed",
    });

    run.mockResolvedValueOnce({ status: 1, stdout: "" });
    expect(await deliverLocalIntervention(fire(), "darwin")).toEqual({
      delivered: false,
      reason: "notifier-failed",
    });
  });

  it("counts a batch so a silent void is noticeable", async () => {
    expect(
      await deliverLocalInterventions([fire(), fire({ kind: "long_session" })], "darwin"),
    ).toEqual({ delivered: 2, failed: 0, unsupported: false });
    for (const [, , options] of run.mock.calls) expect(options.timeoutMs).toBe(5_000);

    expect(await deliverLocalInterventions([fire()], "win32")).toEqual({
      delivered: 0,
      failed: 1,
      unsupported: true,
    });
  });

  it("coalesces multi-agent bursts above MAX_NOTIFICATIONS_PER_SWEEP into one osascript call", async () => {
    const hostile = 'x" & (do shell script "touch /tmp/pwned") & "';
    const burst = Array.from({ length: 25 }, (_, index) =>
      fire({
        sessionId: `s-${index}`,
        project: hostile,
      }),
    );
    expect(burst.length).toBeGreaterThan(MAX_NOTIFICATIONS_PER_SWEEP);

    const result = await deliverLocalInterventions(burst, "darwin");
    expect(result).toEqual({
      delivered: 25,
      failed: 0,
      unsupported: false,
    });
    const calls = run.mock.calls;
    expect(calls).toHaveLength(1);
    const [command, args] = calls[0] as unknown as [string, string[]];
    expect(command).toBe("osascript");
    expect(args[1]).not.toContain(hostile);
    expect(args[2]).toBe("Cost spike");
    expect(args[4]).toBe(hostile);
  });

  it("names Dashboard Footprint in an alert about it, which osascript cannot link to", async () => {
    const memory = fire({
      kind: "machine_memory",
      project: "This machine",
      signalLabel: "Memory pressure",
      body: "Available memory dropped to 3.1 GiB, below the 4 GiB reserve.",
      deepLink: "seorak://footprint",
    });
    expect(await deliverLocalIntervention(memory, "darwin")).toEqual({ delivered: true });
    expect(run).toHaveBeenCalledTimes(1);
    const [command, args] = run.mock.calls[0]!;
    expect(command).toBe("osascript");
    expect(args.slice(2)).toEqual([
      "Memory pressure",
      "Available memory dropped to 3.1 GiB, below the 4 GiB reserve. Open Dashboard Footprint to inspect.",
      "This machine",
    ]);
  });
});

describe("the banners of two ticks", () => {
  /** Notifiers that end only when the test says so. */
  function held() {
    const ends: Array<() => void> = [];
    run.mockImplementation((_command, _args, { signal }) =>
      new Promise((resolve) => {
        if (signal?.aborted) return resolve(null);
        ends.push(() => resolve(shown));
        signal?.addEventListener("abort", () => resolve(null));
      }));
    return ends;
  }
  const bodies = () => run.mock.calls.map(([, args]) => args[3]);

  it("are shown one at a time and in the order they were asked for", async () => {
    const ends = held();
    const banners = new BannerQueue();
    const first = banners.show([fire({ body: "one" }), fire({ body: "two" })]);
    const second = banners.show([fire({ body: "three" })]);

    await vi.waitFor(() => expect(bodies()).toEqual(["one"]));
    ends[0]!();
    await vi.waitFor(() => expect(bodies()).toEqual(["one", "two"]));
    ends[1]!();
    await expect(first).resolves.toEqual({ delivered: 2, failed: 0, unsupported: false });
    await vi.waitFor(() => expect(bodies()).toEqual(["one", "two", "three"]));
    ends[2]!();
    await expect(second).resolves.toEqual({ delivered: 1, failed: 0, unsupported: false });
  });

  it("are still shown when the queue closes, as long as they take less than it waits", async () => {
    const ends = held();
    const banners = new BannerQueue();
    const first = banners.show([fire({ body: "one" }), fire({ body: "two" })]);
    await vi.waitFor(() => expect(bodies()).toEqual(["one"]));
    let closed = false;
    const closing = banners.close(60_000).then(() => { closed = true; });
    ends[0]!();
    await vi.waitFor(() => expect(bodies()).toEqual(["one", "two"]));
    expect(closed).toBe(false);
    ends[1]!();
    await closing;
    await expect(first).resolves.toEqual({ delivered: 2, failed: 0, unsupported: false });
  });

  it("end with the wait, and no other notifier starts", async () => {
    held();
    const banners = new BannerQueue();
    const first = banners.show([fire(), fire()]);
    const second = banners.show([fire()]);
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));

    await banners.close(20);
    await expect(first).resolves.toEqual({ delivered: 0, failed: 2, unsupported: false });
    await expect(second).resolves.toEqual({ delivered: 0, failed: 1, unsupported: false });
    // Whatever was still asked for carried the ended signal, which starts nothing.
    for (const [, , options] of run.mock.calls) expect(options.signal!.aborted).toBe(true);
  });

  it("go on after one that failed outright", async () => {
    const banners = new BannerQueue();
    run.mockRejectedValueOnce(new Error("no process"));
    await expect(banners.show([fire()])).rejects.toThrow("no process");
    await expect(banners.show([fire()])).resolves.toMatchObject({ delivered: 1 });
  });
});
