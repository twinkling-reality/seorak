import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  normalize,
  parse,
  relative,
  resolve,
} from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { lstatIfExists, syncDirectorySync as syncDirectory } from "./fs-utils.ts";
import { canonicalProspectivePath, heartbeatPath } from "./paths.ts";

const LIFECYCLE_VERSION = 1;
const LIFECYCLE_KIND = "seorak-collector-lifecycle";
const OWNER_KIND = "seorak-collector-state";
const OWNER_FILE = ".seorak-state.json";
const DAEMON_OWNER_FILE = ".daemon-owner.json";
// Keeps the longest lifecycle companion candidate + durable temp name below
// the portable 255-byte NAME_MAX while leaving room for UUID claimant tokens.
const PROCESS_OWNER_TOKEN_MAX = 58;
const PROCESS_OWNER_TOKEN_PATTERN = `[A-Za-z0-9_-]{1,${PROCESS_OWNER_TOKEN_MAX}}`;

/**
 * A purge, its dry run, and a hook that withdraws after a finished purge remove
 * the lease directory, each only while it is empty, so one retry is the ordinary
 * case. The bound turns anything else that keeps taking it away into an error.
 */
const HOOK_LEASE_PUBLISH_ATTEMPTS = 20;

/**
 * What an ownership file must survive. "full" also syncs the directory, so the
 * name itself outlives a power loss. "contents" syncs only the file. That is
 * enough for a hook lease, which means nothing once its process is gone: a lost
 * name is one lease fewer to clean up, and synced contents keep a name that did
 * survive from reading as a corrupt owner. A released name can also come back. It
 * then reads like the lease of a killed hook, and the next purge clears it.
 */
type Durability = "full" | "contents";

/** Two heartbeats. After one this recent, whoever has the daemon's pid here is taken for it. */
const DAEMON_SIGN_OF_LIFE_MS = 60_000;

export type CollectorLifecyclePhase =
  | "active"
  | "purge-requested"
  | "service-stopped"
  | "hooks-removed"
  | "state-renamed"
  | "purged";

interface CollectorLifecycleRecord {
  kind: typeof LIFECYCLE_KIND;
  version: typeof LIFECYCLE_VERSION;
  stateKey: string;
  phase: CollectorLifecyclePhase;
  token: string;
  tombstone?: string;
  device?: number;
  inode?: number;
}

interface CollectorOwnerRecord {
  kind: typeof OWNER_KIND;
  version: typeof LIFECYCLE_VERSION;
  stateKey: string;
}

interface ProcessOwnerRecord {
  pid: number;
  token: string;
  claimVersion?: 1;
}

interface ProcessOwnerSnapshot extends ProcessOwnerRecord {
  device: number;
  inode: number;
  writtenAtMs: number;
}

type ProcessOwnerInspection =
  | { kind: "absent" }
  | { kind: "changed" }
  | { kind: "invalid" }
  | { kind: "valid"; owner: ProcessOwnerSnapshot };

export interface CollectorLifecyclePaths {
  stateDir: string;
  stateKey: string;
  controlDir: string;
  lifecycle: string;
  lock: string;
  owner: string;
  daemonOwner: string;
  hookLeases: string;
}

export interface PurgePlan extends CollectorLifecyclePaths {
  stateExists: boolean;
  phase: CollectorLifecyclePhase | "absent";
  tombstone: string | null;
}

export interface LifecycleEnvironment {
  homeDir?: string;
  cwd?: string;
  controlDir?: string;
  /**
   * Whether the pid is known to have gone to somebody else after `atMs`. The start of the
   * daemon gives it, and so do the commands that take the lifecycle lock or purge. A hook
   * does not, because it costs a `ps`, nor does a command that only asks whether the daemon
   * runs. Without it every live pid is the owner.
   */
  pidWasReused?: (pid: number, atMs: number) => boolean;
}

export interface PurgeFilesystem {
  removeDirectory?: (path: string) => void;
}

function stateKey(stateDir: string): string {
  return createHash("sha256").update(stateDir).digest("hex");
}

function configuredControlDir(homeDir: string): string {
  const configured = process.env.SEORAK_CONTROL_DIR;
  if (configured !== undefined) {
    if (!isAbsolute(configured)) {
      throw new Error("SEORAK_CONTROL_DIR must be an absolute path.");
    }
    return normalize(configured);
  }
  return join(homeDir, ".config", "seorak", "collector-lifecycle");
}

/**
 * Freeze every lifecycle path before taking a lock or mutating the filesystem.
 * The state key is a hash so the durable, outside-target revocation record never
 * copies a username, repo path, or any captured collector data.
 */
export function resolveCollectorLifecyclePaths(
  stateDir: string,
  environment: LifecycleEnvironment = {},
): CollectorLifecyclePaths {
  if (!stateDir || !isAbsolute(stateDir)) {
    throw new Error("SEORAK_DIR must be an absolute path.");
  }
  const resolvedStateDir = normalize(resolve(stateDir));
  if (
    existsSync(resolvedStateDir) &&
    lstatIfExists(resolvedStateDir)?.isSymbolicLink()
  ) {
    throw new Error("SEORAK_DIR must not be a symbolic link.");
  }
  const frozenStateDir = normalize(canonicalProspectivePath(resolvedStateDir));
  const homeDir = normalize(resolve(environment.homeDir ?? homedir()));
  if (
    environment.controlDir !== undefined &&
    !isAbsolute(environment.controlDir)
  ) {
    throw new Error(
      "collector lifecycle control directory must be an absolute path.",
    );
  }
  const controlDir = normalize(
    resolve(environment.controlDir ?? configuredControlDir(homeDir)),
  );
  const key = stateKey(frozenStateDir);
  return {
    stateDir: frozenStateDir,
    stateKey: key,
    controlDir,
    lifecycle: join(controlDir, `${key}.json`),
    lock: join(controlDir, `${key}.lock`),
    owner: join(frozenStateDir, OWNER_FILE),
    daemonOwner: join(frozenStateDir, DAEMON_OWNER_FILE),
    hookLeases: join(controlDir, `${key}.hooks`),
  };
}

