/**
 * How `seorak local dashboard` ends. The command is a real process here, because
 * what is under test is what two signals and a failed close do to its exit code.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_LOCAL_PLANE_PORT } from "../src/local-plane.ts";
import { freePort } from "./support/free-port.ts";

const cli = fileURLToPath(new URL("../bin/seorak.mjs", import.meta.url));

let directory: string;
let child: ChildProcess | undefined;
let client: Socket | undefined;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "seorak-local-dashboard-"));
});

afterEach(() => {
  client?.destroy();
  child?.kill("SIGKILL");
  rmSync(directory, { recursive: true, force: true });
});

interface Ending {
  code: number | null;
  signal: NodeJS.Signals | null;
  output: string;
}

/** Starts the command and waits until it serves. `ended` is how it ends. */
async function serve(
  port: number,
  preload: string[] = [],
  words: string[] = ["--port", String(port)],
  env: NodeJS.ProcessEnv = {},
): Promise<{ ended: Promise<Ending> }> {
  const started = spawn(
    process.execPath,
    [
      ...preload,
      "--experimental-strip-types",
      "--no-warnings=ExperimentalWarning",
      cli, "local", "dashboard", ...words,
    ],
    {
      env: { ...process.env, HOME: directory, SEORAK_DIR: directory, SEORAK_CONTROL_DIR: directory, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child = started;
  let output = "";
  const ended = once(started, "close").then(([code, signal]) => ({ code, signal, output }));
  await new Promise<void>((resolve, reject) => {
    for (const stream of [started.stdout, started.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (value: string) => {
        output += value;
        if (output.includes("Press Ctrl+C to stop.")) resolve();
      });
    }
    started.once("close", () => reject(new Error(`the command ended early\n${output}`)));
  });
  // The line above is printed just before the signal handlers are installed. An
  // answer proves that the command has gone on past both.
  await fetch(`http://127.0.0.1:${port}/live`);
  return { ended };
}

/** A request that is never finished, so the plane waits out its whole grace. */
async function unfinishedRequest(port: number): Promise<void> {
  client = connect({ host: "127.0.0.1", port });
  client.on("error", () => {});
  await once(client, "connect");
  client.write("GET /live HTTP/1.1\r\n");
}

describe("seorak local dashboard", () => {
  it("serves on SEORAK_LOCAL_PLANE_PORT, and --port goes first", async () => {
    // The default port can belong to a Seorak of whoever runs the tests.
    const guard = join(directory, "no-default-port.mjs");
    writeFileSync(guard, `
      import { Server } from "node:net";
      const listen = Server.prototype.listen;
      Server.prototype.listen = function (...args) {
        if (JSON.stringify(args).includes("${DEFAULT_LOCAL_PLANE_PORT}")) throw new Error("the default port");
        return listen.apply(this, args);
      };
    `);
    const [named, other] = [await freePort(), await freePort()];
    for (const [port, words, variable] of [
      [named, [], named],
      [named, ["--port", String(named)], other],
    ] as const) {
      const { ended } = await serve(port, ["--import", guard], [...words], { SEORAK_LOCAL_PLANE_PORT: String(variable) });
      child!.kill("SIGINT");
      const { code, output } = await ended;
      expect(output).toContain(`http://127.0.0.1:${port}`);
      expect(code).toBe(0);
    }
  });

  it("exits 0 when a second signal arrives while the plane is closing", async () => {
    const port = await freePort();
    const { ended } = await serve(port);
    await unfinishedRequest(port);

    child!.kill("SIGINT");
    child!.kill("SIGTERM");

    expect(await ended).toEqual({
      code: 0,
      signal: null,
      output: expect.not.stringContaining("ERR_SERVER_NOT_RUNNING"),
    });
  });

  it("reports a plane that fails to close and exits 1", async () => {
    // Closes the server and then says that it did not.
    const script = join(directory, "failing-close.mjs");
    writeFileSync(script, `
      import { Server } from "node:net";
      const close = Server.prototype.close;
      Server.prototype.close = function (done) {
        return close.call(this, () => done(new Error("close refused")));
      };
    `);
    const { ended } = await serve(await freePort(), ["--import", script]);

    child!.kill("SIGTERM");

    expect(await ended).toEqual({
      code: 1,
      signal: null,
      output: expect.stringContaining("local plane failed: close refused"),
    });
  });
});
