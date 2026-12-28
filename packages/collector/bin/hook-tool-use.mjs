#!/usr/bin/env node
import { parseAnyHookInput } from "../src/adapters/detect.ts";
import {
  acquireHookInvocationLease,
  createHookEventAppender,
  recordingHookFailure,
  requireHookEvent,
  resolveHookFallbackAccountRef,
} from "../src/hook-append.ts";
import { recordCheckoutOfCall } from "../src/hook-events/call-checkout.ts";
import { readRawHookInput } from "../src/hook-events/input.ts";
import { toSessionTokens } from "../src/hook-events/simple.ts";
import { toToolCall } from "../src/hook-events/tool-call.ts";

const releaseHookLease = await acquireHookInvocationLease();
if (!releaseHookLease) process.exit(0);
process.once("exit", releaseHookLease);

await recordingHookFailure(async () => {
  const appendHookEvent = createHookEventAppender();
  const input = parseAnyHookInput(readRawHookInput(), "toolUse");
  if (
    input?.phase !== "toolUse" &&
    input?.phase !== "toolUseFailure"
  ) {
    if (input?.stdoutJsonAck) process.stdout.write("{}\n");
    process.exit(0);
  }
  const fallbackAccountRef = resolveHookFallbackAccountRef(input);
  const appendOpts =
    fallbackAccountRef !== undefined ? { fallbackAccountRef } : undefined;
  await appendHookEvent(requireHookEvent(toToolCall(input)), appendOpts);
  await recordCheckoutOfCall(input);
  const tokens = toSessionTokens(input);
  if (tokens) await appendHookEvent(tokens, appendOpts);
  if (input.stdoutJsonAck) process.stdout.write("{}\n");
});