function isPathEqualOrAncestor(ancestor: string, candidate: string): boolean {
  const rel = relative(ancestor, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function readJsonObject(path: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${path} is not a JSON object.`);
  }
  return parsed as Record<string, unknown>;
}

function parseLifecycleRecord(
  paths: CollectorLifecyclePaths,
): CollectorLifecycleRecord | null {
  if (!existsSync(paths.lifecycle)) return null;
  const stat = lstatSync(paths.lifecycle);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(
      `collector lifecycle record is not a regular file: ${paths.lifecycle}`,
    );
  }
  const raw = readJsonObject(paths.lifecycle);
  const phases: readonly CollectorLifecyclePhase[] = [
    "active",
    "purge-requested",
    "service-stopped",
    "hooks-removed",
    "state-renamed",
    "purged",
  ];
  if (
    raw.kind !== LIFECYCLE_KIND ||
    raw.version !== LIFECYCLE_VERSION ||
    raw.stateKey !== paths.stateKey ||
    typeof raw.token !== "string" ||
    raw.token.length === 0 ||
    typeof raw.phase !== "string" ||
    !phases.includes(raw.phase as CollectorLifecyclePhase) ||
    (raw.tombstone !== undefined &&
      (typeof raw.tombstone !== "string" ||
        basename(raw.tombstone) !== raw.tombstone)) ||
    (raw.device !== undefined && !Number.isSafeInteger(raw.device)) ||
    (raw.inode !== undefined && !Number.isSafeInteger(raw.inode))
  ) {
    throw new Error(
      `collector lifecycle record is invalid: ${paths.lifecycle}`,
    );
  }
  return raw as unknown as CollectorLifecycleRecord;
}

function parseOwnerRecord(
  paths: CollectorLifecyclePaths,
): CollectorOwnerRecord | null {
  if (!existsSync(paths.owner)) return null;
  const stat = lstatSync(paths.owner);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(
      `collector state owner is not a regular file: ${paths.owner}`,
    );
  }
  const raw = readJsonObject(paths.owner);
  if (
    raw.kind !== OWNER_KIND ||
    raw.version !== LIFECYCLE_VERSION ||
    raw.stateKey !== paths.stateKey
  ) {
    throw new Error(`collector state owner is invalid: ${paths.owner}`);
  }
  return raw as unknown as CollectorOwnerRecord;
}

function writeDurableJson(
  path: string,
  value: unknown,
  durability: Durability = "full",
): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  let descriptor: number | undefined;
  try {
    descriptor = openSync(temporary, "wx", 0o600);
    writeFileSync(descriptor, `${JSON.stringify(value)}\n`, "utf8");
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    renameSync(temporary, path);
    if (durability === "full") syncDirectory(dirname(path));
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
    rmSync(temporary, { force: true });
  }
}

function writeLifecycleRecord(
  paths: CollectorLifecyclePaths,
  record: CollectorLifecycleRecord,
): void {
  writeDurableJson(paths.lifecycle, record);
}

function processIsAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function inspectProcessOwner(path: string): ProcessOwnerInspection {
  let before: ReturnType<typeof lstatSync>;
  try {
    before = lstatSync(path);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { kind: "absent" }
      : { kind: "invalid" };
  }
  if (!before.isFile() || before.isSymbolicLink()) return { kind: "invalid" };

  let serialized: string;
  try {
    serialized = readFileSync(path, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { kind: "changed" }
      : { kind: "invalid" };
  }

  let after: ReturnType<typeof lstatSync>;
  try {
    after = lstatSync(path);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { kind: "changed" }
      : { kind: "invalid" };
  }
  // The time too: a file system may give the inode of a removed file to the next one.
  if (
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.mtimeMs !== after.mtimeMs
  ) {
    return { kind: "changed" };
  }

  try {
    const parsed: unknown = JSON.parse(serialized);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return { kind: "invalid" };
    }
    const raw = parsed as Record<string, unknown>;
    if (
      !Number.isSafeInteger(raw.pid) ||
      (raw.pid as number) <= 0 ||
      typeof raw.token !== "string" ||
      raw.token.length === 0 ||
      raw.token.length > PROCESS_OWNER_TOKEN_MAX ||
      !/^[A-Za-z0-9_-]+$/.test(raw.token) ||
      (raw.claimVersion !== undefined && raw.claimVersion !== 1)
    ) {
      return { kind: "invalid" };
    }
    return {
      kind: "valid",
      owner: {
        pid: raw.pid as number,
        token: raw.token,
        ...(raw.claimVersion === 1 ? { claimVersion: 1 as const } : {}),
        device: after.dev,
        inode: after.ino,
        writtenAtMs: after.mtimeMs,
      },
    };
  } catch {
    return { kind: "invalid" };
  }
}

/** Somebody has the owner's pid, and is not known to have got it after the owner's last sign of life. */
function ownerIsAlive(
  pid: number,
  lastSignMs: number,
  environment: LifecycleEnvironment,
): boolean {
  return (
    processIsAlive(pid) && environment.pidWasReused?.(pid, lastSignMs) !== true
  );
}

/**
 * The heartbeat is a later sign of life than the lease, which is written once. A fresh one
 * ends the question: in a second container that shares this directory, another process may
 * have that pid.
 */
function daemonIsAlive(
  paths: CollectorLifecyclePaths,
  owner: ProcessOwnerSnapshot,
  environment: LifecycleEnvironment,
): boolean {
  const heartbeat = lstatIfExists(heartbeatPath(paths.stateDir))?.mtimeMs ?? 0;
  const lastSignMs = Math.max(owner.writtenAtMs, heartbeat);
  if (Date.now() - lastSignMs < DAEMON_SIGN_OF_LIFE_MS) return processIsAlive(owner.pid);
  return ownerIsAlive(owner.pid, lastSignMs, environment);
}

function readProcessOwner(path: string): ProcessOwnerSnapshot | null {
  const inspection = inspectProcessOwner(path);
  return inspection.kind === "valid" ? inspection.owner : null;
}

function publishProcessOwner(
  path: string,
  owner: ProcessOwnerRecord,
  durability: Durability = "full",
): "published" | "exists" {
  const candidate = `${path}.${owner.pid}.${owner.token}.candidate`;
  try {
    writeDurableJson(candidate, owner, durability);
    try {
      linkSync(candidate, path);
      if (durability === "full") syncDirectory(dirname(path));
      return "published";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return "exists";
      throw error;
    }
  } finally {
    rmSync(candidate, { force: true });
  }
}

function exclusiveOwnerCompanion(path: string, token: string): string {
  return `${path}.${token}.owner`;
}

interface ReclaimAnchor {
  path: string;
  claimantPid: number;
}

type ReclaimAnchorInspection =
  | { kind: "absent" }
  | { kind: "changed" }
  | { kind: "invalid" }
  | { kind: "valid"; anchor: ReclaimAnchor };

interface OwnershipArtifact {
  kind: "companion" | "reclaim" | "candidate" | "temporary";
  ownerToken: string;
  actorPid?: number;
  incompleteAllowed?: boolean;
}

function reclaimAnchorPath(
  companionPath: string,
  claimantPid: number,
  claimantToken: string,
): string {
  return `${companionPath}.reclaim.${claimantPid}.${claimantToken}`;
}

function inspectReclaimAnchor(
  companionPath: string,
  expected: ProcessOwnerSnapshot,
): ReclaimAnchorInspection {
  const directory = dirname(companionPath);
  const prefix = `${basename(companionPath)}.reclaim.`;
  let entries: string[];
  try {
    entries = readdirSync(directory);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { kind: "absent" }
      : { kind: "invalid" };
  }
  const matches = entries.filter((entry) => entry.startsWith(prefix));
  if (matches.length === 0) return { kind: "absent" };
  if (matches.length !== 1) return { kind: "invalid" };

  const entry = matches[0]!;
  const identity = entry
    .slice(prefix.length)
    .match(
      new RegExp(`^([1-9][0-9]*)\\.(${PROCESS_OWNER_TOKEN_PATTERN})$`),
    );
  if (!identity) return { kind: "invalid" };
  const claimantPid = Number(identity[1]);
  if (!Number.isSafeInteger(claimantPid)) return { kind: "invalid" };

  const path = join(directory, entry);
  const inspection = inspectProcessOwner(path);
  if (inspection.kind === "absent" || inspection.kind === "changed") {
    return { kind: "changed" };
  }
  if (
    inspection.kind !== "valid" ||
    !sameOwner(inspection.owner, expected)
  ) {
    return { kind: "invalid" };
  }
  return {
    kind: "valid",
    anchor: { path, claimantPid },
  };
}

function parseOwnershipArtifact(
  canonicalPath: string,
  entry: string,
): OwnershipArtifact | null {
  const prefix = `${basename(canonicalPath)}.`;
  if (!entry.startsWith(prefix)) return null;
  const rest = entry.slice(prefix.length);
  const token = PROCESS_OWNER_TOKEN_PATTERN;

  let match = rest.match(new RegExp(`^(${token})\\.owner$`));
  if (match) return { kind: "companion", ownerToken: match[1]! };

  match = rest.match(
    new RegExp(
      `^(${token})\\.owner\\.reclaim\\.([1-9][0-9]*)\\.(${token})$`,
    ),
  );
  if (match) {
    const actorPid = Number(match[2]);
    return Number.isSafeInteger(actorPid)
      ? { kind: "reclaim", ownerToken: match[1]!, actorPid }
      : null;
  }

  match = rest.match(
    new RegExp(
      `^(${token})\\.owner\\.([1-9][0-9]*)\\.(${token})\\.candidate$`,
    ),
  );
  if (match && match[1] === match[3]) {
    const actorPid = Number(match[2]);
    return Number.isSafeInteger(actorPid)
      ? {
          kind: "candidate",
          ownerToken: match[1]!,
          actorPid,
          incompleteAllowed: true,
        }
      : null;
  }

  match = rest.match(
    new RegExp(
      `^(${token})\\.owner\\.([1-9][0-9]*)\\.(${token})\\.candidate\\.` +
        `[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.tmp$`,
    ),
  );
  if (match && match[1] === match[3]) {
    const actorPid = Number(match[2]);
    return Number.isSafeInteger(actorPid)
      ? {
          kind: "temporary",
          ownerToken: match[1]!,
          actorPid,
          incompleteAllowed: true,
        }
      : null;
  }

  match = rest.match(new RegExp(`^(${token})\\.candidate$`));
  return match
    ? { kind: "candidate", ownerToken: match[1]! }
    : null;
}

function unlinkStableOwnershipArtifact(
  canonicalPath: string,
  artifactPath: string,
): void {
  let before: ReturnType<typeof lstatSync>;
  try {
    before = lstatSync(artifactPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (!before.isFile() || before.isSymbolicLink()) return;
  if (inspectProcessOwner(canonicalPath).kind !== "absent") return;
  let after: ReturnType<typeof lstatSync>;
  try {
    after = lstatSync(artifactPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (before.dev !== after.dev || before.ino !== after.ino) return;
  try {
    unlinkSync(artifactPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/**
 * Publication and reclamation artifacts carry only PID/token owner records.
 * With no canonical authority, a complete artifact owned by a dead process is
 * unreachable state and can be removed without naming a later canonical owner.
 */
function reclaimOrphanedOwnershipArtifacts(path: string): void {
  if (inspectProcessOwner(path).kind !== "absent") return;
  const directory = dirname(path);
  let entries: string[];
  try {
    entries = readdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    const artifactIdentity = parseOwnershipArtifact(path, entry);
    if (!artifactIdentity) continue;
    const artifactPath = join(directory, entry);
    const artifact = inspectProcessOwner(artifactPath);
    const actorPid = artifactIdentity.actorPid;
    if (actorPid !== undefined && processIsAlive(actorPid)) continue;
    if (artifact.kind !== "valid") {
      if (
        artifactIdentity.incompleteAllowed === true &&
        actorPid !== undefined
      ) {
        unlinkStableOwnershipArtifact(path, artifactPath);
      }
      continue;
    }
    if (
      artifact.owner.token !== artifactIdentity.ownerToken ||
      (actorPid !== undefined &&
        artifactIdentity.kind !== "reclaim" &&
        artifact.owner.pid !== actorPid) ||
      processIsAlive(artifact.owner.pid)
    ) {
      continue;
    }
    unlinkStableOwnershipArtifact(path, artifactPath);
  }
  syncDirectory(directory);
}

/**
 * A retained token-specific hard link makes stale-owner reclamation a claim:
 * a contender atomically moves it to a claimant-specific path before removing
 * the canonical name. If that contender dies, a successor atomically transfers
 * the same inode anchor and continues; no recovery step can name a later owner.
 */
function publishExclusiveProcessOwner(
  path: string,
  owner: ProcessOwnerRecord,
): "published" | "exists" {
  reclaimOrphanedOwnershipArtifacts(path);
  const companion = exclusiveOwnerCompanion(path, owner.token);
  if (publishProcessOwner(companion, owner) === "exists") return "exists";
  let canonicalPublished = false;
  try {
    try {
      linkSync(companion, path);
      syncDirectory(dirname(path));
      canonicalPublished = true;
      return "published";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return "exists";
      throw error;
    }
  } finally {
    if (!canonicalPublished) rmSync(companion, { force: true });
  }
}

function sameOwner(
  owner: ProcessOwnerSnapshot,
  expected: ProcessOwnerSnapshot,
): boolean {
  return (
    owner.device === expected.device &&
    owner.inode === expected.inode &&
    owner.pid === expected.pid &&
    owner.token === expected.token &&
    owner.claimVersion === expected.claimVersion
  );
}

function releaseExclusiveProcessOwner(path: string, token: string): void {
  const companionPath = exclusiveOwnerCompanion(path, token);
  const companion = inspectProcessOwner(companionPath);
  const canonical = inspectProcessOwner(path);
  if (
    companion.kind !== "valid" ||
    canonical.kind !== "valid" ||
    companion.owner.token !== token ||
    canonical.owner.token !== token ||
    companion.owner.claimVersion !== 1 ||
    canonical.owner.claimVersion !== 1 ||
    companion.owner.device !== canonical.owner.device ||
    companion.owner.inode !== canonical.owner.inode
  ) {
    return;
  }
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  // Given up from here on. A purge waits for just that and then deletes the folder.
  try {
    const confirmed = inspectProcessOwner(companionPath);
    if (
      confirmed.kind === "valid" &&
      confirmed.owner.token === token &&
      confirmed.owner.claimVersion === 1 &&
      confirmed.owner.device === companion.owner.device &&
      confirmed.owner.inode === companion.owner.inode
    ) {
      unlinkSync(companionPath);
    }
    syncDirectory(dirname(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function reclaimExclusiveProcessOwner(
  path: string,
  expected: ProcessOwnerSnapshot,
  isAlive: () => boolean,
): "reclaimed" | "changed" | "invalid" {
  const companionPath = exclusiveOwnerCompanion(path, expected.token);
  if (isAlive()) return "changed";

  for (let attempt = 0; attempt < 3; attempt++) {
    const canonical = inspectProcessOwner(path);
    if (
      canonical.kind === "absent" ||
      canonical.kind === "changed" ||
      (canonical.kind === "valid" && !sameOwner(canonical.owner, expected))
    ) {
      return "changed";
    }
    if (canonical.kind !== "valid") return "invalid";

    const companion = inspectProcessOwner(companionPath);
    if (companion.kind === "valid") {
      if (!sameOwner(companion.owner, expected)) return "invalid";
      const claimPath = reclaimAnchorPath(
        companionPath,
        process.pid,
        randomUUID(),
      );
      try {
        renameSync(companionPath, claimPath);
        syncDirectory(dirname(path));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      return completeExclusiveOwnerReclaim(path, expected, claimPath, isAlive);
    }
    if (companion.kind === "invalid") return "invalid";
    if (companion.kind === "changed") continue;

    const claim = inspectReclaimAnchor(companionPath, expected);
    if (claim.kind === "invalid") return "invalid";
    if (claim.kind === "changed") continue;
    if (claim.kind === "valid") {
      if (processIsAlive(claim.anchor.claimantPid)) return "changed";
      const transferredPath = reclaimAnchorPath(
        companionPath,
        process.pid,
        randomUUID(),
      );
      try {
        renameSync(claim.anchor.path, transferredPath);
        syncDirectory(dirname(path));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      return completeExclusiveOwnerReclaim(path, expected, transferredPath, isAlive);
    }

    let linked = false;
    try {
      linkSync(path, companionPath);
      syncDirectory(dirname(path));
      linked = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST" || code === "ENOENT") continue;
      throw error;
    }
    const repaired = inspectProcessOwner(companionPath);
    if (
      repaired.kind !== "valid" ||
      !sameOwner(repaired.owner, expected)
    ) {
      if (linked) rmSync(companionPath, { force: true });
      return repaired.kind === "invalid" ? "invalid" : "changed";
    }
  }
  return "changed";
}

function completeExclusiveOwnerReclaim(
  path: string,
  expected: ProcessOwnerSnapshot,
  claimPath: string,
  isAlive: () => boolean,
): "reclaimed" | "changed" | "invalid" {
  const claim = inspectProcessOwner(claimPath);
  const canonical = inspectProcessOwner(path);
  if (
    claim.kind !== "valid" ||
    canonical.kind !== "valid" ||
    !sameOwner(claim.owner, expected) ||
    !sameOwner(canonical.owner, expected)
  ) {
    return claim.kind === "invalid" || canonical.kind === "invalid"
      ? "invalid"
      : "changed";
  }
  if (isAlive()) return "changed";

  unlinkSync(path);
  syncDirectory(dirname(path));
  try {
    unlinkSync(claimPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  syncDirectory(dirname(path));
  return "reclaimed";
}

function removeOwnedFile(
  path: string,
  token: string,
  durability: Durability = "full",
): void {
  const owner = readProcessOwner(path);
  if (owner?.token !== token) return;
  unlinkSync(path);
  if (durability === "full") syncDirectory(dirname(path));
}

/**
 * Serialize init, login, and uninstall. Hooks never take this lock, because a
 * command may hold it for as long as a person takes to answer. A complete owner
 * is published through one hard link, while a retained token-specific companion
 * makes both release and dead-owner reclamation successor-safe.
 */
export function acquireCollectorLifecycleLock(
  paths: CollectorLifecyclePaths,
  environment: LifecycleEnvironment = {},
): () => void {
  mkdirSync(paths.controlDir, { recursive: true, mode: 0o700 });
  const token = randomUUID();
  const owner = {
    pid: process.pid,
    token,
    claimVersion: 1,
  } satisfies ProcessOwnerRecord;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (publishExclusiveProcessOwner(paths.lock, owner) === "published") {
      return () => releaseExclusiveProcessOwner(paths.lock, token);
    }
    const inspection = inspectProcessOwner(paths.lock);
    if (inspection.kind === "absent" || inspection.kind === "changed") continue;
    if (inspection.kind === "invalid") {
      throw new Error(
        "the Seorak lifecycle lock is incomplete or corrupt; refusing to reclaim it.",
      );
    }
    const existing = inspection.owner;
    const isAlive = () => ownerIsAlive(existing.pid, existing.writtenAtMs, environment);
    if (isAlive()) {
      throw new Error("another Seorak lifecycle command is already running.");
    }
    const reclaimed = reclaimExclusiveProcessOwner(paths.lock, existing, isAlive);
    if (reclaimed === "invalid") {
      throw new Error(
        "the Seorak lifecycle lock is incomplete or corrupt; refusing to reclaim it.",
      );
    }
  }
  throw new Error("another Seorak lifecycle command is changing ownership.");
}

/**
 * Register this process as a hook that may write, or return null when capture
 * has been revoked. Null means nothing else: a lease that cannot be published
 * throws, so a caller never mistakes a failure for a purge.
 *
 * No lock is taken. The order does the work instead. A purge writes its record
 * and then reads the leases; a hook publishes its lease and then reads the
 * record. Whichever is second sees the first, so a purge waits for every hook
 * that goes on, and a hook the purge did not see withdraws before it has touched
 * the state directory.
 */
export async function acquireHookCaptureLease(
  paths: CollectorLifecyclePaths,
): Promise<(() => void) | null> {
  const token = randomUUID();
  const leasePath = join(paths.hookLeases, `${token}.json`);
  const owner = { pid: process.pid, token } satisfies ProcessOwnerRecord;
  const release = (): void => removeOwnedFile(leasePath, token, "contents");

  for (let attempt = 1; ; attempt++) {
    // Read again on every attempt, so a finished purge ends the retries here. An
    // attempt that succeeds in spite of one is undone by the withdrawal below.
    if (lifecycleRecordRevokes(parseLifecycleRecord(paths))) return null;
    try {
      mkdirSync(paths.hookLeases, { recursive: true, mode: 0o700 });
      if (publishProcessOwner(leasePath, owner, "contents") !== "published") {
        throw new Error("collector hook lease collision.");
      }
      break;
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== "ENOENT" ||
        attempt === HOOK_LEASE_PUBLISH_ATTEMPTS
      ) {
        throw error;
      }
    }
  }

  // True until it is read, so a record that cannot be read withdraws as well.
  let revoked = true;
  try {
    revoked = lifecycleRecordRevokes(parseLifecycleRecord(paths));
  } finally {
    if (revoked) release();
  }
  if (!revoked) return release;

  // The purge clears this directory after it writes "purged". When that has
  // already happened, the last hook to withdraw is the one that has to.
  if (parseLifecycleRecord(paths)?.phase === "purged") {
    hookCaptureLeaseStatus(paths);
  }
  return null;
}

export function hookCaptureLeaseStatus(
  paths: CollectorLifecyclePaths,
  environment: LifecycleEnvironment = {},
): "clear" | "live" | "invalid" {
  if (!existsSync(paths.hookLeases)) return "clear";
  const directory = lstatIfExists(paths.hookLeases);
  if (directory === null) return "clear";
  if (!directory.isDirectory() || directory.isSymbolicLink()) return "invalid";
  let names: string[];
  try {
    names = readdirSync(paths.hookLeases);
  } catch (error) {
    // Withdrawing hooks remove the empty directory too.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "clear";
    throw error;
  }
  let live = false;
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const leasePath = join(paths.hookLeases, name);
    const owner = readProcessOwner(leasePath);
    if (!owner) {
      if (!existsSync(leasePath)) continue;
      return "invalid";
    }
    if (ownerIsAlive(owner.pid, owner.writtenAtMs, environment)) {
      live = true;
      continue;
    }
    try {
      unlinkSync(leasePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return "invalid";
    }
  }
  if (!live) {
    try {
      if (readdirSync(paths.hookLeases).length === 0) {
        rmdirSync(paths.hookLeases);
      }
    } catch {
      // Another owner may be releasing concurrently; the next inspection proves it.
    }
  }
  return live ? "live" : "clear";
}

function validateSafeTarget(
  paths: CollectorLifecyclePaths,
  environment: LifecycleEnvironment,
): { canonical: string; exists: boolean } {
  const canonical = normalize(canonicalProspectivePath(paths.stateDir));
  const canonicalHome = normalize(
    canonicalProspectivePath(resolve(environment.homeDir ?? homedir())),
  );
  const canonicalCwd = normalize(
    canonicalProspectivePath(resolve(environment.cwd ?? process.cwd())),
  );
  const canonicalControl = normalize(
    canonicalProspectivePath(paths.controlDir),
  );
  if (
    canonical === parse(canonical).root ||
    isPathEqualOrAncestor(canonical, canonicalHome) ||
    isPathEqualOrAncestor(canonical, canonicalCwd) ||
    isPathEqualOrAncestor(canonical, canonicalControl)
  ) {
    throw new Error(`refusing unsafe collector state path: ${paths.stateDir}`);
  }

  if (!existsSync(paths.stateDir)) return { canonical, exists: false };
  const stat = lstatSync(paths.stateDir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(
      `collector state path is not a real directory: ${paths.stateDir}`,
    );
  }
  const uid = process.getuid?.();
  if (uid !== undefined && stat.uid !== uid) {
    throw new Error(
      `collector state path is not owned by the current user: ${paths.stateDir}`,
    );
  }
  return { canonical, exists: true };
}

function isDefaultStateDir(
  paths: CollectorLifecyclePaths,
  homeDir: string,
): boolean {
  return (
    paths.stateDir ===
    normalize(canonicalProspectivePath(resolve(homeDir, ".seorak")))
  );
}

/**
 * `setup` claims a directory before any hook, daemon, or durable runtime can
 * write to it. A custom pre-existing non-empty directory is never adopted
 * implicitly.
 */
export function claimCollectorState(
  paths: CollectorLifecyclePaths,
  environment: LifecycleEnvironment = {},
): void {
  const safe = validateSafeTarget(paths, environment);
  const homeDir = normalize(resolve(environment.homeDir ?? homedir()));
  if (!safe.exists) {
    mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  }
  const owner = parseOwnerRecord(paths);
  if (owner) return;
  if (
    safe.exists &&
    !isDefaultStateDir(paths, homeDir) &&
    // A setup that was killed leaves the temporary file of the record written below.
    readdirSync(paths.stateDir).some((name) => !/^\.seorak-state\.json\.[0-9a-f-]{36}\.tmp$/.test(name))
  ) {
    throw new Error(
      `refusing to claim non-empty custom collector state directory: ${paths.stateDir}`,
    );
  }
  writeDurableJson(paths.owner, {
    kind: OWNER_KIND,
    version: LIFECYCLE_VERSION,
    stateKey: paths.stateKey,
  } satisfies CollectorOwnerRecord);
}

export function assertCollectorCanInitialize(
  paths: CollectorLifecyclePaths,
  invocation: string = "seorak",
): void {
  const record = parseLifecycleRecord(paths);
  if (record && record.phase !== "active" && record.phase !== "purged") {
    throw new Error(
      `collector purge is incomplete (${record.phase}); finish it with \`${invocation} uninstall --purge\` first.`,
    );
  }
}

export function activateCollectorState(paths: CollectorLifecyclePaths): void {
  writeLifecycleRecord(paths, {
    kind: LIFECYCLE_KIND,
    version: LIFECYCLE_VERSION,
    stateKey: paths.stateKey,
    phase: "active",
    token: randomUUID(),
  });
}

/** Absence preserves pre-feature installations. */
function lifecycleRecordRevokes(record: CollectorLifecycleRecord | null): boolean {
  return record !== null && record.phase !== "active";
}

/**
 * Whether a purge has revoked capture, for a caller that ends quietly when it
 * has. Throws when the record cannot be read, which is a failure and not a purge.
 */
export function readCollectorCaptureRevocation(
  stateDir: string,
  environment: LifecycleEnvironment = {},
): boolean {
  return lifecycleRecordRevokes(
    parseLifecycleRecord(resolveCollectorLifecyclePaths(stateDir, environment)),
  );
}

/**
 * Fast fail-closed gate for daemon startup, local ingest, and what a hook keeps
 * beside its event. A malformed record is treated as revoked.
 */
export function collectorCaptureRevoked(
  stateDir: string,
  environment: LifecycleEnvironment = {},
): boolean {
  try {
    return readCollectorCaptureRevocation(stateDir, environment);
  } catch {
    return true;
  }
}

/**
 * Why hooks record nothing, for `seorak status`: a purge that began and did not
 * finish, one that finished, or a record that cannot be read. "active" when no
 * purge stands in the way.
 */
export function collectorCaptureState(
  stateDir: string,
  environment: LifecycleEnvironment = {},
): "active" | "purging" | "purged" | "unreadable" {
  try {
    const record = parseLifecycleRecord(resolveCollectorLifecyclePaths(stateDir, environment));
    if (record === null || !lifecycleRecordRevokes(record)) return "active";
    return record.phase === "purged" ? "purged" : "purging";
  } catch {
    return "unreadable";
  }
}

/** The purge's record names no folder, and there is one. Deleting it is the person's to decide. */
function madeSincePurgeBegan(paths: CollectorLifecyclePaths): string {
  return (
    `there was no collector data when this purge began, and ${paths.stateDir} was made since. ` +
    "A purge deletes only what it found, so look into that folder and delete it by hand"
  );
}

export function planCollectorPurge(
  paths: CollectorLifecyclePaths,
  environment: LifecycleEnvironment = {},
): PurgePlan {
  const safe = validateSafeTarget(paths, environment);
  const record = parseLifecycleRecord(paths);
  const homeDir = normalize(resolve(environment.homeDir ?? homedir()));
  if (
    safe.exists &&
    !parseOwnerRecord(paths) &&
    !isDefaultStateDir(paths, homeDir)
  ) {
    throw new Error(
      record !== null && record.phase !== "active" && record.phase !== "purged" && record.inode === undefined
        ? madeSincePurgeBegan(paths)
        : `refusing to purge an unowned custom collector state directory: ${paths.stateDir}`,
    );
  }
  const tombstone =
    record?.tombstone !== undefined
      ? join(dirname(paths.stateDir), record.tombstone)
      : null;
  if (tombstone && existsSync(tombstone)) {
    const stat = lstatSync(tombstone);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`collector purge tombstone is unsafe: ${tombstone}`);
    }
  }
  return {
    ...paths,
    stateExists: safe.exists,
    phase: record?.phase ?? "absent",
    tombstone,
  };
}

