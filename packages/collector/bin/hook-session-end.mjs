#!/usr/bin/env node
// Closing a terminal sends SIGHUP to all that runs in it, and this end is then the last word
// on its session. Set before the modules load, which takes longer than an agent needs to exit.
process.on("SIGHUP", () => {});

const { parseAnyHookInput } = await import("../src/adapters/detect.ts");
const { askOnceForEachRepo, readSessionStartGit } = await import("../src/git.ts");
const {
  acquireHookInvocationLease,
  createHookEventAppender,
  recordingHookFailure,
  requireHookEvent,
  resolveHookFallbackAccountRef,
} = await import("../src/hook-append.ts");
const { readRawHookInput } = await import("../src/hook-events/input.ts");
const {
  endedAlready,
  forgetCountedStart,
  forgetUsedStart,
  toOpenDiff,
  toOwedDelta,
  toSessionDelta,
  toSessionEnd,
  toSessionIntegrity,
} = await import("../src/hook-events/session-end.ts");
const { toSessionTokens } = await import("../src/hook-events/simple.ts");

const releaseHookLease = await acquireHookInvocationLease();
if (!releaseHookLease) process.exit(0);
process.once("exit", releaseHookLease);
askOnceForEachRepo();

await recordingHookFailure(async () => {
  const appendHookEvent = createHookEventAppender();
  const input = parseAnyHookInput(readRawHookInput(), "end");
  const exitWithAck = () => {
    if (input?.stdoutJsonAck) process.stdout.write("{}\n");
    process.exit(0);
  };
  if (input?.phase !== "end") exitWithAck();
  const fallbackAccountRef = resolveHookFallbackAccountRef(input);
  const appendOpts =
    fallbackAccountRef !== undefined ? { fallbackAccountRef } : undefined;
  const end = requireHookEvent(toSessionEnd(input));
  // Read before the first store and forgotten after the last one, so an end that fails or
  // is killed on the way leaves the start for the next end of this session.
  const start = readSessionStartGit(input.sessionId);
  const isRepeated = endedAlready(input.sessionId);
  if (!isRepeated && !(await appendHookEvent(end, appendOpts))) exitWithAck();

  const tokens = toSessionTokens(input);
  if (tokens) await appendHookEvent(tokens, appendOpts);
  if (isRepeated) {
    // The totals above can have grown since, and the count of the first end can be missing.
    const owed = toOwedDelta(input, start);
    if (owed && (await appendHookEvent(owed))) forgetCountedStart(input.sessionId, start, owed.repoId);
    exitWithAck();
  }

  // Session-bounded git delta (did this session ship or thrash?). undefined when
  // SEORAK_MOMENTUM=0, the cwd is not a git repo, or git could not say what is uncommitted.
  const delta = toSessionDelta(input, start);
  const deltaStored = !delta || (await appendHookEvent(delta));
  const diff = toOpenDiff(input, start, delta);
  const integrity = toSessionIntegrity(input, { ...diff, delta, start });
  const receiptStored = !integrity || (await appendHookEvent(integrity));
  if (deltaStored && receiptStored) {
    forgetUsedStart(input.sessionId, start, { cwd: input.cwd, delta, integrity, diff });
  }
  if (input.stdoutJsonAck) process.stdout.write("{}\n");
});
