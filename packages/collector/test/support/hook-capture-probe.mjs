/**
 * hook-capture-probe.mjs: one process that behaves like a busy agent's hooks and
 * says what it did.
 *
 * An installed hook exits 0 both when it captured and when capture was revoked,
 * so a race test cannot learn from it which events it may expect to find. This
 * takes the same lease and uses the same appender, again and again, until
 * capture is revoked, and then answers with every event it was told is stored.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import {
  acquireHookInvocationLease,
  createHookEventAppender,
} from "../../src/hook-append.ts";

/**
 * A whole purge takes longer than the instant between two calls of a hook, so
 * left alone it would never fit between them. A busy machine can stop a process
 * there for as long as it likes. This does that, sometimes, at the two places
 * where it matters: after the lease directory is made and before the lease is
 * visible in it.
 */
const { linkSync, mkdirSync } = fs;
function sometimesStop() {
  if (Math.random() < 0.25) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.random() * 60);
  }
}
fs.mkdirSync = (path, options) => {
  const made = mkdirSync(path, options);
  if (String(path).endsWith(".hooks")) sometimesStop();
  return made;
};
fs.linkSync = (existing, created) => {
  sometimesStop();
  linkSync(existing, created);
};
syncBuiltinESMExports();

async function captureUntilRevoked({ stateDir, controlDir, sessionId }) {
  process.env.SEORAK_DIR = stateDir;
  process.env.SEORAK_CONTROL_DIR = controlDir;
  const captured = [];
  for (let invocation = 0; ; invocation++) {
    const release = await acquireHookInvocationLease();
    if (!release) return captured;
    try {
      // Appends queue behind one lock, so most turns only do what every writer
      // does first. That keeps many leases in flight at the moment of the
      // purge, and it is exactly what would bring a purged directory back.
      if (invocation % 4 !== 0) {
        mkdirSync(stateDir, { recursive: true });
        continue;
      }
      const eventId = randomUUID();
      const appended = await createHookEventAppender()({
        kind: "session.prompt",
        eventId,
        sessionId,
        at: new Date().toISOString(),
      });
      if (!appended) return captured;
      captured.push(eventId);
      if (captured.length === 1) process.send({ kind: "capturing" });
    } finally {
      release();
    }
  }
}

process.on("message", async (request) => {
  try {
    process.send({ kind: "revoked", captured: await captureUntilRevoked(request) });
  } catch (error) {
    process.send({ kind: "failed", message: error.stack });
  }
});
process.send({ kind: "ready" });