export function beginCollectorPurge(
  paths: CollectorLifecyclePaths,
): CollectorLifecycleRecord {
  const current = parseLifecycleRecord(paths);
  if (current && current.phase !== "active" && current.phase !== "purged") {
    return current;
  }
  const stat = existsSync(paths.stateDir) ? lstatSync(paths.stateDir) : null;
  const next: CollectorLifecycleRecord = {
    kind: LIFECYCLE_KIND,
    version: LIFECYCLE_VERSION,
    stateKey: paths.stateKey,
    phase: "purge-requested",
    token: randomUUID(),
    ...(stat ? { device: stat.dev, inode: stat.ino } : {}),
  };
  writeLifecycleRecord(paths, next);
  return next;
}

export function advanceCollectorPurge(
  paths: CollectorLifecyclePaths,
  phase: Exclude<CollectorLifecyclePhase, "active" | "purge-requested">,
): void {
  const current = parseLifecycleRecord(paths);
  if (!current || current.phase === "active") {
    throw new Error("collector purge has not been requested.");
  }
  const order: readonly CollectorLifecyclePhase[] = [
    "active",
    "purge-requested",
    "service-stopped",
    "hooks-removed",
    "state-renamed",
    "purged",
  ];
  if (order.indexOf(phase) <= order.indexOf(current.phase)) return;
  writeLifecycleRecord(paths, { ...current, phase });
}

