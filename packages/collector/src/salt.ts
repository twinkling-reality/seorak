/**
 * salt.ts: the per-machine salt and the salted id of any seed.
 *
 * Every hook takes ids from here, so it imports nothing of git.
 */
import { createHash, randomBytes } from "node:crypto";
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { readRegularFile, type NotReadReason } from "./actions/regular-file.ts";
import { repoSaltPath } from "./paths.ts";

/**
 * Per-machine salt for repoId. Read-or-create 32 random bytes (hex) at
 * `repoSaltPath()` (under the collector dir, which honors SEORAK_DIR so tests
 * get a sandboxed salt). TRADEOFF: the salt is single-machine: the same repo
 * hashes to the SAME id across sessions on this machine, but to a DIFFERENT id
 * on another machine. That is intentional: it makes repoId stable for this
 * user's longitudinal view while keeping it non-correlatable across machines
 * and non-reversible to a path/origin. If the salt file is lost, ids rotate
 * for the processes started after.
 *
 * `directory` is a collector directory to use instead of the one SEORAK_DIR
 * names, for a caller that reads a given directory's history. The file is the
 * root of every keyed ref, so it is created owner-only, and an existing file
 * is narrowed to owner-only through the descriptor it is read from, behind a
 * link or not, and that is said once.
 *
 * Only a regular file is read, opened without blocking, so a FIFO in its place
 * is never waited on. A link is followed only when this user owns it and the
 * file it opens (dotfiles keep the salt behind one).
 *
 * A salt read or created is kept for the life of the process and never read
 * again, so a fault later (a file made unreadable, a folder swapped in, no
 * descriptors left) never changes this process's ids. When the file gives no
 * salt, this process uses one of its own for that path and says once why,
 * reads the file again on each call (never creating it), and the first salt
 * the file gives replaces its own once, said once, and is kept.
 */
export function readOrCreateSalt(directory?: string): string {
  const path = repoSaltPath(directory);
  const kept = keptSalts.get(path);
  if (kept !== undefined) return kept;
  const own = ownSalts.get(path);
  if (own !== undefined) {
    const again = readSaltFile(path);
    if (again.kind !== "salt") return own;
    ownSalts.delete(path);
    say(`[seorak/collector] the repo salt at ${path} can be read again; this process uses it from now on, so its ids from before do not match its ids from now`);
    return keep(path, again.salt);
  }
  const existing = readSaltFile(path);
  if (existing.kind === "salt") return keep(path, existing.salt);
  const created = createSalt(path);
  if (created !== null) return keep(path, created);
  // Either another process put its salt in place between our read and our
  // create, or we cannot persist one. Prefer the persisted value if one is
  // now there: every process on this machine then converges on one salt.
  const winner = readSaltFile(path);
  if (winner.kind === "salt") return keep(path, winner.salt);
  // Cannot read one back: a salt of this process's own. repoId stays
  // internally consistent within the run; it just will not be stable across
  // runs, or match another process's. Honest degradation, never a throw.
  return useOwnSalt(path, winner.kind === "absent" ? "cannot be created" : winner.reason);
}

/** The salt each path gave this process, read or created: kept for the life of the process. */
const keptSalts = new Map<string, string>();

function keep(path: string, salt: string): string {
  keptSalts.set(path, salt);
  return salt;
}

/**
 * Forget every salt this process holds, so the next call reads the file
 * again. For a test that stands in another machine's salt by rewriting the
 * file within one process; nothing else calls it.
 */
export function forgetKeptSaltsForTests(): void {
  keptSalts.clear();
  ownSalts.clear();
}

/** A log line about the salt. Writing it can fail (no descriptors left for stderr); reading the salt never throws. */
function say(line: string): void {
  try {
    console.error(line);
  } catch {
    // Nothing else to tell it to.
  }
}

/** Far longer than a salt (64 hex characters); past it the file is not read. */
const SALT_FILE_MAX_BYTES = 4_096;

/** Why the salt file gave no salt, as the one log line names it. */
type SaltFileReason = "oversized" | "not a regular file" | "empty" | "not ours" | "cannot be read" | "cannot be created";

