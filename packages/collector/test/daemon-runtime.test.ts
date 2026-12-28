import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { CompactSyncBatch, SessionEvent } from "@seorak/types";
import { readAccountQuotaCache } from "../src/account-quota-probe.ts";
import { addOrUpdateAccountProfile } from "../src/accounts-registry.ts";
import {
  activateCollectorState,
  beginCollectorPurge,
  claimCollectorState,
  resolveCollectorLifecyclePaths,
} from "../src/collector-lifecycle.ts";
import { EVENT_LOG_COMPACTION_BYTES } from "../src/event-log.ts";
import { appendLocalEvent, openLocalHistory } from "../src/local-store.ts";
import { selfHostedCredentialPath } from "../src/paths.ts";
import { mintSelfHostedCredential } from "../src/plane-binding.ts";
import { freePort } from "./support/free-port.ts";
import { managedCellAnswer } from "./support/managed-cell.ts";
import { localHistoryFixture } from "./support/local-history-fixture.ts";
import { makeRepo } from "./support/temp-repos.ts";

const children = new Set<ChildProcess>();
const directories: string[] = [];

afterEach(() => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  children.clear();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

async function waitFor(
  predicate: () => boolean,
  child: ChildProcess,
  output: () => string,
): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`daemon exited before readiness\n${output()}`);
    }
    await delay(20);
  }
  throw new Error(`daemon readiness timed out\n${output()}`);
}

function positiveNumberFile(path: string): boolean {
  try {
    return Number(readFileSync(path, "utf8")) > 0;
  } catch {
    return false;
  }
}

function waitForExit(
  child: ChildProcess,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("daemon did not exit after SIGTERM"));
    }, 10_000);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

