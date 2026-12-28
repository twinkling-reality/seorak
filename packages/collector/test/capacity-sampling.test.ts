/**
 * What the daemon's planes answer about this machine, against what the synchronous
 * readers answer for the same tools. Both runners are stood in for by one table, so
 * the darwin questions run anywhere, and the clock stands still except where a tool is
 * told to be slow.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { request, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  INTEGRATION_API_VERSION,
  type CapacityReading,
  type LocalIntegrationScope,
  type SessionEvent,
} from "@seorak/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMachineSampler } from "../src/capacity-sampling.ts";
import { createOwnerReadingAdapters, createPlaneReadingAdapters } from "../src/local-chat/reading-adapters.ts";
import { revokeLocalIntegrationCredential } from "../src/local-integration-store.ts";
import { recordLocalSessionPid, writeLocalMachineHourState } from "../src/local-machine-store.ts";
import { createLocalPlaneServer, startLocalPlane } from "../src/local-plane.ts";
import { buildCliPreflight } from "../src/local-readings/cli-preflight.ts";
import {
  LOCAL_OWNER_RESOURCE_READER,
  queryLocalCapacity,
  queryLocalFootprint,
} from "../src/local-resource-queries.ts";
import { appendLocalEvent, appendLocalEvents, openLocalHistory } from "../src/local-store.ts";
import type { LocalHardwareProfile } from "../src/machine-hardware.ts";
import type { CaptureOptions, CaptureResult } from "../src/resources/platform/exec.ts";
import { openResourceStore } from "../src/resources/store.ts";
import { freePort } from "./support/free-port.ts";

type Answer = { status: number; stdout: string } | null;

const tools = vi.hoisted(() => ({
  /** By command line. Null is a tool that never answers: both runners give up on it. */
  answers: {} as Record<string, { status: number; stdout: string } | null>,
  /** Run while the daemon waits for a tool, before it answers. */
  meanwhile: null as ((command: string) => void | Promise<void>) | null,
  waited: [] as string[],
  /** What the daemon last allowed `ps`. */
  psLimits: null as object | null,
  blocked: [] as string[],
}));

function answerFor(command: string): Answer {
  if (!Object.hasOwn(tools.answers, command)) throw new Error(`unexpected tool: ${command}`);
  return tools.answers[command]!;
}

vi.mock("node:os", async (original) => ({
  ...(await original<typeof import("node:os")>()),
  platform: () => "darwin",
}));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawnSync: (file: string, args: readonly string[]) => {
    const command = [file, ...args].join(" ");
    tools.blocked.push(command);
    return answerFor(command) ?? { status: null, stdout: "" };
  },
}));
vi.mock("../src/resources/platform/exec.ts", async (original) => ({
  ...(await original<typeof import("../src/resources/platform/exec.ts")>()),
  runCapture: async (
    file: string,
    args: readonly string[],
    options: CaptureOptions,
  ): Promise<CaptureResult | null> => {
    if (options.signal?.aborted) return null;
    const command = [file, ...args].join(" ");
    tools.waited.push(command);
    if (file === "ps") tools.psLimits = { timeoutMs: options.timeoutMs, maxBytes: options.maxBytes };
    const answer = answerFor(command);
    const ended = new Promise<null>((resolve) =>
      options.signal?.addEventListener("abort", () => resolve(null)));
    return await Promise.race([
      ended,
      (async () => {
        await tools.meanwhile?.(command);
        return options.signal?.aborted ? null : answer;
      })(),
    ]);
  },
}));

const NOW = Date.parse("2026-12-06T21:05:00.000Z");
const REPO = "a".repeat(64);
const PS = "ps -axo pid=,ppid=,rss=,etime=,args=";
const BRAND = "sysctl -n machdep.cpu.brand_string";
const COUNTS = "sysctl -n hw.physicalcpu hw.logicalcpu hw.memsize";
const SWAP = "sysctl -n vm.swapusage";
const iso = (ms: number) => new Date(ms).toISOString();
const printed = (stdout: string, status = 0): Answer => ({ status, stdout });

