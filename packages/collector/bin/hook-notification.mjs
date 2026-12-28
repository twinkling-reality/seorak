#!/usr/bin/env node
import { parseAnyHookInput } from "../src/adapters/detect.ts";
import {
  acquireHookInvocationLease,
  createHookEventAppender,
  recordingHookFailure,
  requireHookEvent,
  resolveHookFallbackAccountRef,
} from "../src/hook-append.ts";
import { readRawHookInput } from "../src/hook-events/input.ts";
import { toSessionNotification } from "../src/hook-events/simple.ts";

const releaseHookLease = await acquireHookInvocationLease();
if (!releaseHookLease) process.exit(0);
process.once("exit", releaseHookLease);

await recordingHookFailure(async () => {
  const appendHookEvent = createHookEventAppender();
  const input = parseAnyHookInput(readRawHookInput(), "notification");
  if (input?.phase !== "notification") {
    if (input?.stdoutJsonAck) process.stdout.write("{}\n");
    process.exit(0);
  }
  const fallbackAccountRef = resolveHookFallbackAccountRef(input);
  await appendHookEvent(
    requireHookEvent(toSessionNotification(input)),
    fallbackAccountRef !== undefined ? { fallbackAccountRef } : undefined,
  );
  if (input.stdoutJsonAck) process.stdout.write("{}\n");
});