describe("foreground daemon process", () => {
  it("refuses to recreate state after a completed or pending purge", async () => {
    const directory = mkdtempSync(join(tmpdir(), "seorak-daemon-purged-"));
    const control = mkdtempSync(join(tmpdir(), "seorak-daemon-control-"));
    directories.push(directory, control);
    const lifecycle = resolveCollectorLifecyclePaths(directory, {
      controlDir: control,
    });
    claimCollectorState(lifecycle, { controlDir: control });
    activateCollectorState(lifecycle);
    beginCollectorPurge(lifecycle);

    let stderr = "";
    const child = spawn(
      process.execPath,
      [
        "--experimental-strip-types",
        "--no-warnings=ExperimentalWarning",
        fileURLToPath(new URL("../bin/daemon.mjs", import.meta.url)),
      ],
      {
        cwd: directory,
        env: {
          ...process.env,
          SEORAK_DIR: directory,
          SEORAK_CONTROL_DIR: control,
        },
        stdio: ["ignore", "ignore", "pipe"],
      },
    );
    children.add(child);
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (value: string) => {
      stderr += value;
    });
    const exited = await waitForExit(child);
    expect(exited).toEqual({ code: 1, signal: null });
    expect(stderr).toContain("collector capture is disabled after purge");
    expect(existsSync(join(directory, "heartbeat"))).toBe(false);
    expect(existsSync(lifecycle.daemonOwner)).toBe(false);
  });

  it("waits on a history from a newer Seorak instead of ending, and says so once", async () => {
    const directory = mkdtempSync(join(tmpdir(), "seorak-daemon-newer-"));
    const control = mkdtempSync(join(tmpdir(), "seorak-daemon-control-"));
    directories.push(directory, control);
    const lifecycle = resolveCollectorLifecyclePaths(directory, { controlDir: control });
    claimCollectorState(lifecycle, { controlDir: control });
    activateCollectorState(lifecycle);
    openLocalHistory(directory).close();
    const history = join(directory, "history.sqlite");
    const database = new DatabaseSync(history);
    database.exec("PRAGMA user_version = 9999");
    database.close();
    // Its import would open the history, and launchd would start a daemon that ends anew.
    const log = join(directory, "events.jsonl");
    writeFileSync(log, "{}\n");
    const before = readFileSync(history);
    let output = "";
    const child = spawn(
      process.execPath,
      [
        "--experimental-strip-types",
        "--no-warnings=ExperimentalWarning",
        fileURLToPath(new URL("../bin/daemon.mjs", import.meta.url)),
      ],
      {
        cwd: directory,
        env: {
          ...process.env,
          HOME: directory,
          SEORAK_DIR: directory,
          SEORAK_CONTROL_DIR: control,
          SEORAK_LOCAL_PLANE: "0",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    children.add(child);
    for (const stream of [child.stdout!, child.stderr!]) {
      stream.setEncoding("utf8").on("data", (text: string) => void (output += text));
    }
    await waitFor(() => positiveNumberFile(join(directory, "heartbeat")), child, () => output);
    await delay(300);
    expect(output.trim()).toBe(
      "[seorak/collector] this history is from a newer Seorak, and this version cannot read or add to it. Install the newest version and run its setup. Until then nothing is recorded.",
    );
    expect(readFileSync(history).equals(before)).toBe(true);
    expect(readFileSync(log, "utf8")).toBe("{}\n");
    child.kill("SIGTERM");
    expect(await waitForExit(child)).toEqual({ code: 0, signal: null });
    expect(existsSync(lifecycle.daemonOwner)).toBe(false);
  });

  it("boots against a worker, owns its state files, and drains before SIGTERM exit", async () => {
    const requests: string[] = [];
    const server = createServer((request, response) => {
      requests.push(request.url ?? "");
      // As a worker from before compact sync answers.
      response.statusCode = request.url === "/sync/health" ? 404 : 200;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ capture: {} }));
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("test worker did not bind a TCP port");
    }

    const directory = mkdtempSync(join(tmpdir(), "seorak-daemon-runtime-"));
    directories.push(directory);
    let stdout = "";
    let stderr = "";
    const child = spawn(
      process.execPath,
      [
        "--experimental-strip-types",
        "--no-warnings=ExperimentalWarning",
        fileURLToPath(new URL("../bin/daemon.mjs", import.meta.url)),
      ],
      {
        cwd: directory,
        env: {
          ...process.env,
          SEORAK_DIR: directory,
          SEORAK_WORKER_URL: `http://127.0.0.1:${address.port}`,
          SEORAK_CODEX: "0",
          // These cases are about capture and shipping. The loopback plane binds
          // a real port, so leaving it on would couple parallel daemon spawns
          // to each other through it; local-plane.test.ts covers it directly.
          SEORAK_LOCAL_PLANE: "0",
          SEORAK_MOMENTUM: "0",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    children.add(child);
    child.stdout!.setEncoding("utf8");
    child.stderr!.setEncoding("utf8");
    child.stdout!.on("data", (value: string) => {
      stdout += value;
    });
    child.stderr!.on("data", (value: string) => {
      stderr += value;
    });

    try {
      await waitFor(
        () =>
          positiveNumberFile(join(directory, "heartbeat")) &&
          existsSync(join(directory, "events.jsonl")) &&
          requests.includes("/settings"),
        child,
        () => stdout + stderr,
      );
      expect(
        Number(readFileSync(join(directory, "heartbeat"), "utf8")),
      ).toBeGreaterThan(0);
      expect(stdout).toContain("[seorak/collector] watching");

      const exited = waitForExit(child);
      child.kill("SIGTERM");
      await expect(exited).resolves.toEqual({ code: 0, signal: null });
      expect(stderr).toBe("");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("says once in its log, and in seorak status, that a managed copy lacks a record", async () => {
    const directory = mkdtempSync(join(tmpdir(), "seorak-daemon-withheld-"));
    directories.push(directory);
    const [fine, tab] = ["atlas", "two\twords"].map((repoLabel, index): SessionEvent => ({
      kind: "session.start",
      eventId: `start-${index}`,
      sessionId: `session-${index}`,
      at: new Date(Date.now() - 3 * 60 * 60_000).toISOString(),
      repoId: "a".repeat(64),
      repoLabel,
      agent: "claude-code",
      agentVersion: "1.0.0",
    }));
    for (const event of [fine!, tab!]) appendLocalEvent(event, directory, Date.now() - 60 * 60_000);

    const sent: CompactSyncBatch[] = [];
    const server = createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += String(chunk);
      const answer = managedCellAnswer(request.url ?? "", request.method, body, Date.now(), sent);
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(answer ?? { capture: {} }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const env = {
      ...process.env,
      HOME: directory,
      SEORAK_DIR: directory,
      SEORAK_WORKER_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      SEORAK_CODEX: "0",
      SEORAK_LOCAL_PLANE: "0",
      SEORAK_MOMENTUM: "0",
    };
    const bin = (name: string): string => fileURLToPath(new URL(`../bin/${name}`, import.meta.url));
    let stderr = "";
    const child = spawn(process.execPath, ["--no-warnings", bin("daemon.mjs")], {
      cwd: directory,
      env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    children.add(child);
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (value: string) => {
      stderr += value;
    });
    try {
      const statusPath = join(directory, "shipping-status.json");
      const isCaughtUp = () =>
        existsSync(statusPath) && readFileSync(statusPath, "utf8").includes('"managed"');
      await waitFor(isCaughtUp, child, () => stderr);
      const settled = readFileSync(statusPath, "utf8");
      appendFileSync(join(directory, "events.jsonl"), "\n");
      await waitFor(() => readFileSync(statusPath, "utf8") !== settled, child, () => stderr);
      expect(sent.flatMap((batch) => batch.sessions.map((row) => row.streamId))).toEqual(["session-0"]);
      expect(stderr.match(/1 local record\(s\) do not fit the managed sync protocol/g)).toHaveLength(1);

      const status = spawn(process.execPath, ["--no-warnings", bin("seorak.mjs"), "status"], {
        env,
        stdio: ["ignore", "pipe", "ignore"],
      });
      children.add(status);
      let lines = "";
      status.stdout!.on("data", (value) => {
        lines += String(value);
      });
      await once(status, "close");
      expect(lines).toContain("managed sync runs, but some local records do not fit its protocol");
    } finally {
      const exited = waitForExit(child);
      child.kill("SIGTERM");
      await exited;
      server.close();
    }
  });

  it("says in seorak status that a first import runs, and how far it is, before the dashboard is up", async () => {
    const directory = mkdtempSync(join(tmpdir(), "seorak-daemon-import-"));
    directories.push(directory);
    const lines = Array.from({ length: 4_000 }, (_, index) =>
      JSON.stringify({
        kind: "session.end",
        eventId: `old-${index}`,
        sessionId: `session-${index}`,
        at: new Date(Date.now() - 60 * 60_000).toISOString(),
        reason: "other",
      }),
    );
    writeFileSync(join(directory, "events.jsonl"), `${lines.join("\n")}\n`);
    // What the daemon before an upgrade left behind, too old for a living one.
    const beat = join(directory, "heartbeat");
    writeFileSync(beat, String(Date.now() - 10 * 60_000));
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: directory,
      SEORAK_DIR: directory,
      SEORAK_CODEX: "0",
      SEORAK_LOCAL_PLANE: "0",
      SEORAK_MOMENTUM: "0",
    };
    delete env.SEORAK_WORKER_URL;
    const bin = (name: string): string => fileURLToPath(new URL(`../bin/${name}`, import.meta.url));
    const status = async (): Promise<string> => {
      const child = spawn(process.execPath, ["--no-warnings", bin("seorak.mjs"), "status"], {
        env,
        stdio: ["ignore", "pipe", "ignore"],
      });
      children.add(child);
      let printed = "";
      child.stdout!.on("data", (value) => {
        printed += String(value);
      });
      await once(child, "close");
      return printed;
    };
    let output = "";
    const child = spawn(process.execPath, ["--no-warnings", bin("daemon.mjs")], {
      cwd: directory,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.add(child);
    for (const stream of [child.stdout!, child.stderr!]) stream.on("data", (value) => (output += String(value)));

    await waitFor(() => Number(readFileSync(beat, "utf8")) > Date.now() - 60_000, child, () => output);
    child.kill("SIGSTOP");
    try {
      const during = await status();
      expect(during).toMatch(/✓ daemon: alive, importing earlier events, [1-9]\d? % done \(heartbeat .* ago\)/);
      expect(during).toContain("the dashboard opens when the import is done");
      expect(during).not.toContain("http://127.0.0.1:");
      expect(output).not.toContain("watching");
    } finally {
      child.kill("SIGCONT");
    }
    await waitFor(() => /^\d+$/.test(readFileSync(beat, "utf8")), child, () => output);
    expect(output).toContain(`imported ${lines.length} legacy event(s)`);
    const after = await status();
    expect(after).toMatch(/✓ daemon: alive \(heartbeat .* ago\)/);
    expect(after).toContain("dashboard at http://127.0.0.1:");
    const exited = waitForExit(child);
    child.kill("SIGTERM");
    await exited;
  });

  it("aborts a hung startup settings request and exits cleanly on SIGTERM", async () => {
    const server = createServer(() => {
      // Deliberately never respond. Shutdown must abort this startup request.
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("test worker did not bind a TCP port");
    }

    const directory = mkdtempSync(join(tmpdir(), "seorak-daemon-stop-"));
    directories.push(directory);
    let stderr = "";
    const child = spawn(
      process.execPath,
      [
        "--experimental-strip-types",
        "--no-warnings=ExperimentalWarning",
        fileURLToPath(new URL("../bin/daemon.mjs", import.meta.url)),
      ],
      {
        cwd: directory,
        env: {
          ...process.env,
          SEORAK_DIR: directory,
          SEORAK_WORKER_URL: `http://127.0.0.1:${address.port}`,
          SEORAK_CODEX: "0",
          // These cases are about capture and shipping. The loopback plane binds
          // a real port, so leaving it on would couple parallel daemon spawns
          // to each other through it; local-plane.test.ts covers it directly.
          SEORAK_LOCAL_PLANE: "0",
          SEORAK_MOMENTUM: "0",
        },
        stdio: ["ignore", "ignore", "pipe"],
      },
    );
    children.add(child);
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (value: string) => {
      stderr += value;
    });

    try {
      await waitFor(
        () => existsSync(join(directory, "heartbeat")),
        child,
        () => stderr,
      );
      const exited = waitForExit(child);
      child.kill("SIGTERM");
      await expect(exited).resolves.toEqual({ code: 0, signal: null });
      expect(stderr).toBe("");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("persists a proven schema block without reading or posting the queue", async () => {
    const requests: Array<{ method: string; url: string }> = [];
    const server = createServer((request, response) => {
      requests.push({
        method: request.method ?? "",
        url: request.url ?? "",
      });
      // As a worker from before compact sync answers.
      response.statusCode = request.url === "/sync/health" ? 404 : 200;
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify(
          request.url === "/health"
            ? {
                ok: true,
                eventIngest: {
                  currentSchemaVersion: 2,
                  acceptedSchemaVersions: [2],
                },
              }
            : { capture: {} },
        ),
      );
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("test worker did not bind a TCP port");
    }

    const directory = mkdtempSync(join(tmpdir(), "seorak-daemon-schema-"));
    directories.push(directory);
    const eventLine = `${JSON.stringify({
      kind: "session.prompt",
      eventId: "event-1",
      sessionId: "session-1",
      at: "2026-07-29T12:00:00.000Z",
    })}\n`;
    writeFileSync(join(directory, "events.jsonl"), eventLine, "utf8");
    let stderr = "";
    const child = spawn(
      process.execPath,
      [
        "--experimental-strip-types",
        "--no-warnings=ExperimentalWarning",
        fileURLToPath(new URL("../bin/daemon.mjs", import.meta.url)),
      ],
      {
        cwd: directory,
        env: {
          ...process.env,
          SEORAK_DIR: directory,
          SEORAK_WORKER_URL: `http://127.0.0.1:${address.port}`,
          SEORAK_CODEX: "0",
          // These cases are about capture and shipping. The loopback plane binds
          // a real port, so leaving it on would couple parallel daemon spawns
          // to each other through it; local-plane.test.ts covers it directly.
          SEORAK_LOCAL_PLANE: "0",
          SEORAK_MOMENTUM: "0",
        },
        stdio: ["ignore", "ignore", "pipe"],
      },
    );
    children.add(child);
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (value: string) => {
      stderr += value;
    });

    try {
      const statusPath = join(directory, "shipping-status.json");
      await waitFor(
        () => existsSync(statusPath),
        child,
        () => stderr,
      );
      expect(JSON.parse(readFileSync(statusPath, "utf8"))).toMatchObject({
        schemaVersion: 2,
        state: "blocked",
        protocol: {
          code: "unsupported_schema_version",
          emittedSchemaVersion: 1,
          workerAcceptedSchemaVersions: [2],
        },
      });
      expect(
        requests.filter(
          (request) =>
            request.method === "POST" && request.url === "/events",
        ),
      ).toEqual([]);
      expect(readFileSync(join(directory, "events.jsonl"), "utf8")).toBe(
        eventLine,
      );
      expect(existsSync(join(directory, "events.offset"))).toBe(false);

      const exited = waitForExit(child);
      child.kill("SIGTERM");
      await expect(exited).resolves.toEqual({ code: 0, signal: null });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("exits cleanly when SIGTERM lands DURING startup", async () => {
    /**
     * The race this pins: shutdown used to clear a fixed list of variables, which
     * is only correct once startup has finished assigning them. A signal arriving
     * mid-boot found `undefined` for the file watcher and the interval timers,
     * which were then created moments later with nobody left to clear them — so
     * the process kept a live `fs.watch` handle and two intervals and never
     * exited. launchd and `seorak stop` both land in exactly that window.
     *
     * Measured before the fix: roughly one hang in three. This kills the daemon
     * as early as the spawn allows, which is the widest the window gets.
     */
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const directory = mkdtempSync(join(tmpdir(), "seorak-daemon-early-"));
      directories.push(directory);
      const env = { ...process.env };
      delete env.SEORAK_WORKER_URL;
      delete env.SEORAK_INGEST_KEY;
      delete env.SEORAK_READ_KEY;
      const child = spawn(
        process.execPath,
        [
          "--experimental-strip-types",
          "--no-warnings=ExperimentalWarning",
          fileURLToPath(new URL("../bin/daemon.mjs", import.meta.url)),
        ],
        {
          cwd: directory,
          env: {
            ...env,
            SEORAK_DIR: directory,
            SEORAK_CODEX: "0",
            SEORAK_MOMENTUM: "0",
            SEORAK_LOCAL_PLANE: "0",
          },
          stdio: ["ignore", "ignore", "ignore"],
        },
      );
      children.add(child);
      // Staggered so the signal lands at a different point in the boot sequence
      // each time rather than always the same one.
      await delay(attempt * 120);
      const exited = waitForExit(child);
      child.kill("SIGTERM");
      // The property under test is THAT IT EXITS. Two clean shapes qualify: a
      // graceful `code: 0` once the handler is installed, and a bare
      // `signal: SIGTERM` before it is, which is the default disposition and is
      // equally correct. What must never happen is the third outcome — neither,
      // until `waitForExit`'s deadline fires.
      const result = await exited;
      expect(
        result.code === 0 || result.signal === "SIGTERM",
        `daemon neither exited 0 nor died on the signal: ${JSON.stringify(result)}`,
      ).toBe(true);
    }
  });

  it("serves the local plane and ships NOTHING when no worker is configured", async () => {
    // The account-free install. Capture and the dashboard read path must come
    // up with no worker, no key, and no network — and, just as importantly, the
    // daemon must not spend the machine's day posting to a localhost default
    // nobody asked for.
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const probed = probe.address();
    if (!probed || typeof probed === "string") {
      probe.close();
      throw new Error("could not reserve a local plane port");
    }
    const planePort = probed.port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const directory = mkdtempSync(join(tmpdir(), "seorak-daemon-local-"));
    directories.push(directory);
    const env = { ...process.env };
    // Inheriting a developer's own connection would make this prove nothing.
    delete env.SEORAK_WORKER_URL;
    delete env.SEORAK_INGEST_KEY;
    delete env.SEORAK_READ_KEY;

    let stdout = "";
    let stderr = "";
    const child = spawn(
      process.execPath,
      [
        "--experimental-strip-types",
        "--no-warnings=ExperimentalWarning",
        fileURLToPath(new URL("../bin/daemon.mjs", import.meta.url)),
      ],
      {
        cwd: directory,
        env: {
          ...env,
          SEORAK_DIR: directory,
          SEORAK_LOCAL_PLANE_PORT: String(planePort),
          SEORAK_CODEX: "0",
          SEORAK_MOMENTUM: "0",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    children.add(child);
    child.stdout!.setEncoding("utf8");
    child.stderr!.setEncoding("utf8");
    child.stdout!.on("data", (value: string) => {
      stdout += value;
    });
    child.stderr!.on("data", (value: string) => {
      stderr += value;
    });

    try {
      await waitFor(
        () => stdout.includes("[seorak/collector] local data plane on"),
        child,
        () => stdout + stderr,
      );
      expect(stdout).toContain("local only, no worker configured");

      const res = await fetch(`http://127.0.0.1:${planePort}/data-plane`);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        descriptor: { authority: "local", credentialRequired: false },
      });

      // The compatibility mirror is acknowledged locally, so delivery never
      // enters a retry loop and `seorak status` stays honest about a healthy
      // machine.
      const statusPath = join(directory, "shipping-status.json");
      await waitFor(() => existsSync(statusPath), child, () => stdout + stderr);
      expect(JSON.parse(readFileSync(statusPath, "utf8"))).toMatchObject({
        state: "caught-up",
      });

      const exited = waitForExit(child);
      child.kill("SIGTERM");
      await expect(exited).resolves.toEqual({ code: 0, signal: null });
      expect(stderr).toBe("");
    } finally {
      // The listener is owned by the child; killing it releases the port.
    }
  });
});

/**
 * What a run opened has to be closed by the run itself. A listening server or a
 * timer keeps the process alive, so one that is missed is a daemon that gave up
 * its lease and still holds its port: the next daemon takes the lease and then
 * fails to bind.
 */
describe("a daemon that ends with something still open", () => {
  /** A state folder with both planes configured on ports of their own. */
  async function bothPlanes(): Promise<{ directory: string; env: NodeJS.ProcessEnv }> {
    const directory = mkdtempSync(join(tmpdir(), "seorak-daemon-planes-"));
    const control = mkdtempSync(join(tmpdir(), "seorak-daemon-control-"));
    directories.push(directory, control);
    const cert = join(directory, "cert.pem");
    const key = join(directory, "key.pem");
    execFileSync(
      "openssl",
      [
        "req", "-x509", "-nodes",
        "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
        "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=seorak.test",
      ],
      { stdio: "ignore" },
    );
    mintSelfHostedCredential(selfHostedCredentialPath(directory));
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      SEORAK_DIR: directory,
      SEORAK_CONTROL_DIR: control,
      SEORAK_LOCAL_PLANE_PORT: String(await freePort()),
      SEORAK_SELF_HOSTED_ORIGIN: `https://seorak.test:${await freePort()}`,
      SEORAK_SELF_HOSTED_BIND: "127.0.0.1",
      SEORAK_SELF_HOSTED_TLS_CERT: cert,
      SEORAK_SELF_HOSTED_TLS_KEY: key,
      SEORAK_CODEX: "0",
      SEORAK_MOMENTUM: "0",
    };
    delete env.SEORAK_WORKER_URL;
    delete env.SEORAK_INGEST_KEY;
    delete env.SEORAK_READ_KEY;
    return { directory, env };
  }

  /** Runs a daemon to its end: how it exited, and everything it printed. */
  async function runToExit(
    directory: string,
    env: NodeJS.ProcessEnv,
    preload: string[] = [],
  ): Promise<{ exit: Awaited<ReturnType<typeof waitForExit>>; output: string }> {
    let output = "";
    const child = spawn(
      process.execPath,
      [
        ...preload,
        "--experimental-strip-types",
        "--no-warnings=ExperimentalWarning",
        fileURLToPath(new URL("../bin/daemon.mjs", import.meta.url)),
      ],
      { cwd: directory, env, stdio: ["ignore", "pipe", "pipe"] },
    );
    children.add(child);
    for (const stream of [child.stdout!, child.stderr!]) {
      stream.setEncoding("utf8");
      stream.on("data", (value: string) => {
        output += value;
      });
    }
    const printed = once(child, "close");
    const exit = await waitForExit(child);
    await printed;
    return { exit, output };
  }

  /**
   * SIGTERM while the nth socket is opening. The signal is sent from inside the
   * `listen` call and the socket opens only after the handler ran, so it always
   * lands in the one moment when a plane exists and nobody has been handed it.
   */
  function signalWhileOpening(directory: string, nth: number): string[] {
    const script = join(directory, "signal-while-opening.mjs");
    writeFileSync(script, `
      import { Server } from "node:net";
      const listen = Server.prototype.listen;
      let calls = 0;
      Server.prototype.listen = function (...args) {
        calls += 1;
        if (calls !== ${nth}) return listen.apply(this, args);
        const untilSignalled = setInterval(() => {}, 1_000);
        process.once("SIGTERM", () => setImmediate(() => {
          clearInterval(untilSignalled);
          listen.apply(this, args);
        }));
        process.kill(process.pid, "SIGTERM");
        return this;
      };
    `);
    return ["--import", script];
  }

  it("closes the loopback plane that opened after SIGTERM, and opens no other", async () => {
    const { directory, env } = await bothPlanes();
    const run = await runToExit(directory, env, signalWhileOpening(directory, 1));

    expect(run).toEqual({
      exit: { code: 0, signal: null },
      output: expect.stringContaining("local data plane on"),
    });
    expect(run.output).not.toContain("self-hosted data plane on");
  });

  it("closes the self-hosted plane that opened after SIGTERM", async () => {
    const { directory, env } = await bothPlanes();

    expect(await runToExit(directory, env, signalWhileOpening(directory, 2))).toEqual({
      exit: { code: 0, signal: null },
      output: expect.stringContaining("self-hosted data plane on"),
    });
  });

  it("exits with the failure of a boot that had its planes and timers up", async () => {
    const { directory, env } = await bothPlanes();
    // A log that can be read but not written: its one event waits for a worker
    // that does not answer, and the boot fails right after that first drain,
    // with both planes, the settings timer and the delivery retry running.
    const [event] = localHistoryFixture();
    writeFileSync(join(directory, "events.jsonl"), `${JSON.stringify(event)}\n`, { mode: 0o400 });
    const workerUrl = `http://127.0.0.1:${await freePort()}`;

    expect(await runToExit(directory, { ...env, SEORAK_WORKER_URL: workerUrl })).toEqual({
      exit: { code: 1, signal: null },
      output: expect.stringMatching(/self-hosted data plane on.*fatal/s),
    });
    const status = JSON.parse(readFileSync(join(directory, "shipping-status.json"), "utf8"));
    expect(status).toMatchObject({ state: "retrying" });
  });

  it("ends a machine tick whose ps hangs when SIGTERM comes, and asks ps nothing more", async () => {
    const { directory, env } = await bothPlanes();
    const script = join(directory, "signal-while-ps-hangs.mjs");
    writeFileSync(script, `
      import childProcess from "node:child_process";
      import { syncBuiltinESMExports } from "node:module";
      const { setInterval, setImmediate } = globalThis;
      globalThis.setInterval = (run, everyMs) => setInterval(run, everyMs === 5_001 ? 20 : everyMs);
      const { spawn } = childProcess;
      let asked = 0;
      childProcess.spawn = (file, args, options) => {
        if (file !== "ps") return spawn(file, args, options);
        console.log("asked ps");
        asked += 1;
        if (asked === 1) setImmediate(() => process.kill(process.pid, "SIGTERM"));
        return spawn("sleep", ["60"], options);
      };
      syncBuiltinESMExports();
    `);

    const run = await runToExit(directory, { ...env, SEORAK_MACHINE_POLL_MS: "5001" }, ["--import", script]);
    expect(run.exit).toEqual({ code: 0, signal: null });
    expect(run.output.match(/asked ps/g)).toHaveLength(1);
  });

  it.each(["SIGINT", "SIGTERM"] as const)("ends in good order when a second %s comes while it stops", async (name) => {
    const { directory, env } = await bothPlanes();
    const { daemonOwner } = resolveCollectorLifecyclePaths(directory, {
      controlDir: env.SEORAK_CONTROL_DIR!,
    });
    const scripts = mkdtempSync(join(tmpdir(), "seorak-daemon-script-"));
    directories.push(scripts);
    const script = join(scripts, "signal-twice.mjs");
    writeFileSync(script, `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const signal = () => setImmediate(() => process.kill(process.pid, "${name}"));
      process.once("${name}", signal);
      const { watch } = fs;
      fs.watch = (...args) => {
        signal();
        return watch(...args);
      };
      syncBuiltinESMExports();
    `);
    const run = await runToExit(directory, env, ["--import", script]);
    expect(run.exit).toEqual({ code: 0, signal: null });
    expect(existsSync(daemonOwner)).toBe(false);
  });

  it("ends at once when a signal comes to a stop that has hung for five seconds", async () => {
    const { directory, env } = await bothPlanes();
    const scripts = mkdtempSync(join(tmpdir(), "seorak-daemon-script-"));
    directories.push(scripts);
    const script = join(scripts, "hang-while-stopping.mjs");
    // Closing a plane never answers. The second signal comes at once, the third one late.
    writeFileSync(script, `
      import fs from "node:fs";
      import { Server } from "node:http";
      import { syncBuiltinESMExports } from "node:module";
      Server.prototype.close = function () { return this; };
      const { watch } = fs;
      const signal = (afterMs) => setTimeout(() => {
        console.log("signal " + afterMs);
        process.kill(process.pid, "SIGINT");
      }, afterMs);
      fs.watch = (...args) => {
        for (const afterMs of [0, 100, 5_500]) signal(afterMs);
        return watch(...args);
      };
      syncBuiltinESMExports();
    `);
    const run = await runToExit(directory, env, ["--import", script]);
    expect(run.exit).toEqual({ code: 130, signal: null });
    expect(run.output).toContain("signal 5500");
  });

  it("stops in the middle of a log it is importing, keeps the log, and imports the rest at the next start", async () => {
    const { directory, env } = await bothPlanes();
    // The last line is no event. It makes the log long enough for a daemon without a worker
    // to drop it as soon as it has acknowledged it.
    const [start] = localHistoryFixture();
    const lines = Array.from({ length: 3_000 }, (_, index) =>
      `${JSON.stringify({ ...start, eventId: `imported-${index}` })}\n`,
    );
    const log = join(directory, "events.jsonl");
    writeFileSync(log, `${lines.join("")}${"x".repeat(EVENT_LOG_COMPACTION_BYTES)}\n`);
    const { size } = statSync(log);
    const stored = (): number => {
      const database = openLocalHistory(directory);
      try {
        return (database.prepare("SELECT COUNT(*) AS n FROM local_event").get() as { n: number }).n;
      } finally {
        database.close();
      }
    };
    const script = join(directory, "signal-in-the-import.mjs");
    writeFileSync(script, `
      import { DatabaseSync } from "node:sqlite";
      const { prepare } = DatabaseSync.prototype;
      let signalled = false;
      DatabaseSync.prototype.prepare = function (sql) {
        if (!signalled && sql.includes("INTO local_import_state")) {
          signalled = true;
          process.kill(process.pid, "SIGTERM");
        }
        return prepare.call(this, sql);
      };
    `);
    const stopped = await runToExit(directory, env, ["--import", script]);
    expect(stopped.exit, stopped.output).toEqual({ code: 0, signal: null });
    expect(stored()).toBeGreaterThan(0);
    expect(stored()).toBeLessThan(lines.length);
    expect(statSync(log).size).toBe(size);

    const next = await runToExit(directory, env, signalWhileOpening(directory, 1));
    expect(next.exit, next.output).toEqual({ code: 0, signal: null });
    expect(stored()).toBe(lines.length);
  });

  it("has what a log held in both ledgers before it drops the log", async () => {
    const { directory, env } = await bothPlanes();
    const first = localHistoryFixture().find((event) => event.kind === "session.start");
    const start = { ...first!, at: new Date().toISOString() };
    writeFileSync(
      join(directory, "events.jsonl"),
      `${JSON.stringify(start)}\n${"x".repeat(EVENT_LOG_COMPACTION_BYTES)}\n`,
    );
    const script = join(directory, "signal-when-it-is-dropped.mjs");
    writeFileSync(script, `
      const { log } = console;
      console.log = (...said) => {
        log(...said);
        if (String(said[0]).includes("reclaimed")) process.kill(process.pid, "SIGTERM");
      };
    `);
    const run = await runToExit(directory, env, ["--import", script]);
    expect(run.exit, run.output).toEqual({ code: 0, signal: null });
    expect(statSync(join(directory, "events.jsonl")).size).toBeLessThan(EVENT_LOG_COMPACTION_BYTES);
    for (const name of ["ledger.json", "ledger.previous.json"]) {
      const { agents } = JSON.parse(readFileSync(join(directory, name), "utf8"));
      expect(agents, name).toEqual({ [start.sessionId]: start.agent });
    }
  });

  it("writes a line that an event is owed into the old log before it drops that", async () => {
    const { directory, env } = await bothPlanes();
    const first = localHistoryFixture().find((event) => event.kind === "session.start")!;
    const start = { ...first, at: new Date().toISOString() };
    const late = { ...start, eventId: "late", sessionId: "late" };
    writeFileSync(
      join(directory, "events.jsonl"),
      `${JSON.stringify(start)}\n${"x".repeat(EVENT_LOG_COMPACTION_BYTES)}\n`,
    );
    await delay(5); // stored after the log was made
    for (const event of [start, late]) appendLocalEvent(event, directory);
    const script = join(directory, "signal-when-it-is-dropped.mjs");
    writeFileSync(script, `
      const { log } = console;
      console.log = (...said) => {
        log(...said);
        if (String(said[0]).includes("reclaimed")) process.kill(process.pid, "SIGTERM");
      };
    `);
    const run = await runToExit(directory, env, ["--import", script]);
    expect(run.exit, run.output).toEqual({ code: 0, signal: null });
    const { agents } = JSON.parse(readFileSync(join(directory, "ledger.json"), "utf8"));
    expect(Object.keys(agents).sort()).toEqual([start.sessionId, "late"].sort());
  });

  it("credits a commit with an edit that is far behind in a transcript", async () => {
    const { directory, env } = await bothPlanes();
    const repo = makeRepo(directory, "repo");
    const sessions = join(directory, "codex");
    const day = join(sessions, "2026", "12", "01");
    mkdirSync(day, { recursive: true });
    const id = "019f4ccd-0cea-7492-a137-e55d0be08fee";
    // Git knows whole seconds only, so what follows on something is dated two later.
    const row = (secondsLater: number, type: string, payload: object): string =>
      `${JSON.stringify({ timestamp: new Date(Date.now() + secondsLater * 1_000).toISOString(), type, payload })}\n`;
    const text = "one\ntwo\nthree\n";
    writeFileSync(join(repo, "b.txt"), text);
    writeFileSync(join(day, `rollout-2026-12-01T09-00-00-${id}.jsonl`), [
      row(0, "session_meta", { id, cwd: repo, cli_version: "0.151.0" }),
      row(0, "response_item", { type: "reasoning", summary: [] }).repeat(1_200),
      row(2, "event_msg", {
        type: "patch_apply_end", call_id: "c1", success: true, status: "completed",
        changes: { [join(repo, "b.txt")]: { type: "add", content: text } },
      }),
    ].join(""));
    execFileSync("git", ["add", "-A"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "work"], {
      cwd: repo,
      env: { ...process.env, GIT_COMMITTER_DATE: new Date(Date.now() + 4_000).toISOString() },
    });
    writeFileSync(join(directory, "repos.config.json"), JSON.stringify([repo]));
    const script = join(directory, "signal-after-the-credit.mjs");
    writeFileSync(script, `
      const { log } = console;
      console.log = (...said) => {
        log(...said);
        if (/attribution repo: /.test(String(said[0]))) process.kill(process.pid, "SIGTERM");
      };
    `);
    const run = await runToExit(
      directory,
      {
        ...env,
        SEORAK_CODEX: "1", SEORAK_CODEX_DIR: sessions, SEORAK_CODEX_POLL_MS: String(60 * 60_000),
        SEORAK_ANTIGRAVITY: "0", SEORAK_OPENCODE: "0",
        SEORAK_MOMENTUM: "1", SEORAK_MOMENTUM_SWEEP_MS: "1000",
      },
      ["--import", script],
    );
    expect(run.output).toContain("attributed {codex 3}");
  });

  it("says once that the log grows while a newer ledger is there, and leaves both", async () => {
    const { directory, env } = await bothPlanes();
    const start = localHistoryFixture().find((event) => event.kind === "session.start")!;
    const log = join(directory, "events.jsonl");
    writeFileSync(log, `${JSON.stringify(start)}\n${"x".repeat(EVENT_LOG_COMPACTION_BYTES)}\n`);
    const newer = JSON.stringify({ version: 3, agents: {}, touches: {} });
    writeFileSync(join(directory, "ledger.json"), newer);
    // Each event is delivered on its own.
    const script = join(directory, "events-to-deliver.mjs");
    writeFileSync(script, `
      import { appendFileSync } from "node:fs";
      const { error } = console;
      let left = 6;
      console.error = (...said) => {
        error(...said);
        if (left < 6 || !/newer Seorak/.test(said.map((each) => each?.message ?? each).join(" "))) return;
        const timer = setInterval(() => {
          left -= 1;
          appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(JSON.stringify(start))} + "\\n");
          if (left > 0) return;
          clearInterval(timer);
          setTimeout(() => process.kill(process.pid, "SIGTERM"), 400);
        }, 400);
        left -= 1;
      };
    `);
    const run = await runToExit(directory, env, ["--import", script]);
    expect(run.exit, run.output).toEqual({ code: 0, signal: null });
    expect(run.output.match(/so the event log is kept whole and grows/g)).toHaveLength(1);
    expect(run.output).not.toContain("rollover failed");
    expect(readFileSync(join(directory, "ledger.json"), "utf8")).toBe(newer);
    expect(statSync(log).size).toBeGreaterThan(EVENT_LOG_COMPACTION_BYTES);
  });

  it.each([
    ["its own poll", ""],
    ["a refresh from the page", `
      const { csrfToken } = await (await fetch(plane + "/auth/check")).json();
      await fetch(plane + "/accounts/refresh", {
        method: "POST",
        headers: { origin: plane, "x-seorak-csrf": csrfToken, "content-type": "application/json" },
        body: "{}",
      }).catch(() => {});
    `],
  ])("ends the quota question of %s with the stop, and stores no answer to it", async (_title, refresh) => {
    const { directory, env } = await bothPlanes();
    const home = mkdtempSync(join(tmpdir(), "seorak-daemon-home-"));
    const scripts = mkdtempSync(join(tmpdir(), "seorak-daemon-script-"));
    directories.push(home, scripts);
    mkdirSync(join(home, ".claude"));
    writeFileSync(
      join(home, ".claude", ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "test" } }),
    );
    addOrUpdateAccountProfile({
      agent: "claude-code",
      configDir: join(home, ".claude"),
      label: "one",
      quotaPollingEnabled: true,
      installHooks: false,
      directory,
      homeDir: home,
    });
    // SIGTERM comes with the question. The provider refuses two seconds later.
    const script = join(scripts, "signal-at-the-question.mjs");
    writeFileSync(script, `
      const { fetch, setInterval } = globalThis;
      globalThis.setInterval = (run, everyMs) =>
        setInterval(run, everyMs === 60_001 ? ${refresh === "" ? 20 : 3_600_000} : everyMs);
      globalThis.fetch = async (url, init) => {
        if (!String(url).includes("oauth/usage")) return await fetch(url, init);
        console.log("asked the provider");
        process.kill(process.pid, "SIGTERM");
        return await new Promise((resolve, reject) => {
          init.signal.addEventListener("abort", () => reject(init.signal.reason));
          setTimeout(() => resolve(new Response("", { status: 401 })), 2_000);
        });
      };
      const plane = "http://127.0.0.1:" + process.env.SEORAK_LOCAL_PLANE_PORT;
      const { log } = console;
      console.log = (line, ...rest) => {
        log(line, ...rest);
        if (String(line).includes("self-hosted data plane on")) void (async () => { ${refresh} })();
      };
    `);
    const run = await runToExit(
      directory,
      { ...env, HOME: home, SEORAK_MACHINE: "0", SEORAK_ACCOUNT_QUOTA_POLL_MS: "60001" },
      ["--import", script],
    );
    expect(run.exit).toEqual({ code: 0, signal: null });
    expect(run.output.match(/asked the provider/g)).toHaveLength(1);
    expect(readAccountQuotaCache(directory)).toEqual({});
  });

  it("writes nothing into its folder once its lease is gone", async () => {
    // Watching the event log asks for a delivery a moment later, and the signal comes before it.
    const { directory, env } = await bothPlanes();
    const { daemonOwner } = resolveCollectorLifecyclePaths(directory, {
      controlDir: env.SEORAK_CONTROL_DIR!,
    });
    const scripts = mkdtempSync(join(tmpdir(), "seorak-daemon-script-"));
    directories.push(scripts);
    const script = join(scripts, "signal-when-watching.mjs");
    writeFileSync(script, `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const { watch } = fs;
      fs.watch = (...args) => {
        setImmediate(() => process.kill(process.pid, "SIGTERM"));
        return watch(...args);
      };
      syncBuiltinESMExports();
    `);
    const run = runToExit(directory, env, ["--import", script]);
    while (!existsSync(daemonOwner)) await delay(1);
    while (existsSync(daemonOwner)) await delay(1);
    rmSync(directory, { recursive: true, force: true });

    expect((await run).exit).toEqual({ code: 0, signal: null });
    expect(existsSync(directory)).toBe(false);
  });

  /** SIGTERM while a tailer writes its second session, which then takes a while. */
  function signalAtTheSecondSession(directory: string): string[] {
    const scripts = mkdtempSync(join(tmpdir(), "seorak-daemon-script-"));
    directories.push(scripts);
    const script = join(scripts, "signal-at-the-second-session.mjs");
    writeFileSync(script, `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const { mkdir } = fs.promises;
      const log = ${JSON.stringify(join(directory, "events.jsonl"))};
      let signalled = false;
      fs.promises.mkdir = async (path, ...rest) => {
        // Each write of the event log takes this lock first. It is not taken yet, so a
        // stop that did not wait for the session would find it free.
        if (!signalled && String(path).includes("events.lock") && fs.existsSync(log) && fs.statSync(log).size > 0) {
          signalled = true;
          process.kill(process.pid, "SIGTERM");
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
        return mkdir(path, ...rest);
      };
      syncBuiltinESMExports();
    `);
    return ["--import", script];
  }

  it("finishes the rollout it is reading before its lease is gone, and leaves the rest unread", async () => {
    const { directory, env } = await bothPlanes();
    const { daemonOwner } = resolveCollectorLifecyclePaths(directory, {
      controlDir: env.SEORAK_CONTROL_DIR!,
    });
    const codex = mkdtempSync(join(tmpdir(), "seorak-daemon-codex-"));
    directories.push(codex);
    const day = join(codex, "2026", "07", "10");
    mkdirSync(day, { recursive: true });
    const files = 20;
    for (let at = 0; at < files; at += 1) {
      const id = `019f4ccd-0cea-7492-a137-${String(at).padStart(12, "0")}`;
      const payload = { id, cwd: directory, cli_version: "0.142.5" };
      writeFileSync(
        join(day, `rollout-2026-07-10T12-12-14-${id}.jsonl`),
        `${JSON.stringify({ timestamp: "2026-07-10T12:12:14.512Z", type: "session_meta", payload })}\n`,
      );
    }
    const running = runToExit(
      directory,
      { ...env, SEORAK_CODEX: "1", SEORAK_CODEX_DIR: codex, SEORAK_CODEX_POLL_MS: "1000" },
      signalAtTheSecondSession(directory),
    );
    while (!existsSync(daemonOwner)) await delay(1);
    while (existsSync(daemonOwner)) await delay(1);
    const sessions = () =>
      readFileSync(join(directory, "events.jsonl"), "utf8").match(/"session\.start"/g)?.length ?? 0;
    const cursors = () =>
      Object.values<{ startEmitted: boolean }>(
        JSON.parse(readFileSync(join(directory, "codex-tail.json"), "utf8")).files,
      ).filter((file) => file.startEmitted).length;
    const read = sessions();
    const kept = existsSync(join(directory, "codex-tail.json")) ? cursors() : null;

    const run = await running;
    expect(run.exit, run.output).toEqual({ code: 0, signal: null });
    expect({ sessions: sessions(), cursors: cursors() }).toEqual({ sessions: read, cursors: kept });
    expect({ read, kept }).toEqual({ read: 2, kept: 2 });
  });

  it("reads a rollout that is far behind to its end without waiting for the next poll", async () => {
    const { directory, env } = await bothPlanes();
    const codex = mkdtempSync(join(tmpdir(), "seorak-daemon-codex-"));
    directories.push(codex);
    const day = join(codex, "2026", "07", "10");
    mkdirSync(day, { recursive: true });
    const id = "019f4ccd-0cea-7492-a137-e55d0be08fee";
    const row = (type: string, payload: object) =>
      `${JSON.stringify({ timestamp: "2026-07-10T12:12:14.512Z", type, payload })}\n`;
    const prompt = row("event_msg", { type: "user_message", message: "x" });
    writeFileSync(
      join(day, `rollout-2026-07-10T12-12-14-${id}.jsonl`),
      row("session_meta", { id, cwd: directory, cli_version: "0.142.5" }) + prompt.repeat(6),
    );
    const pollMs = 8_000;
    const child = spawn(
      process.execPath,
      ["--experimental-strip-types", "--no-warnings", fileURLToPath(new URL("../bin/daemon.mjs", import.meta.url))],
      {
        cwd: directory,
        env: {
          ...env,
          SEORAK_CODEX: "1",
          SEORAK_CODEX_DIR: codex,
          SEORAK_CODEX_MAX_ROWS_PER_TICK: "2",
          SEORAK_CODEX_POLL_MS: String(pollMs),
        },
        stdio: "ignore",
      },
    );
    children.add(child);
    const log = join(directory, "events.jsonl");
    const stored = () =>
      existsSync(log) ? (readFileSync(log, "utf8").match(/"session\.(start|prompt)"/g)?.length ?? 0) : 0;
    while (stored() === 0) await delay(20);
    const begun = performance.now();
    while (stored() < 7) await delay(20);
    expect(performance.now() - begun).toBeLessThan(pollMs);
    child.kill("SIGTERM");
    expect(await waitForExit(child)).toEqual({ code: 0, signal: null });
  });

  it.each(["Antigravity", "OpenCode"] as const)("reads no further %s session when SIGTERM comes", async (agent) => {
    const { directory, env } = await bothPlanes();
    const source = mkdtempSync(join(tmpdir(), "seorak-daemon-agent-"));
    directories.push(source);
    const sessions = 6;
    const now = Date.now();
    if (agent === "Antigravity") {
      for (let at = 0; at < sessions; at += 1) {
        const logs = join(source, "brain", `7800000${at}-0000-4000-8000-000000000001`, ".system_generated", "logs");
        mkdirSync(logs, { recursive: true });
        writeFileSync(
          join(logs, "transcript.jsonl"),
          `${JSON.stringify({ step_index: 1, type: "USER_INPUT", created_at: new Date(now).toISOString() })}\n`,
        );
      }
    } else {
      const database = new DatabaseSync(join(source, "opencode.db"));
      database.exec(`
        CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, version TEXT, parent_id TEXT,
          fork_session_id TEXT, time_created INTEGER, time_updated INTEGER, time_idle INTEGER, idle_outcome TEXT);
        CREATE TABLE session_message (session_id TEXT NOT NULL, seq INTEGER NOT NULL, type TEXT NOT NULL,
          data TEXT, time_created INTEGER, PRIMARY KEY (session_id, seq));
      `);
      for (let at = 0; at < sessions; at += 1) {
        database
          .prepare("INSERT INTO session_v2 VALUES (?, ?, '2.1.0', NULL, NULL, ?, ?, NULL, NULL)")
          .run(`ses_${at}`, directory, now, now);
      }
      database.close();
    }
    const run = await runToExit(
      directory,
      {
        ...env,
        SEORAK_ANTIGRAVITY: agent === "Antigravity" ? "1" : "0",
        SEORAK_ANTIGRAVITY_DIR: source,
        SEORAK_OPENCODE: agent === "OpenCode" ? "1" : "0",
        SEORAK_OPENCODE_DB: join(source, "opencode.db"),
        SEORAK_MACHINE: "0",
        SEORAK_CODEX_POLL_MS: "1000",
      },
      signalAtTheSecondSession(directory),
    );
    expect(run.exit, run.output).toEqual({ code: 0, signal: null });
    expect(readFileSync(join(directory, "events.jsonl"), "utf8").match(/"session\.start"/g)).toHaveLength(2);
  });

  it("keeps its lease until the machine tick it interrupts has stored its reading", async () => {
    const { directory, env } = await bothPlanes();
    const { daemonOwner } = resolveCollectorLifecyclePaths(directory, {
      controlDir: env.SEORAK_CONTROL_DIR!,
    });
    const scripts = mkdtempSync(join(tmpdir(), "seorak-daemon-script-"));
    directories.push(scripts);
    // The tick reads the device id after the tools answered and before it stores anything.
    const script = join(scripts, "signal-between-reading-and-storing.mjs");
    writeFileSync(script, `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const { setInterval } = globalThis;
      globalThis.setInterval = (run, everyMs) => setInterval(run, everyMs === 5_001 ? 1_000 : everyMs);
      const { readFile } = fs.promises;
      let signalled = false;
      fs.promises.readFile = async (path, ...rest) => {
        if (!signalled && String(path) === ${JSON.stringify(join(realpathSync(directory), "device-id"))}) {
          signalled = true;
          process.kill(process.pid, "SIGTERM");
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
        return readFile(path, ...rest);
      };
      syncBuiltinESMExports();
    `);
    const running = runToExit(
      directory,
      { ...env, SEORAK_MACHINE: "1", SEORAK_MACHINE_POLL_MS: "5001" },
      ["--import", script],
    );
    while (!existsSync(daemonOwner)) await delay(1);
    while (existsSync(daemonOwner)) await delay(1);
    const hours = (): number => {
      const database = openLocalHistory(directory);
      try {
        return (database.prepare("SELECT COUNT(*) AS n FROM local_machine_hour_state").get() as { n: number }).n;
      } finally {
        database.close();
      }
    };
    const stored = hours();
    const run = await running;
    expect(run.exit, run.output).toEqual({ code: 0, signal: null });
    expect(stored).toBeGreaterThan(0);
    expect(hours()).toBe(stored);
  });

  it.each([
    ["shows the banners that wait when SIGTERM comes, if the notifier works", "0.3", 2],
    ["goes on while a banner hangs, and a second after SIGTERM ends it and shows no other", "5", 1],
  ] as const)("%s", async (_title, seconds, asked) => {
    const { directory, env } = await bothPlanes();
    // Two sessions past the default budget: two banners, one after the other.
    for (const sessionId of ["one", "two"]) {
      const at = new Date().toISOString();
      appendLocalEvent({
        kind: "session.start",
        eventId: `${sessionId}-start`,
        sessionId,
        at,
        repoId: "a".repeat(64),
        repoLabel: "seorak",
        agent: "claude-code",
        agentVersion: "1.0.0",
        capabilities: {
          hasTokens: true,
          hasCacheTokens: true,
          cost: "estimated",
          toolResult: "both",
          endReason: true,
          duration: "measured",
          verification: "both",
          costScope: "call",
          usageWindow: "count",
        },
      }, directory);
      appendLocalEvent({
        kind: "tool.call",
        eventId: `${sessionId}-call`,
        sessionId,
        at,
        toolName: "Bash",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 500,
      }, directory);
    }
    const script = join(directory, "signal-while-a-banner-hangs.mjs");
    writeFileSync(script, `
      import childProcess from "node:child_process";
      import { syncBuiltinESMExports } from "node:module";
      import os from "node:os";
      os.platform = () => "darwin";
      let told = false;
      const { setInterval } = globalThis;
      globalThis.setInterval = (run, everyMs) => setInterval(run, everyMs === 10_001 ? 20 : everyMs);
      for (const name of ["spawn", "spawnSync"]) {
        const start = childProcess[name];
        childProcess[name] = (file, args, options) => {
          if (file !== "osascript") return start(file, args, options);
          console.log("asked osascript");
          if (!told) setTimeout(() => {
            console.log("went on");
            const signalled = performance.now();
            process.once("exit", () => {
              if (performance.now() - signalled < 3_000) console.log("ended in time");
            });
            process.kill(process.pid, "SIGTERM");
          }, 100);
          told = true;
          return start("sleep", ["${seconds}"], options);
        };
      }
      syncBuiltinESMExports();
    `);

    const run = await runToExit(
      directory,
      { ...env, SEORAK_MACHINE: "0", SEORAK_INTERVENTION_SWEEP_MS: "10001" },
      ["--import", script],
    );
    expect(run.exit).toEqual({ code: 0, signal: null });
    expect(run.output).toContain("ended in time");
    expect(run.output).toContain("intervention sweep recorded 2 fire(s)");
    expect(run.output.match(/asked osascript|went on/g)).toEqual(
      ["asked osascript", "went on", "asked osascript"].slice(0, asked + 1),
    );
    expect(run.output).toContain(`intervention sweep delivered ${asked === 2 ? 2 : 0} of 2 fire(s)`);
  });

  it("goes on watching the machine while one of its banners hangs", async () => {
    const { directory, env } = await bothPlanes();
    const script = join(directory, "two-fires-while-a-banner-hangs.mjs");
    const sampler = JSON.stringify(new URL("../src/machine-daemon.ts", import.meta.url).href);
    writeFileSync(script, `
      import childProcess from "node:child_process";
      import { syncBuiltinESMExports } from "node:module";
      import os from "node:os";
      os.platform = () => "darwin";
      const { setInterval } = globalThis;
      globalThis.setInterval = (run, everyMs) => setInterval(run, everyMs === 5_001 ? 20 : everyMs);
      const { spawn } = childProcess;
      childProcess.spawn = (file, args, options) =>
        file === "osascript" ? spawn("sleep", ["60"], options) : spawn(file, args, options);
      syncBuiltinESMExports();
      const { MachineDaemonSampler } = await import(${sampler});
      let ticks = 0;
      MachineDaemonSampler.prototype.tick = async () => {
        ticks += 1;
        if (ticks === 3) process.kill(process.pid, "SIGTERM");
        const fire = { kind: "machine_memory", project: "p", signalLabel: "l", body: "b" };
        return { firedInterventions: ticks < 3 ? [fire] : [], emittedEvents: 0, saturated: false };
      };
    `);
    const run = await runToExit(directory, { ...env, SEORAK_MACHINE_POLL_MS: "5001" }, ["--import", script]);
    expect(run.exit).toEqual({ code: 0, signal: null });
    expect(run.output.match(/machine watches \w+ .*/g)).toEqual([
      "machine watches recorded 1 fire(s)",
      "machine watches recorded 1 fire(s)",
      "machine watches delivered 0 of 1 fire(s)",
      "machine watches delivered 0 of 1 fire(s)",
    ]);
  });

  it("still shows the banner of a tick that SIGTERM interrupts", async () => {
    const { directory, env } = await bothPlanes();
    const script = join(directory, "fire-after-the-signal.mjs");
    const sampler = JSON.stringify(new URL("../src/machine-daemon.ts", import.meta.url).href);
    writeFileSync(script, `
      import childProcess from "node:child_process";
      import { syncBuiltinESMExports } from "node:module";
      import os from "node:os";
      os.platform = () => "darwin";
      const { setInterval } = globalThis;
      globalThis.setInterval = (run, everyMs) => setInterval(run, everyMs === 5_001 ? 20 : everyMs);
      const { spawn } = childProcess;
      childProcess.spawn = (file, args, options) =>
        file === "osascript" ? spawn("true", [], options) : spawn(file, args, options);
      syncBuiltinESMExports();
      const { MachineDaemonSampler } = await import(${sampler});
      MachineDaemonSampler.prototype.tick = async () => {
        process.kill(process.pid, "SIGTERM");
        await new Promise((resolve) => setTimeout(resolve, 300));
        const fire = { kind: "machine_memory", project: "p", signalLabel: "l", body: "b" };
        return { firedInterventions: [fire], emittedEvents: 0, saturated: false };
      };
    `);
    const run = await runToExit(directory, { ...env, SEORAK_MACHINE_POLL_MS: "5001" }, ["--import", script]);
    expect(run.exit, run.output).toEqual({ code: 0, signal: null });
    expect(run.output).toContain("machine watches delivered 1 of 1 fire(s)");
  });

  /**
   * A daemon with three repositories, either registered by a hook and swept every second
   * or listed by the user and registered at boot, with `script` loaded into it. The script
   * can patch `childProcess`, `fs` and `Server`, and its `signal()` sends SIGTERM once.
   */
  async function daemonWithRepos(
    known: "registered" | "listed",
    script: (lease: string) => string,
    settings: (directory: string) => NodeJS.ProcessEnv = () => ({}),
  ): Promise<{ repos: string[]; run: Awaited<ReturnType<typeof runToExit>> }> {
    const { directory, env } = await bothPlanes();
    const repos = ["one", "two", "three"].map((name) => makeRepo(directory, name));
    if (known === "listed") {
      writeFileSync(join(directory, "repos.config.json"), JSON.stringify(repos));
    } else {
      writeFileSync(join(directory, "repos.json"), JSON.stringify(Object.fromEntries(
        repos.map((toplevel, index) => [`repo-${index}`, { toplevel, repoLabel: "r", lastSeenAt: "" }]),
      )));
    }
    const { daemonOwner } = resolveCollectorLifecyclePaths(directory, {
      controlDir: env.SEORAK_CONTROL_DIR!,
    });
    const preload = join(directory, "at-the-repos.mjs");
    writeFileSync(preload, `
      import childProcess from "node:child_process";
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import { Server } from "node:net";
      let told = false;
      const signal = () => {
        if (told) return false;
        told = true;
        return process.kill(process.pid, "SIGTERM");
      };
      ${script(JSON.stringify(daemonOwner))}
      syncBuiltinESMExports();
    `);
    const run = await runToExit(
      directory,
      { ...env, SEORAK_MOMENTUM: "1", SEORAK_MOMENTUM_SWEEP_MS: "1000", ...settings(directory) },
      ["--import", preload],
    );
    return { repos, run };
  }

  it.each(["registered", "listed"] as const)("looks at no further %s repository when SIGTERM comes", async (known) => {
    const { repos, run } = await daemonWithRepos(known, () => `
      const { execFile } = childProcess;
      childProcess.execFile = (file, args, options, answer) => {
        console.log(file + " in " + options.cwd);
        const child = execFile(file, args, options, answer);
        signal();
        return child;
      };
    `);
    expect(run.exit).toEqual({ code: 0, signal: null });
    expect([...new Set(run.output.match(/(?<=^git in ).*/gm))]).toEqual([repos[0]]);
  });

  it("ends without waiting for a git that does not let itself be ended", async () => {
    const { run } = await daemonWithRepos("listed", () => `
      setInterval(() => {
        if (fs.existsSync("asked")) signal();
      }, 20).unref();
    `, (directory) => {
      const bin = join(directory, "bin");
      mkdirSync(bin);
      writeFileSync(
        join(bin, "git"),
        `#!/bin/sh\ntrap '' TERM\n: > '${join(directory, "asked")}'\nn=0; while [ $n -lt 200 ]; do sleep 0.1; n=$((n+1)); done\n`,
        { mode: 0o755 },
      );
      return { PATH: `${bin}:${process.env.PATH}` };
    });
    expect(run.exit).toEqual({ code: 0, signal: null });
  });

  it("answers while git says nothing about the repositories it registers at boot", async () => {
    // A git that takes a second over each command, and then has no answer.
    const { run } = await daemonWithRepos("listed", () => `
      let last = performance.now();
      let longest = 0;
      setInterval(() => {
        longest = Math.max(longest, performance.now() - last);
        last = performance.now();
        const asked = fs.existsSync("asked") ? fs.readFileSync("asked", "utf8") : "";
        if (asked === "") longest = 0; // to load the daemon can take a busy machine a second
        if (!asked.includes("two") || told) return;
        fetch("http://127.0.0.1:" + process.env.SEORAK_LOCAL_PLANE_PORT + "/health").then((answer) => {
          console.log("answers " + answer.status + ", " + (longest < 1_000 ? "at once" : "after " + longest));
          signal();
        });
      }, 20).unref();
    `, (directory) => {
      const bin = join(directory, "bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "git"), `#!/bin/sh\npwd >> '${join(directory, "asked")}'\nsleep 1\nexit 1\n`, { mode: 0o755 });
      return { PATH: `${bin}:${process.env.PATH}`, SEORAK_MOMENTUM_SWEEP_MS: "600000" };
    });
    expect(run).toEqual({
      exit: { code: 0, signal: null },
      output: expect.stringContaining("answers 200, at once"),
    });
  });

  it.each([
    ["reads the transcripts of polled agents before it credits what they committed", false],
    ["reads the transcripts of polled agents again after a read that failed", true],
  ])("%s", async (_name, fails) => {
    const { run } = await daemonWithRepos(
      "registered",
      () => `
        const { log } = console;
        console.log = (line, ...rest) => {
          log(line, ...rest);
          if (String(line).includes(${fails} ? "codex tail emitted" : "attribution r:")) signal();
        };
        const { toISOString } = Date.prototype;
        let fails = ${fails};
        Date.prototype.toISOString = function () {
          if (fails && new Error().stack.includes("readTranscripts")) {
            fails = false;
            throw new Error("the reader failed");
          }
          return toISOString.call(this);
        };
      `,
      (directory) => {
        const id = "019f4ccd-0cea-7492-a137-e55d0be08fee";
        const at = new Date().toISOString();
        const [day] = at.split("T") as [string];
        const sessions = join(directory, "codex", ...day.split("-"));
        mkdirSync(sessions, { recursive: true });
        const payload = { id, cwd: join(directory, "one"), cli_version: "0.144.3" };
        writeFileSync(
          join(sessions, `rollout-${day}T00-00-00-${id}.jsonl`),
          `${JSON.stringify({ timestamp: at, type: "session_meta", payload })}\n`,
        );
        // The first read is that of the sweep, which the poll does not come before.
        return {
          SEORAK_CODEX: "1",
          SEORAK_CODEX_DIR: join(directory, "codex"),
          SEORAK_CODEX_POLL_MS: fails ? "3000" : "600000",
        };
      },
    );
    expect(run).toEqual({
      exit: { code: 0, signal: null },
      output: expect.stringMatching(
        fails
          ? /transcript tick failed.*the reader failed.*codex tail emitted 1 event/s
          : /codex tail emitted 1 event.*attribution r:/s,
      ),
    });
  });

  it("keeps its lease until the sweep it interrupts is over", async () => {
    // The signal comes while the sweep reads the event log for the ledger, which it then
    // writes. By then a daemon that waited for nothing has long given up its lease.
    const { run } = await daemonWithRepos("registered", (lease) => `
      const { open } = fs.promises;
      fs.promises.open = async (path, flags, ...rest) => {
        if (String(path).endsWith("events.jsonl") && flags === "r" && signal()) {
          await new Promise((resolve) => setTimeout(resolve, 500));
          console.log("the lease is " + (fs.existsSync(${lease}) ? "held" : "gone"));
        }
        return open(path, flags, ...rest);
      };
    `);
    expect(run).toEqual({
      exit: { code: 0, signal: null },
      output: expect.stringContaining("the lease is held"),
    });
  });

  it("keeps its lease until the shutdown a signal began is over, also when its boot fails", async () => {
    // The signal comes while the listed repositories are being registered. The plane that is
    // closed first takes its time, and the boot fails right after: it cannot write the log.
    const { run } = await daemonWithRepos("listed", (lease) => `
      fs.writeFileSync("events.jsonl", "", { mode: 0o400 });
      const { spawnSync } = childProcess;
      childProcess.spawnSync = (...args) => {
        signal();
        return spawnSync(...args);
      };
      const { close } = Server.prototype;
      Server.prototype.close = function (...args) {
        Server.prototype.close = close;
        setTimeout(() => {
          console.log("the lease is " + (fs.existsSync(${lease}) ? "held" : "gone"));
          close.apply(this, args);
        }, 500);
        return this;
      };
    `);
    expect(run).toEqual({
      exit: { code: 1, signal: null },
      output: expect.stringMatching(/the lease is held.*fatal.*events\.jsonl/s),
    });
  });
});

/**
 * Without a watcher on events.jsonl the daemon delivers only every five minutes. An event
 * that is appended after the watcher failed has to arrive long before that.
 */
describe("a daemon whose event log watcher fails", () => {
  /** A daemon that `script` is loaded into, and the worker it delivers to. Every 30 s the
   *  daemon looks after its watcher. Here that takes 50 ms. */
  async function daemonAndWorker(script: string, prepare?: (directory: string) => void) {
    const bodies: string[] = [];
    // As a worker from before compact sync answers.
    const health = { status: 404, asked: 0 };
    const worker = createServer((request, response) => {
      let body = "";
      request.setEncoding("utf8").on("data", (text: string) => { body += text; });
      request.on("end", () => {
        bodies.push(body);
        response.setHeader("content-type", "application/json");
        if (request.url === "/sync/health") {
          health.asked += 1;
          response.statusCode = health.status;
        }
        response.end(JSON.stringify({ capture: {} }));
      });
    });
    await new Promise<void>((resolve) => worker.listen(0, "127.0.0.1", resolve));
    const { port } = worker.address() as AddressInfo;
    const root = mkdtempSync(join(tmpdir(), "seorak-daemon-watcher-"));
    directories.push(root);
    const directory = join(root, "state");
    prepare?.(directory);
    const preload = join(root, "preload.mjs");
    writeFileSync(preload, `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import timers from "node:timers/promises";
      const { setTimeout: wait } = timers;
      timers.setTimeout = (ms, ...rest) => wait(ms === 30_000 ? 50 : ms, ...rest);
      ${script}
      syncBuiltinESMExports();
    `);
    let output = "";
    const child = spawn(
      process.execPath,
      [
        "--import", preload,
        "--experimental-strip-types",
        "--no-warnings=ExperimentalWarning",
        fileURLToPath(new URL("../bin/daemon.mjs", import.meta.url)),
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          SEORAK_DIR: directory,
          SEORAK_CONTROL_DIR: join(root, "control"),
          SEORAK_WORKER_URL: `http://127.0.0.1:${port}`,
          SEORAK_CODEX: "0",
          SEORAK_LOCAL_PLANE: "0",
          SEORAK_MOMENTUM: "0",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    children.add(child);
    for (const stream of [child.stdout!, child.stderr!]) {
      stream.setEncoding("utf8").on("data", (text: string) => { output += text; });
    }
    return {
      directory,
      health,
      bodies,
      said: () => output,
      until: (predicate: () => boolean) => waitFor(predicate, child, () => output),
      /** Appends an event to the log and waits until the worker has it. */
      async deliver(event: SessionEvent): Promise<void> {
        appendFileSync(join(directory, "events.jsonl"), `${JSON.stringify(event)}\n`);
        await this.until(() => bodies.some((body) => body.includes(event.eventId)));
      },
      async stop(): Promise<void> {
        worker.closeAllConnections();
        await new Promise<void>((resolve) => worker.close(() => resolve()));
        const exited = waitForExit(child);
        child.kill("SIGTERM");
        await expect(exited).resolves.toEqual({ code: 0, signal: null });
      },
    };
  }

  it.each([
    ["cannot be created", `throw Object.assign(new Error("EMFILE: too many open files, watch"), { code: "EMFILE" });`],
    ["reports an error", `
      const watcher = watch(...args);
      setTimeout(() => watcher.emit("error", new Error("EIO: i/o error, watch")), 20);
      return watcher;
    `],
  ])("delivers what comes after its first one %s", async (_what, first) => {
    const daemon = await daemonAndWorker(`
      const { watch } = fs;
      let watchers = 0;
      fs.watch = (...args) => {
        watchers += 1;
        if (watchers > 1) return watch(...args);
        ${first}
      };
    `);
    await daemon.until(() => daemon.said().includes("cannot watch the event log"));
    await daemon.deliver(localHistoryFixture()[0]!);
    expect(daemon.said().match(/cannot watch the event log/g)).toHaveLength(1);
    await daemon.stop();
  });

  it("delivers what came while the worker did not say whether it has compact sync", async () => {
    const daemon = await daemonAndWorker("");
    const [before, after] = localHistoryFixture();
    daemon.health.status = 503;
    await daemon.until(() => existsSync(join(daemon.directory, "events.jsonl")));
    const asked = daemon.health.asked;
    appendFileSync(join(daemon.directory, "events.jsonl"), `${JSON.stringify(before)}\n`);
    await daemon.until(() => daemon.health.asked > asked);
    daemon.health.status = 404;
    await daemon.deliver(after!);
    expect(daemon.bodies.some((body) => body.includes(before!.eventId))).toBe(true);
    await daemon.stop();
  });

  it("goes on when a living process holds the event log's lock at its start, and delivers when it is free", async () => {
    const [imported, later] = localHistoryFixture();
    let lock = "";
    const daemon = await daemonAndWorker("", (directory) => {
      lock = join(directory, "events.lock");
      mkdirSync(lock, { recursive: true, mode: 0o700 });
      writeFileSync(join(lock, "owner-live.json"), JSON.stringify({ version: 1, pid: process.pid, token: "live", at: 0 }));
      writeFileSync(join(directory, "events.jsonl"), `${JSON.stringify(imported)}\n`);
    });
    await daemon.until(() => daemon.said().includes("the event log is held by another process"));
    expect(daemon.bodies.some((body) => body.includes(imported!.eventId))).toBe(false);
    rmSync(lock, { recursive: true });
    await daemon.deliver(later!);
    expect(daemon.bodies.some((body) => body.includes(imported!.eventId))).toBe(true);
    await daemon.stop();
  });

  it("delivers what comes after its folder was deleted and created again", async () => {
    const daemon = await daemonAndWorker("");
    const [before, first, second] = localHistoryFixture();
    await daemon.until(() => existsSync(join(daemon.directory, "events.jsonl")));
    await daemon.deliver(before!);
    // With this line its offset in the log is on the disk. Any later, it would be written
    // into the new folder.
    await daemon.until(() => daemon.said().includes("shipped 1 events"));

    renameSync(daemon.directory, `${daemon.directory}.gone`);
    rmSync(`${daemon.directory}.gone`, { recursive: true });
    mkdirSync(daemon.directory, { recursive: true });
    // The deletion itself still wakes the daemon, so the first event may leave with that.
    await daemon.deliver(first!);
    await daemon.deliver(second!);
    await daemon.stop();
  });
});