/** An 18-core Mac with 64 GiB and one session of 400 MB running a 100 MB MCP server. */
const HEALTHY: Record<string, Answer> = {
  [PS]: printed(
    [
      "  500     1  400000  01:06:00 /Users/dev/.local/bin/claude",
      "  501   500  100000     30:00 npm exec @playwright/mcp@latest",
    ].join("\n"),
  ),
  [BRAND]: printed("Apple M5 Max\n"),
  [COUNTS]: printed("18\n18\n68719476736\n"),
  "sysctl -n hw.physicalcpu": printed("18\n"),
  "sysctl -n hw.logicalcpu": printed("18\n"),
  "sysctl -n hw.memsize": printed("68719476736\n"),
  [SWAP]: printed("total = 2048.00M  used = 512.00M  free = 1536.00M\n"),
  "sysctl -n kern.memorystatus_vm_pressure_level": printed("1\n"),
  vm_stat: printed(
    [
      "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
      "Pages free:                            1000000.",
      "Pages inactive:                        1000000.",
      "Pages speculative:                         500.",
      "Pages occupied by compressor:              300.",
    ].join("\n"),
  ),
};

const temporary: string[] = [];
const closing: Array<() => Promise<unknown> | unknown> = [];
let dir: string;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  tools.answers = { ...HEALTHY };
  tools.meanwhile = null;
  forgetTheMachine();
  dir = mkdtempSync(join(tmpdir(), "seorak-capacity-sampling-"));
  temporary.push(dir);
  seed(dir);
});