/** A lease that stops a purge. A live one goes away, an invalid one does not. */
class HookLeaseError extends Error {
  readonly status: "live" | "invalid";

  constructor(status: "live" | "invalid") {
    super(
      status === "live"
        ? "collector hook capture is still active."
        : "collector hook ownership is invalid.",
    );
    this.status = status;
  }
}

/**
 * Atomically removes the canonical state namespace before recursive deletion.
 * A failed rm leaves only the exact journal-bound tombstone for a safe retry.
 */
export function purgeCollectorStateDirectory(
  paths: CollectorLifecyclePaths,
  environment: LifecycleEnvironment = {},
  filesystem: PurgeFilesystem = {},
): void {
  const hookLeases = hookCaptureLeaseStatus(paths, environment);
  if (hookLeases !== "clear") throw new HookLeaseError(hookLeases);
  validateSafeTarget(paths, environment);
  let record = parseLifecycleRecord(paths);
  if (!record || record.phase === "active") {
    throw new Error("collector purge has not been requested.");
  }

  let tombstoneName = record.tombstone;
  if (!tombstoneName) {
    tombstoneName = `.seorak-purge-${record.token}`;
    record = { ...record, tombstone: tombstoneName };
    writeLifecycleRecord(paths, record);
  }
  const tombstone = join(dirname(paths.stateDir), tombstoneName);

  if (existsSync(paths.stateDir)) {
    if (existsSync(tombstone)) {
      throw new Error(`collector purge tombstone already exists: ${tombstone}`);
    }
    const before = lstatSync(paths.stateDir);
    if (before.isSymbolicLink() || !before.isDirectory()) {
      throw new Error(
        `collector state path changed during purge: ${paths.stateDir}`,
      );
    }
    if (
      record.device === undefined ||
      record.inode === undefined ||
      before.dev !== record.device ||
      before.ino !== record.inode
    ) {
      throw new Error(
        record.inode === undefined
          ? madeSincePurgeBegan(paths)
          : `collector state identity changed during purge: ${paths.stateDir}`,
      );
    }
    renameSync(paths.stateDir, tombstone);
    syncDirectory(dirname(paths.stateDir));
    const after = lstatSync(tombstone);
    if (
      after.isSymbolicLink() ||
      !after.isDirectory() ||
      after.dev !== before.dev ||
      after.ino !== before.ino ||
      after.dev !== record.device ||
      after.ino !== record.inode
    ) {
      throw new Error(
        `collector state identity changed during purge: ${tombstone}`,
      );
    }
  }

  if (existsSync(tombstone)) {
    const stat = lstatSync(tombstone);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`collector purge tombstone is unsafe: ${tombstone}`);
    }
    if (
      record.device === undefined ||
      record.inode === undefined ||
      stat.dev !== record.device ||
      stat.ino !== record.inode
    ) {
      throw new Error(
        `collector purge tombstone identity changed: ${tombstone}`,
      );
    }
    advanceCollectorPurge(paths, "state-renamed");
    const removeDirectory =
      filesystem.removeDirectory ??
      ((path: string) => rmSync(path, { recursive: true }));
    removeDirectory(tombstone);
    syncDirectory(dirname(tombstone));
  }

  const completed = parseLifecycleRecord(paths);
  if (!completed)
    throw new Error("collector lifecycle record disappeared during purge.");
  const { tombstone: _removed, ...withoutTombstone } = completed;
  writeLifecycleRecord(paths, { ...withoutTombstone, phase: "purged" });
  // A hook this purge overtook may have made the lease directory again.
  hookCaptureLeaseStatus(paths);
}

