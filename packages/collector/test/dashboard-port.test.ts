/** dashboard-port.test.ts: the daemon opens the dashboard later when its port was taken at first. */
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { isPortTaken, openWhenFree } from "../src/dashboard-port.ts";
import { openLocalHistory } from "../src/local-store.ts";
import { freePort } from "./support/free-port.ts";

const taken = (): Error => Object.assign(new Error("in use"), { code: "EADDRINUSE" });

describe("openWhenFree", () => {
  it("tries again soon at first, then every half minute", async () => {
    const pauses: number[] = [];
    let tries = 0;
    const opened = await openWhenFree(
      async () => {
        tries += 1;
        if (tries < 9) throw taken();
        return "open";
      },
      new AbortController().signal,
      async (ms) => void pauses.push(ms),
    );
    expect(opened).toBe("open");
    expect(pauses).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000, 30_000]);
  });

  it("ends without a further try when it is asked to stop", async () => {
    const stop = new AbortController();
    let tries = 0;
    const opened = openWhenFree(async () => void (tries += 1), stop.signal);
    stop.abort();
    expect(await opened).toBeNull();
    expect(tries).toBe(0);
  });

  it("gives up on any other failure than a port that is taken", async () => {
    const denied = Object.assign(new Error("denied"), { code: "EACCES" });
    const opened = openWhenFree(() => Promise.reject(denied), new AbortController().signal, async () => {});
    await expect(opened).rejects.toBe(denied);
    expect(isPortTaken(denied)).toBe(false);
    expect(isPortTaken(taken())).toBe(true);
  });
});

describe("a daemon whose port is taken", () => {
  let directory: string;
  let child: ChildProcess | undefined;
  afterEach(() => {
    child?.kill("SIGKILL");
    rmSync(directory, { recursive: true, force: true });
  });
  const bin = (name: string): string => fileURLToPath(new URL(`../bin/${name}`, import.meta.url));

  async function printed(env: NodeJS.ProcessEnv): Promise<string> {
    const status = spawn(process.execPath, ["--no-warnings", bin("seorak.mjs"), "status"], {
      env,
      stdio: ["ignore", "pipe", "ignore"],
    });
    let text = "";
    status.stdout.on("data", (value) => (text += String(value)));
    await once(status, "close");
    return text;
  }

  async function until(what: () => boolean, output: () => string): Promise<void> {
    for (const deadline = Date.now() + 15_000; !what(); await new Promise((next) => setTimeout(next, 20))) {
      if (Date.now() > deadline) throw new Error(`not in time\n${output()}`);
    }
  }

  it("serves the dashboard once the port is let go, and status says so only then", async () => {
    directory = mkdtempSync(join(tmpdir(), "seorak-port-taken-"));
    openLocalHistory(join(directory, "state")).close();
    const port = await freePort();
    const other = createServer((_, res) => res.end("another program"));
    await new Promise<void>((listening) => other.listen(port, "127.0.0.1", listening));
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: directory,
      SEORAK_DIR: join(directory, "state"),
      SEORAK_CONTROL_DIR: join(directory, "control"),
      SEORAK_CODEX: "0",
      SEORAK_MOMENTUM: "0",
      SEORAK_LOCAL_PLANE_PORT: String(port),
    };
    delete env.SEORAK_WORKER_URL;
    let output = "";
    const daemon = spawn(process.execPath, ["--no-warnings", bin("daemon.mjs")], {
      cwd: directory,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child = daemon;
    for (const stream of [daemon.stdout, daemon.stderr]) stream.on("data", (value) => (output += String(value)));
    const beat = (): string => {
      try {
        return readFileSync(join(directory, "state", "heartbeat"), "utf8");
      } catch {
        return "";
      }
    };

    await until(() => beat().includes("."), () => output);
    const meanwhile = await printed(env);
    expect(meanwhile).toContain("✓ daemon: alive");
    expect(meanwhile).toContain(`could not open port ${port}`);
    expect(meanwhile).not.toContain(`dashboard at http://127.0.0.1:${port}`);

    other.closeAllConnections();
    other.close();
    await until(() => /local data plane on/.test(output) && !beat().includes("."), () => output);
    const health = (await (await fetch(`http://127.0.0.1:${port}/health`)).json()) as unknown;
    expect(health).toMatchObject({ ok: true, authority: "local" });
    expect(await printed(env)).toContain(`dashboard at http://127.0.0.1:${port}`);
    expect(output.match(/is taken/g)).toHaveLength(1);
    expect(output.match(/local data plane on/g)).toHaveLength(1);

    const exited = once(daemon, "exit");
    daemon.kill("SIGTERM");
    expect(await exited).toEqual([0, null]);
  }, 60_000);

  it("ends at the stop signal while it still waits for the port", async () => {
    directory = mkdtempSync(join(tmpdir(), "seorak-port-taken-"));
    const port = await freePort();
    const other = createServer();
    await new Promise<void>((listening) => other.listen(port, "127.0.0.1", listening));
    try {
      let output = "";
      const daemon = spawn(process.execPath, ["--no-warnings", bin("daemon.mjs")], {
        cwd: directory,
        env: {
          ...process.env,
          HOME: directory,
          SEORAK_DIR: join(directory, "state"),
          SEORAK_CONTROL_DIR: join(directory, "control"),
          SEORAK_WORKER_URL: "",
          SEORAK_CODEX: "0",
          SEORAK_LOCAL_PLANE_PORT: String(port),
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      child = daemon;
      for (const stream of [daemon.stdout, daemon.stderr]) stream.on("data", (value) => (output += String(value)));
      await until(() => /is taken/.test(output), () => output);
      const exited = once(daemon, "exit");
      const at = performance.now();
      daemon.kill("SIGTERM");
      expect(await exited).toEqual([0, null]);
      expect(performance.now() - at).toBeLessThan(5_000);
    } finally {
      other.close();
    }
  }, 60_000);
});