const REASONS: Record<NotReadReason, SaltFileReason> = {
  too_large: "oversized",
  not_regular: "not a regular file",
  not_ours: "not ours",
  unreadable: "cannot be read",
};

type SaltFileRead = { kind: "salt"; salt: string } | { kind: "absent" } | { kind: "none"; reason: SaltFileReason };

/** The salt in `path` when it is a regular file holding one. Never throws. */
function readSaltFile(path: string): SaltFileRead {
  const read = readRegularFile(path, SALT_FILE_MAX_BYTES, {
    followOwnLink: true,
    ownerOnly: true,
    onNarrow: () => say(`[seorak/collector] the repo salt at ${path} could be read by others; it is now owner-only`),
  });
  if (read.kind === "absent") return { kind: "absent" };
  if (read.kind === "other") return { kind: "none", reason: REASONS[read.reason] };
  const salt = read.text.trim();
  return salt.length > 0 ? { kind: "salt", salt } : { kind: "none", reason: "empty" };
}

/** Whether the ids of this process match no other's now, as the file gives no salt. */
export function hasOwnSalt(): boolean {
  readOrCreateSalt();
  return ownSalts.has(repoSaltPath());
}

/** The salt this process uses for a path whose file gave none, until the file gives one. */
const ownSalts = new Map<string, string>();

function useOwnSalt(path: string, reason: SaltFileReason): string {
  const salt = randomBytes(32).toString("hex");
  ownSalts.set(path, salt);
  // Named: the path and the reason. Never the salt, and never anything the file holds.
  say(
    `[seorak/collector] the repo salt at ${path} gives no salt (${reason}); this process uses one of its own until the file gives one, so its ids will not match other processes'`,
  );
  return salt;
}

/**
 * Create the salt file whole: every byte is written to an owner-only temp
 * file in the same folder and synced, then the temp file is hard-linked into
 * place. A reader never sees the salt empty or part-written, and the link
 * fails when the name is taken, so the first process to link wins and every
 * other reads the winner's value back: concurrent first runs (side-by-side
 * Codex and Claude capture is exactly this multi-process cold start) converge
 * on one salt and ids stay deterministic. Where hard links are not supported,
 * the salt is created in place with an exclusive create instead, which
 * converges the same way. The temp file is always removed.
 *
 * The salt when this process put it in place; null when another process did
 * first, or nothing can be written.
 */
function createSalt(path: string): string | null {
  const salt = randomBytes(32).toString("hex");
  const folder = dirname(path);
  try {
    mkdirSync(folder, { recursive: true });
  } catch {
    return null;
  }
  const temp = join(folder, `.repo-salt.tmp-${process.pid}-${randomBytes(8).toString("hex")}`);
  let made = false;
  try {
    const descriptor = openSync(temp, "wx", 0o600);
    made = true;
    try {
      const bytes = Buffer.from(salt, "utf8");
      for (let written = 0; written < bytes.length; ) written += writeSync(descriptor, bytes, written, bytes.length - written);
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    linkSync(temp, path);
    return salt;
  } catch (error) {
    if (made && (error as NodeJS.ErrnoException).code === "EEXIST") return null;
  } finally {
    if (made) {
      try {
        unlinkSync(temp);
      } catch {
        // Gone already, or the folder refuses: nothing more to do.
      }
    }
  }
  // No hard link here, or the temp file could not be written: the exclusive create in place.
  try {
    writeFileSync(path, salt, { encoding: "utf8", flag: "wx", mode: 0o600 });
    return salt;
  } catch {
    return null;
  }
}

/**
 * saltedHash(seed): a deterministic, machine-salted, non-reversible id for an
 * arbitrary seed, same salt + recipe as `repoId`. Used for DETERMINISTIC outcome
 * event ids (`saltedHash(sessionId|rung)`) so a re-emitted sweep collapses on the
 * D1 `event_id` PK for free (idempotent re-check). Stable across runs on this
 * machine, non-correlatable across machines, non-reversible.
 */
export function saltedHash(seed: string): string {
  return saltedHasher()(seed);
}

/** The same for many seeds, with one read of the salt. */
export function saltedHasher(): (seed: string) => string {
  const salt = readOrCreateSalt();
  return (seed) => createHash("sha256").update(salt).update("\0").update(seed).digest("hex");
}