/**
 * Purge as soon as no hook holds a lease, or return what still stops it at the
 * deadline. Waiting and purging are one loop because a clear look does not stay
 * clear: a hook that is about to withdraw shows its lease for a moment, and that
 * may cost this purge a wait but must not fail it.
 */
export async function purgeCollectorStateAfterHooks(
  paths: CollectorLifecyclePaths,
  environment: LifecycleEnvironment = {},
  filesystem: PurgeFilesystem = {},
  timeoutMs: number = 10_000,
): Promise<"purged" | "live" | "invalid"> {
  const deadline = performance.now() + timeoutMs;
  while (true) {
    try {
      purgeCollectorStateDirectory(paths, environment, filesystem);
      return "purged";
    } catch (error) {
      if (!(error instanceof HookLeaseError)) throw error;
      if (error.status === "invalid" || performance.now() >= deadline) return error.status;
    }
    await delay(25);
  }
}

export function daemonLeaseStatus(
  paths: CollectorLifecyclePaths,
  environment: LifecycleEnvironment = {},
): "absent" | "stale" | "live" | "invalid" {
  for (let look = 0; look < 3; look++) {
    const inspection = inspectProcessOwner(paths.daemonOwner);
    // The daemon is stopping, or the next one takes over: look again.
    if (inspection.kind === "changed") continue;
    if (inspection.kind !== "valid") return inspection.kind;
    return daemonIsAlive(paths, inspection.owner, environment) ? "live" : "stale";
  }
  return "live";
}

