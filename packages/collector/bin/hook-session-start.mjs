#!/usr/bin/env node
import { parseAnyHookInput } from "../src/adapters/detect.ts";
import {
  acquireHookInvocationLease,
  createHookEventAppender,
  recordingHookFailure,
  requireHookEvent,
} from "../src/hook-append.ts";
import { askOnceForEachRepo } from "../src/git.ts";
import { readRawHookInput } from "../src/hook-events/input.ts";
import {
  recordSessionStartGit,
  registerSessionStartRepo,
  toRepoToolchain,
  toSessionStart,
} from "../src/hook-events/session-start.ts";
import {
  recordHookSessionLauncher,
  recordHookSessionPid,
} from "../src/hook-session-binding.ts";

const releaseHookLease = await acquireHookInvocationLease();
if (!releaseHookLease) process.exit(0);
process.once("exit", releaseHookLease);
askOnceForEachRepo();

await recordingHookFailure(async () => {
  const appendHookEvent = createHookEventAppender();
  const input = parseAnyHookInput(readRawHookInput(), "start");
  const exitWithAck = () => {
    if (input?.stdoutJsonAck) process.stdout.write("{}\n");
    process.exit(0);
  };
  if (input?.phase !== "start") exitWithAck();
  const start = requireHookEvent(toSessionStart(input));
  if (!(await appendHookEvent(start))) exitWithAck();

  // The launcher label a spawning program declared through SEORAK_LAUNCHER, kept
  // locally beside the session and never put on the event (ADR 007). No-op unset.
  recordHookSessionLauncher(start.sessionId);

  // Bind the persistent host agent PID locally so daemon process-tree snapshots
  // can attribute descendant worker pools and test runners to this session.
  recordHookSessionPid(start.sessionId);

  // Register this session's repo into the LOCAL daemon registry from the raw cwd
  // (which is in hand here but is NEVER emitted on the event). The daemon records its
  // git momentum soon after, and in each sweep: git can take seconds, and the agent waits.
  // No-op when SEORAK_MOMENTUM=0 or the cwd is not a repo.
  registerSessionStartRepo(input);

  // Repo toolchain identity (packageManager + framework), appended alongside
  // session.start. undefined when the toolchain setting is off or nothing detected.
  // Enums + salted id only; the manifest is read on-machine and discarded.
  const toolchain = toRepoToolchain(input);
  if (toolchain && !(await appendHookEvent(toolchain))) exitWithAck();

  // Remember the start HEAD locally (no event) so session.end can compute the
  // session-bounded delta. The sha never ships; only a commit COUNT does.
  recordSessionStartGit(input);
  if (input.stdoutJsonAck) process.stdout.write("{}\n");
});