afterEach(async () => {
  for (const close of closing.splice(0)) await close();
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** The hardware profile is remembered for the life of the process, so each test starts one of its own. */
let remembered: LocalHardwareProfile | null | undefined;
vi.mock("../src/machine-hardware.ts", async (original) => {
  const actual = await original<typeof import("../src/machine-hardware.ts")>();
  return {
    ...actual,
    rememberedMachineHardwareProfile: () => remembered,
    rememberMachineHardwareProfile: (profile: LocalHardwareProfile | null) => {
      remembered = profile;
    },
    getMachineHardwareProfile: () => actual.readMachineHardwareProfile(),
  };
});
function forgetTheMachine(): void {
  remembered = undefined;
  tools.waited = [];
  tools.blocked = [];
}

function started(sessionId: string, at: string): SessionEvent {
  return {
    kind: "session.start",
    eventId: `${sessionId}-start`,
    sessionId,
    at,
    repoId: REPO,
    repoLabel: "alpha",
    agent: "claude-code",
    agentVersion: "1.0.0",
  };
}

function seed(directory: string): void {
  appendLocalEvents([started("s-1", iso(NOW - 60 * 60_000)), started("s-2", iso(NOW - 60_000))], directory, NOW);
  recordLocalSessionPid(
    { sessionId: "s-1", pid: 500, startedAtMs: NOW - 66 * 60_000, source: "hook" },
    { directory, nowMs: NOW, replaceExisting: true },
  );
  writeLocalMachineHourState(
    "2026-12-06T21",
    JSON.stringify({ version: 1, latestSwapUsedBytes: 1024 ** 3, closedWindows: [], activeWindow: null }),
    { directory, nowMs: NOW - 5 * 60_000 },
  );
  writeLocalMachineHourState(
    "2026-12-06T22",
    JSON.stringify({ version: 1, latestSwapUsedBytes: null, closedWindows: [], activeWindow: null }),
    { directory, nowMs: NOW - 5_000 },
  );
  const ledger = openResourceStore({ directory });
  if (!ledger.ok) throw new Error(ledger.reason);
  ledger.store.writeState("pass", { completedAt: iso(NOW) }, iso(NOW));
  ledger.store.close();
}

async function plane(): Promise<string> {
  const server: Server = createLocalPlaneServer({
    directory: dir,
    assetsDirectory: null,
    integrationNow: () => new Date(NOW),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closing.push(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

async function issue(base: string, target: "/api/v1" | "/mcp/private") {
  const scopes: LocalIntegrationScope[] = ["resources:read", "footprint:read"];
  const response = await fetch(`${base}/integrations`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({
      apiVersion: INTEGRATION_API_VERSION,
      audience: `${base}${target}`,
      scopes,
      expiresAt: iso(NOW + 24 * 60 * 60_000),
      rateLimit: { requestsPerMinute: 60, burst: 60 },
    }),
  });
  return (await response.json()) as { secret: string; credentialRef: string };
}

async function withMcp<T>(base: string, secret: string, use: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client(
    { name: "seorak-capacity-sampling-test", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp/private`), {
        authProvider: { token: async () => secret },
      }),
    );
    return await use(client);
  } finally {
    await client.close();
  }
}

/** The load averages and the free disk are this machine's own and move between two readings. */
function steady<T>(value: T): T {
  return JSON.parse(
    JSON.stringify(value, (key, inner: unknown) =>
      ["load1m", "latestLoad1m", "volumeFreeBytes"].includes(key) && typeof inner === "number" ? "a number" : inner),
  ) as T;
}

const get = async (base: string, path: string, secret?: string): Promise<{ status: number; body: any }> => {
  const response = await fetch(`${base}${path}`, secret === undefined ? {} : { headers: { authorization: `Bearer ${secret}` } });
  return { status: response.status, body: await response.json() };
};

describe("what the daemon answers about the machine", () => {
  const slow = async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
  };
  it.each<[string, Record<string, Answer>, (() => Promise<void>) | null]>([
    ["every tool answers", {}, null],
    ["every tool answers late", {}, slow],
    ["ps fails", { [PS]: printed("  500     1  400000  01:06:00 claude", 1) }, null],
    ["ps hangs", { [PS]: null }, null],
    ["vm_stat fails", { vm_stat: printed("", 1) }, null],
    ["vm_stat hangs", { vm_stat: null }, null],
    ["swap is unread", { [SWAP]: null }, null],
    ["the pressure level is unread", { "sysctl -n kern.memorystatus_vm_pressure_level": null }, null],
    ["the brand is unread", { [BRAND]: null }, null],
    ["the counts have to be asked one by one", { [COUNTS]: printed("18\n", 1) }, null],
    ["no count can be read", {
      [COUNTS]: null,
      "sysctl -n hw.physicalcpu": null,
      "sysctl -n hw.logicalcpu": printed("", 1),
      "sysctl -n hw.memsize": null,
    }, null],
    ["nothing answers", Object.fromEntries(Object.keys(HEALTHY).map((command) => [command, null])), null],
  ])("is what the synchronous readers answer when %s", async (_when, broken, meanwhile) => {
    tools.answers = { ...HEALTHY, ...broken };
    const at = { directory: dir, now: new Date(NOW) };
    const capacity = queryLocalCapacity(LOCAL_OWNER_RESOURCE_READER, { sessions: 3 }, at);
    const footprint = queryLocalFootprint(LOCAL_OWNER_RESOURCE_READER, {}, at);
    const preflight = buildCliPreflight({ directory: dir, repoId: null, nowMs: NOW });
    const terminalChat = createOwnerReadingAdapters({ directory: dir, merges: { byRepo: {} } }, NOW);
    const chat = {
      capacity: await terminalChat.getCapacity!(),
      footprint: await terminalChat.getFootprint!(),
      preflight: await terminalChat.getPreflight!(null),
    };
    expect(capacity.reading).not.toBeNull();

    const base = await plane();
    const api = await issue(base, "/api/v1");
    const mcp = await issue(base, "/mcp/private");
    forgetTheMachine();
    tools.meanwhile = meanwhile;

    expect(steady((await get(base, "/capacity?sessions=3")).body)).toEqual(steady(capacity.reading));
    expect((await get(base, "/footprint")).body).toEqual(footprint.footprint);
    expect(steady((await get(base, "/preflight")).body)).toEqual(steady(preflight));
    expect(steady((await get(base, "/api/v1/capacity?sessions=3", api.secret)).body)).toEqual(steady(capacity));
    expect((await get(base, "/api/v1/footprint", api.secret)).body).toEqual(footprint);
    const answers = await withMcp(base, mcp.secret, async (client) => ({
      capacity: (await client.callTool({ name: "capacity_check", arguments: { sessions: 3 } })).structuredContent,
      footprint: (await client.callTool({ name: "machine_footprint", arguments: {} })).structuredContent,
    }));
    expect(steady(answers.capacity)).toEqual(steady(capacity));
    expect(answers.footprint).toEqual(footprint);
    const planeChat = createPlaneReadingAdapters({ directory: dir, merges: { byRepo: {} } }, NOW, {
      readCapacity: createMachineSampler().readCapacity,
      readMachinePosture: createMachineSampler().readPosture,
    });
    expect(steady({
      capacity: await planeChat.getCapacity!(),
      footprint: await planeChat.getFootprint!(),
      preflight: await planeChat.getPreflight!(null),
    })).toEqual(steady(chat));
    // And nothing of it held up the thread.
    expect(tools.blocked).toEqual([]);
  });

  it("reads the machine for the plane's own chat without blocking", async () => {
    const base = await plane();
    forgetTheMachine();
    const response = await fetch(`${base}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({ message: "What is my current memory and capacity verdict?" }),
    });
    expect(response.status).toBe(200);
    expect(tools.waited).toContain(PS);
    expect(tools.blocked).toEqual([]);
  });

  it("runs each tool once for requests that come together, and again for the next", async () => {
    const base = await plane();
    forgetTheMachine();
    let letGo!: () => void;
    const held = new Promise<void>((resolve) => { letGo = resolve; });
    tools.meanwhile = (command) => (command === PS ? held : undefined);
    const together = Array.from({ length: 5 }, (_, index) => get(base, `/capacity?sessions=${index + 1}`));
    await vi.waitFor(() => expect(tools.waited).toContain(PS));
    // The data plane goes on meanwhile.
    expect((await get(base, "/health")).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 50));
    letGo();
    expect((await Promise.all(together)).map(({ body }) => body.requested)).toEqual([1, 2, 3, 4, 5]);
    expect(tools.waited.filter((command) => command === PS)).toHaveLength(1);
    // Whole command lines, so more bytes than the machine watch takes, but no more time.
    expect(tools.psLimits).toEqual({ timeoutMs: 3_000, maxBytes: 16 * 1024 * 1024 });
    await get(base, "/capacity");
    expect(tools.waited.filter((command) => command === PS)).toHaveLength(2);
  });

  it("asks the machine nothing that it does not have to", async () => {
    const base = await plane();
    forgetTheMachine();
    expect((await get(base, "/capacity?sessions=0")).status).toBe(400);
    expect((await get(base, "/footprint?projectRef=x")).status).toBe(400);
    appendLocalEvent({
      kind: "machine.load",
      eventId: "load",
      sessionId: "machine:dev",
      at: iso(NOW - 60_000),
      deviceId: "dev",
      bucket: "2026-12-06T21:00:00.000Z",
      hardware: { chip: null, physicalCores: 18, logicalCores: 18, memoryBytes: 1024 ** 3, platform: "darwin", arch: "arm64" },
      latestLoad1m: 4,
      latestSwapUsedBytes: null,
      observedSeconds: 600,
      saturatedSeconds: 0,
      peakLoad1m: 4,
      peakAt: iso(NOW - 60_000),
      peakSwapBytes: null,
      unattributedCoreSeconds: 0,
      byProject: [],
      byAgent: [],
      saturationWindows: [],
    }, dir);
    expect((await get(base, "/preflight")).body.machine).toMatchObject({ observed: true, latestLoad1m: 4 });
    expect(tools.waited).toEqual([]);
  });

  it("samples nothing for a preflight when the machine observer is switched off", async () => {
    vi.stubEnv("SEORAK_MACHINE", "0");
    try {
      const base = await plane();
      forgetTheMachine();
      expect((await get(base, "/preflight")).body.machine.observed).toBe(false);
      expect(tools.waited).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("a machine that takes its time", () => {
  /** What a session writes, and the seconds that pass, while `ps` runs. */
  function whilePsRuns(seconds: number, write: () => void = () => {}): void {
    let done = false;
    tools.meanwhile = (command) => {
      if (command !== PS && command !== SWAP) return;
      if (done) return;
      done = true;
      write();
      vi.setSystemTime(Date.now() + seconds * 1_000);
    };
  }

  it("dates the reading by when it was asked, and counts what was captured meanwhile", async () => {
    whilePsRuns(4, () => appendLocalEvent(started("s-3", iso(NOW + 2_000)), dir));
    const reading = await createMachineSampler().readCapacity({
      requested: 1, reclaimableSafeBytes: null, directory: dir, nowMs: NOW,
    });
    expect(reading.observedAt).toBe(iso(NOW));
    expect(reading.sessions.live).toBe(3);
  });

  it("dates it by the run it joined, which began before it was asked", async () => {
    const sampler = createMachineSampler();
    const input = { requested: 1, reclaimableSafeBytes: null, directory: dir };
    let letGo!: () => void;
    tools.meanwhile = (command) => (command === PS ? new Promise<void>((resolve) => { letGo = resolve; }) : undefined);
    const first = sampler.readCapacity({ ...input, nowMs: NOW });
    await vi.waitFor(() => expect(letGo).toBeDefined());
    vi.setSystemTime(NOW + 3_000);
    const second = sampler.readCapacity({ ...input, nowMs: NOW + 3_000 });
    letGo();
    expect((await first).observedAt).toBe(iso(NOW));
    expect((await second).observedAt).toBe(iso(NOW));
  });

  it("still knows a session's process by its start when ps was slow", async () => {
    whilePsRuns(60);
    tools.answers[PS] = printed("  500     1  400000  01:07:00 /Users/dev/.local/bin/claude");
    const reading: CapacityReading = await createMachineSampler().readCapacity({
      requested: 1, reclaimableSafeBytes: null, directory: dir, nowMs: NOW,
    });
    expect(reading.sessions.perSessionMemoryBytes).toBe(400_000 * 1024);
  });

  it("keeps a session that was heard from meanwhile in the preflight", async () => {
    const base = await plane();
    forgetTheMachine();
    whilePsRuns(4, () => appendLocalEvent({ ...started("s-1", iso(NOW + 2_000)), eventId: "s-1-again" }, dir));
    const { body } = await get(base, "/preflight");
    expect(tools.waited).toContain(SWAP);
    expect(body.activeSessions.map(({ sessionId }: { sessionId: string }) => sessionId).sort()).toEqual(["s-1", "s-2"]);
  });

  it("refuses a credential that was revoked while the machine was read", async () => {
    const base = await plane();
    const api = await issue(base, "/api/v1");
    const mcp = await issue(base, "/mcp/private");
    forgetTheMachine();
    const revokeAtPs = (credentialRef: string) => {
      tools.meanwhile = (command) => {
        if (command === PS) revokeLocalIntegrationCredential(credentialRef.slice("icr_".length), { directory: dir, nowMs: NOW });
      };
    };
    revokeAtPs(api.credentialRef);
    expect(await get(base, "/api/v1/capacity", api.secret)).toEqual({ status: 401, body: { error: "unauthorized" } });
    revokeAtPs(mcp.credentialRef);
    const refused = await withMcp(base, mcp.secret, (client) => client.callTool({ name: "machine_footprint", arguments: {} }));
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent).toBeUndefined();
  });
});

describe("a plane that closes while the machine is read", () => {
  async function running() {
    const port = await freePort();
    return await startLocalPlane({
      directory: dir, assetsDirectory: null, port, integrationNow: () => new Date(NOW),
    });
  }
  function auditRows(): unknown[] {
    const database = openLocalHistory(dir);
    try {
      return database
        .prepare("SELECT operation, http_status FROM local_integration_query_audit")
        .all()
        .map((row) => ({ ...(row as object) }));
    } finally {
      database.close();
    }
  }

  it("ends the tools, starts no other and still answers", async () => {
    const local = await running();
    const api = await issue(local.url, "/api/v1");
    forgetTheMachine();
    tools.meanwhile = (command) =>
      command === PS || command === "vm_stat" ? new Promise<void>(() => {}) : undefined;
    const waiting = get(local.url, "/api/v1/capacity", api.secret);
    await vi.waitFor(() => expect(tools.waited).toContain(PS));
    await local.close();
    expect(auditRows()).toEqual([{ operation: "capacity_check", http_status: 200 }]);
    expect((await waiting).body.reading).toMatchObject({ verdict: "unknown", observedAt: null });
    // vm_stat came back with nothing, and the question after it was never asked.
    expect(tools.waited).not.toContain("sysctl -n kern.memorystatus_vm_pressure_level");
  });

  it("has written what a client that left had asked for before it is closed", async () => {
    const local = await running();
    const mcp = await issue(local.url, "/mcp/private");
    forgetTheMachine();
    let letGo!: () => void;
    tools.meanwhile = (command) =>
      command === PS ? new Promise<void>((resolve) => { letGo = resolve; }) : undefined;
    // The older protocol, whose answer takes a few turns more to put together.
    const { hostname, port } = new URL(local.url);
    const asked = request({
      hostname, port, agent: false, path: "/mcp/private", method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${mcp.secret}`,
      },
    });
    asked.on("error", () => {});
    asked.end(JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "capacity_check", arguments: {} },
    }));
    await vi.waitFor(() => expect(letGo).toBeDefined());
    asked.destroy();
    local.server.closeAllConnections();
    await new Promise((resolve) => setTimeout(resolve, 30));
    letGo();
    await local.close();
    const atClose = auditRows();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(atClose).toEqual(auditRows());
    expect(atClose).toContainEqual({ operation: "capacity_check", http_status: 200 });
  });

  it("tells only its caller when closing fails, and ends no process with it", async () => {
    let failing = false;
    const port = await freePort();
    const local = await startLocalPlane({
      directory: dir,
      assetsDirectory: null,
      port,
      integrationNow: () => {
        if (failing) throw new Error("the clean-up failed");
        return new Date(NOW);
      },
    });
    // The credential is made and its answer is lost, so closing has to revoke it.
    local.server.prependListener("request", (_req, res) => {
      res.end = () => {
        failing = true;
        return res.destroy();
      };
    });
    await expect(issue(local.url, "/api/v1")).rejects.toThrow();
    const unheard: unknown[] = [];
    const listener = (reason: unknown) => unheard.push(reason);
    process.on("unhandledRejection", listener);
    try {
      await expect(local.close()).rejects.toThrow("the clean-up failed");
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      process.off("unhandledRejection", listener);
    }
    expect(unheard).toEqual([]);
  });
});
