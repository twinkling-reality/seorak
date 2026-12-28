/**
 * capture-switches.test.ts: a capture switch turned off on the settings page is off for
 * the process that serves the page too, at once and until it is turned on again.
 *
 * The daemon lives for weeks and tails Codex, OpenCode and Antigravity and sweeps the
 * repositories itself. A setting that it reads once is a switch that says off while the
 * data is still recorded. Here one process does all of it: it serves `PUT /settings`,
 * tails a real rollout file and sweeps a real repository.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CAPTURE_SETTINGS, type CaptureSettings, type SessionEvent } from "@seorak/types";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resetCaptureSettingsCache } from "../src/capture-settings.ts";
import { sweepCodexRollouts } from "../src/codex-tailer.ts";
import { startLocalPlane, type StartedLocalPlane } from "../src/local-plane.ts";
import { captureSettingsPath, eventsLogPath } from "../src/paths.ts";
import { RepoSweep } from "../src/repo-sweep.ts";
import { recordAttributionPending } from "../src/survival.ts";
import { freePort } from "./support/free-port.ts";
import { makeRepo } from "./support/temp-repos.ts";

const AT = "2026-07-10T12:12:14.512Z";
const DAY_MS = 24 * 60 * 60 * 1000;
const every = (on: boolean) =>
  Object.fromEntries(Object.keys(DEFAULT_CAPTURE_SETTINGS).map((name) => [name, on])) as
    unknown as CaptureSettings;

let root: string;
let repo: string;
let sha: string;
let plane: StartedLocalPlane;
let sessions = 0;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "seorak-capture-switches-"));
  vi.stubEnv("SEORAK_DIR", join(root, "state"));
  vi.stubEnv("SEORAK_CODEX_DIR", join(root, "codex"));
  vi.stubEnv("SEORAK_MOMENTUM", undefined);
  mkdirSync(join(root, "state"));
  mkdirSync(join(root, "codex", "2026", "07", "10"), { recursive: true });
  resetCaptureSettingsCache();
  vi.spyOn(console, "log").mockImplementation(() => {});
  repo = makeRepo(root, "repo");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git("remote", "add", "origin", "https://github.com/someone/something.git");
  sha = git("rev-parse", "HEAD");
  plane = await startLocalPlane({
    port: await freePort(),
    assetsDirectory: null,
  });
});

afterEach(async () => {
  await plane.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetCaptureSettingsCache();
  rmSync(root, { recursive: true, force: true });
});

async function put(capture: CaptureSettings): Promise<void> {
  const response = await fetch(`${plane.url}/settings`, {
    method: "PUT",
    headers: { "content-type": "application/json", origin: plane.url },
    body: JSON.stringify({ capture }),
  });
  expect(response.status).toBe(200);
}

/** One more session in Codex and one more due check of its lines. Answers which switched things were stored. */
async function recorded(): Promise<Record<string, boolean>> {
  sessions += 1;
  const session = `019f4ccd-0cea-7492-a137-${String(sessions).padStart(12, "0")}`;
  const row = (type: string, payload: object) => JSON.stringify({ timestamp: AT, type, payload });
  writeFileSync(
    join(root, "codex", "2026", "07", "10", `rollout-2026-07-10T12-12-14-${session}.jsonl`),
    `${[
      row("session_meta", { id: session, cwd: repo, cli_version: "0.142.5" }),
      row("event_msg", {
        type: "patch_apply_end",
        call_id: "p",
        success: true,
        changes: { [join(repo, "a.txt")]: { type: "update", unified_diff: "+b\n-a" } },
      }),
    ].join("\n")}\n`,
  );
  recordAttributionPending({
    version: 2,
    sessionId: session,
    agent: "codex",
    repoId: "f".repeat(64),
    repoLabel: "the-repo",
    toplevel: repo,
    branch: "main",
    commits: [{ sha, added: 1, contested: 0, files: [{ path: "a.txt", added: 1 }] }],
    lastCommitAt: Date.now() - 4 * DAY_MS,
  });
  const read = () =>
    readFileSync(eventsLogPath(), { encoding: "utf8", flag: "a+" })
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as SessionEvent);
  const before = read().length;
  await sweepCodexRollouts("2020-01-01T00:00:00.000Z");
  await new RepoSweep().tick();
  const events = read().slice(before);
  const of = <K extends SessionEvent["kind"]>(kind: K) =>
    events.find((event): event is Extract<SessionEvent, { kind: K }> => event.kind === kind);
  expect(of("tool.call")).toBeDefined();
  expect(of("session.linesurvival")).toBeDefined();
  return {
    lineCounts: of("tool.call")!.linesAdded !== undefined,
    fileSignals: of("tool.call")!.fileId !== undefined,
    fileLabels: of("tool.call")!.fileLabel !== undefined,
    githubRepository: of("session.start")!.githubRepository !== undefined,
    repoLabels: of("session.linesurvival")!.repoLabel !== undefined,
    gitMomentum: of("git.momentum") !== undefined,
  };
}

// `toolchain` is read by the hooks alone, and each of them is a process of its own.
const { toolchain: _ON, ...ON } = every(true);
const { toolchain: _OFF, ...OFF } = every(false);

it("stops recording what a switch turns off, and records it again when it is turned on", async () => {
  await put(every(true));
  expect(await recorded()).toEqual(ON);
  await put(every(false));
  expect(await recorded()).toEqual(OFF);
  await put(every(true));
  expect(await recorded()).toEqual(ON);
});

it("follows a switch that another process turned, as `seorak local dashboard` does", async () => {
  await put(every(true));
  expect(await recorded()).toEqual(ON);
  const temporary = `${captureSettingsPath()}.tmp`;
  writeFileSync(temporary, JSON.stringify(every(false)));
  renameSync(temporary, captureSettingsPath());
  expect(await recorded()).toEqual(OFF);
});