/** The lease of the daemon or of a hook that keeps a purge from ending, null when there is none. */
export function unusableLease(
  paths: CollectorLifecyclePaths,
  environment: LifecycleEnvironment = {},
): string | null {
  if (daemonLeaseStatus(paths, environment) === "invalid") return paths.daemonOwner;
  if (hookCaptureLeaseStatus(paths, environment) !== "invalid") return null;
  const names = lstatIfExists(paths.hookLeases)?.isDirectory() ? readdirSync(paths.hookLeases) : [];
  const lease = names
    .filter((name) => name.endsWith(".json"))
    .map((name) => join(paths.hookLeases, name))
    .find((path) => inspectProcessOwner(path).kind === "invalid");
  return lease ?? paths.hookLeases;
}

/** The process that holds the daemon lease, null when none does. */
export function daemonLeasePid(paths: CollectorLifecyclePaths): number | null {
  return readProcessOwner(paths.daemonOwner)?.pid ?? null;
}

/** When the daemon that holds the lease took it, null when none does. */
export function daemonLeaseTakenAtMs(paths: CollectorLifecyclePaths): number | null {
  return readProcessOwner(paths.daemonOwner)?.writtenAtMs ?? null;
}

export function acquireDaemonLease(
  paths: CollectorLifecyclePaths,
  environment: LifecycleEnvironment = {},
): () => void {
  mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  const token = randomUUID();
  const owner = {
    pid: process.pid,
    token,
    claimVersion: 1,
  } satisfies ProcessOwnerRecord;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (
      publishExclusiveProcessOwner(paths.daemonOwner, owner) === "published"
    ) {
      return () => releaseExclusiveProcessOwner(paths.daemonOwner, token);
    }
    const inspection = inspectProcessOwner(paths.daemonOwner);
    if (inspection.kind === "absent" || inspection.kind === "changed") continue;
    if (inspection.kind === "invalid") {
      throw new Error(
        "collector daemon ownership is incomplete or corrupt; refusing to reclaim it.",
      );
    }
    const existing = inspection.owner;
    const isAlive = () => daemonIsAlive(paths, existing, environment);
    if (isAlive()) {
      throw new Error(
        `collector daemon is already running (pid ${existing.pid}).`,
      );
    }
    const reclaimed = reclaimExclusiveProcessOwner(paths.daemonOwner, existing, isAlive);
    if (reclaimed === "invalid") {
      throw new Error(
        "collector daemon ownership is incomplete or corrupt; refusing to reclaim it.",
      );
    }
  }
  throw new Error("could not acquire the collector daemon lease.");
}
