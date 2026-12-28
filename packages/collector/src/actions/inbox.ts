/**
 * The action inbox (ADR 011 decision 8a): one file per queued request in
 * `~/.seorak/actions/inbox/`, which the on-demand runner watches.
 *
 * The queue writes request files and the reads count them. The runner takes
 * one by renaming it into `taken/`, so a request is used once, reads it there
 * with a closed parse, and retires it when its summary is in the audit.
 * Folders are owner-only (0700) and files are 0600. A request is written in
 * `staging/` and renamed into the inbox, so the runner never sees a partial
 * file. A folder that is a symlink, or not a folder, or not this user's, is
 * refused rather than written through. Node's `node:fs` does not expose
 * `fdopendir(3)`, `openat(2)`, `renameat(2)`, or `unlinkat(2)`, so every
 * folder is opened no-follow and verified by `(dev, ino)` before and after
 * directory listings and before renames and unlinks, and folder-swap errors
 * map to `ActionInboxUnavailableError` rather than leaking raw `ENOTDIR`; only
 * a sub-microsecond swap strictly inside the kernel syscall itself remains
 * beyond pure Node.
 */
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { dirname, join } from "node:path";
import { lstatIfExists as lstatOrNull } from "../fs-utils.ts";
import {
  RESOURCE_ACTION_LIMITS,
  RESOURCE_FINGERPRINT_PATTERN,
  RESOURCE_FIX_ACTIONS,
  RESOURCE_REF_PATTERN,
  isResourceNeedsReviewReason,
  type ResourceFixAction,
  type ResourceNeedsReviewReason,
} from "@seorak/types";
import { actionInboxDirectory, actionStagingDirectory, actionTakenDirectory, actionsDirectory } from "../paths.ts";
import { readRegularFile } from "./regular-file.ts";

/**
 * How a click arrived: over the loopback plane's `POST /actions`, or from
 * `seorak reclaim` in a terminal. The plane cannot tell the primary UI from a
 * same-user process that imitates it, so it records the transport.
 */
export type ActionRequestSource = "http" | "terminal";

/** One queued request, as the runner reads it. Local only: it holds the local resource id. */
export interface ActionRequestFile {
  version: 1;
  requestRef: string;
  queuedAt: string;
  expiresAt: string;
  source: ActionRequestSource;
  action: ResourceFixAction;
  /** The opaque ref the request quoted. */
  resourceRef: string;
  /** The ledger's local id the ref resolved to when the request was queued. */
  resourceId: string;
  /** The keyed fingerprint the request quoted. */
  fingerprint: string;
  acknowledged: ResourceNeedsReviewReason[];
}

/** The inbox cannot be used safely; nothing was written. */
export class ActionInboxUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ActionInboxUnavailableError";
  }
}

const REQUEST_FILE = /^req_[0-9a-f]{32}\.json$/;
/** A request file is a few hundred bytes; anything far larger is not one. */
export const REQUEST_FILE_MAX_BYTES = 16 * 1024;

function notOurFolder(path: string): ActionInboxUnavailableError {
  return new ActionInboxUnavailableError(`${path} is not a folder this collector owns`);
}

interface FolderId {
  path: string;
  dev: number;
  ino: number;
}

function isFolderSwapError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOTDIR" || code === "ELOOP" || code === "EMLINK" || code === "ENOENT";
}

function verifySameFolder(expected: FolderId): void {
  let stats: Stats | null;
  try {
    stats = lstatOrNull(expected.path);
  } catch (error) {
    if (isFolderSwapError(error)) throw notOurFolder(expected.path);
    throw new ActionInboxUnavailableError(`the action inbox cannot be read: ${(error as Error).message}`);
  }
  const uid = process.getuid?.() ?? -1;
  if (
    stats === null ||
    stats.isSymbolicLink() ||
    !stats.isDirectory() ||
    stats.dev !== expected.dev ||
    stats.ino !== expected.ino ||
    stats.uid !== uid ||
    (stats.mode & 0o022) !== 0
  ) {
    throw notOurFolder(expected.path);
  }
}

/**
 * Make `path` an owner-only folder, refusing anything that is not a real
 * folder this user owns. The folder is opened without following a link, and
 * what is checked and narrowed is that open descriptor, never the path again,
 * so nothing put in the folder's place after it was looked at is narrowed in
 * its stead. Where the platform cannot say who this process runs as, no
 * folder is this user's, and every one is refused.
 */
function ownerOnlyFolder(path: string): FolderId {
  return ownerFolder(path, "prepare")!;
}

/**
 * `ownerOnlyFolder`'s checks. To `"prepare"` is to create an absent folder
 * and narrow a wider mode; to `"inspect"` refuses exactly the same folders but
 * creates and narrows nothing, and answers null for an absent one.
 */
function ownerFolder(path: string, mode: "prepare" | "inspect"): FolderId | null {
  let stats = lstatOrNull(path);
  if (stats === null) {
    if (mode === "inspect") return null;
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    stats = lstatSync(path);
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) throw notOurFolder(path);
  let descriptor: number;
  try {
    // Without waiting, so a FIFO now in the folder's place is answered at once.
    descriptor = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      if (mode === "inspect") return null;
      throw notOurFolder(path);
    }
    // A link (ELOOP, EMLINK on a BSD, or ENOTDIR on macOS) or a non-folder (ENOTDIR) is in the folder's place now.
    if (code === "ELOOP" || code === "EMLINK" || code === "ENOTDIR") throw notOurFolder(path);
    throw error;
  }
  let opened: Stats;
  try {
    opened = fstatSync(descriptor);
    if (!opened.isDirectory() || opened.uid !== (process.getuid?.() ?? -1)) throw notOurFolder(path);
    if (mode === "inspect" && (opened.mode & 0o022) !== 0) throw notOurFolder(path);
    if (mode === "prepare" && (opened.mode & 0o077) !== 0) {
      try {
        fchmodSync(descriptor, 0o700);
      } catch (error) {
        // A failed fchmod names no path, so say which folder could not be narrowed.
        throw new Error(`${(error as Error).message} '${path}'`);
      }
    }
  } finally {
    try {
      closeSync(descriptor);
    } catch {
      // The folder is checked and narrowed by now; a close that fails changes neither.
    }
  }
  return { path, dev: opened.dev, ino: opened.ino };
}

function inspectFolder(path: string): FolderId | null {
  try {
    return ownerFolder(path, "inspect");
  } catch (error) {
    if (error instanceof ActionInboxUnavailableError) throw error;
    if (isFolderSwapError(error)) throw notOurFolder(path);
    throw new ActionInboxUnavailableError(`the action inbox cannot be read: ${(error as Error).message}`);
  }
}

function requireFolder(path: string): FolderId {
  const found = inspectFolder(path);
  if (found === null) throw notOurFolder(path);
  return found;
}

/** Check the inbox folders exist as owner-only folders, creating them if absent. */
function prepare(directory: string | undefined): {
  inbox: string;
  staging: string;
  folders: { actions: FolderId; inbox: FolderId; staging: FolderId };
} {
  try {
    const actions = ownerOnlyFolder(actionsDirectory(directory));
    verifySameFolder(actions);
    const inbox = ownerOnlyFolder(actionInboxDirectory(directory));
    verifySameFolder(actions);
    const staging = ownerOnlyFolder(actionStagingDirectory(directory));
    verifySameFolder(actions);
    return { inbox: inbox.path, staging: staging.path, folders: { actions, inbox, staging } };
  } catch (error) {
    if (error instanceof ActionInboxUnavailableError) throw error;
    throw new ActionInboxUnavailableError(`the action inbox cannot be prepared: ${(error as Error).message}`);
  }
}

/**
 * Prepare `<state>/actions` and `<state>/actions/inbox` as owner-only (0700)
 * folders under an existing, non-symlinked state directory, without creating
 * `staging/` or `taken/`. Used by `seorak setup` so launchd's `WatchPaths`
 * watches a real owner-only inbox directory before loading the LaunchAgent.
 */
export function prepareActionInboxFolder(directory: string | undefined): void {
  try {
    stateDirectoryThere(directory, true);
    const actions = ownerOnlyFolder(actionsDirectory(directory));
    verifySameFolder(actions);
    ownerOnlyFolder(actionInboxDirectory(directory));
    verifySameFolder(actions);
  } catch (error) {
    if (error instanceof ActionInboxUnavailableError) throw error;
    throw new ActionInboxUnavailableError(`the action inbox cannot be prepared: ${(error as Error).message}`);
  }
}

function parseRequestFile(text: string): ActionRequestFile | null {
  try {
    const value = JSON.parse(text) as Partial<ActionRequestFile> | null;
    if (
      value === null ||
      typeof value !== "object" ||
      value.version !== 1 ||
      typeof value.requestRef !== "string" ||
      typeof value.resourceId !== "string" ||
      typeof value.expiresAt !== "string" ||
      !Number.isFinite(Date.parse(value.expiresAt))
    ) {
      return null;
    }
    return value as ActionRequestFile;
  } catch {
    return null;
  }
}

export interface ActionInboxView {
  /** Every request file in the inbox, readable or not, lapsed or not. */
  files: number;
  /**
   * The readable requests that have not lapsed at `now`, from at most
   * `inboxRequestFilesMax` files. The collector refuses a request at the cap,
   * so only files written some other way can leave any unread.
   */
  pending: ActionRequestFile[];
}

/** Read request names from a verified folder, wrapping swap errors and rejecting post-check swaps. */
function readFolderNames(actions: FolderId, folder: FolderId): string[] {
  let raw: string[];
  try {
    raw = readdirSync(folder.path);
  } catch (error) {
    if (isFolderSwapError(error)) throw notOurFolder(folder.path);
    throw new ActionInboxUnavailableError(`the action inbox cannot be read: ${(error as Error).message}`);
  }
  verifySameFolder(actions);
  verifySameFolder(folder);
  return raw.filter((name) => REQUEST_FILE.test(name)).sort();
}

/** One read of the inbox folder: the count, and the requests still pending. */
function scanInbox(actions: FolderId, inbox: FolderId, now: Date): ActionInboxView {
  const names = readFolderNames(actions, inbox);
  const pending: ActionRequestFile[] = [];
  for (const name of names.slice(0, RESOURCE_ACTION_LIMITS.inboxRequestFilesMax)) {
    const read = readRegularFile(join(inbox.path, name), REQUEST_FILE_MAX_BYTES);
    if (read.kind !== "file") continue;
    const request = parseRequestFile(read.text);
    if (request !== null && Date.parse(request.expiresAt) > now.getTime()) pending.push(request);
  }
  if (names.length > 0) {
    verifySameFolder(actions);
    verifySameFolder(inbox);
  }
  return { files: names.length, pending };
}

/**
 * The inbox as a new request sees it, folders prepared. The count covers every
 * request file the runner has not retired.
 */
export function readActionInbox(directory: string | undefined, now: Date): ActionInboxView {
  const { folders } = prepare(directory);
  return scanInbox(folders.actions, folders.inbox, now);
}

/** A queued request as a row shows it. */
export interface PendingAction {
  requestRef: string;
  queuedAt: string;
}

/**
 * The pending request for each local resource id, the earliest queued first
 * when two name one item. The same reading the queue's `already_pending` takes,
 * so a row and a refusal agree.
 */
export function pendingByResource(requests: readonly ActionRequestFile[]): Map<string, PendingAction> {
  const byResource = new Map<string, PendingAction>();
  const ordered = [...requests].sort(
    (left, right) => left.queuedAt.localeCompare(right.queuedAt) || left.requestRef.localeCompare(right.requestRef),
  );
  for (const request of ordered) {
    if (!byResource.has(request.resourceId)) {
      byResource.set(request.resourceId, { requestRef: request.requestRef, queuedAt: request.queuedAt });
    }
  }
  return byResource;
}

/**
 * For the reads: what is pending, without creating, tightening, or following
 * anything. An absent inbox, or one that is not a real folder under a real
 * actions folder (or swapped during the read), reads as nothing pending.
 */
export function readPendingActionRequests(directory: string | undefined, now: Date): Map<string, PendingAction> {
  try {
    const actions = ownerFolder(actionsDirectory(directory), "inspect");
    if (actions === null) return new Map();
    const inbox = ownerFolder(actionInboxDirectory(directory), "inspect");
    if (inbox === null) return new Map();
    return pendingByResource(scanInbox(actions, inbox, now).pending);
  } catch {
    return new Map();
  }
}

/** Write one request: staged as a new owner-only file, then renamed into the inbox. */
export function writeActionRequest(directory: string | undefined, request: ActionRequestFile): void {
  const { inbox, staging, folders } = prepare(directory);
  const name = `${request.requestRef}.json`;
  if (!REQUEST_FILE.test(name)) throw new Error("a request file is named by its requestRef");
  const staged = join(staging, name);
  let descriptor: number;
  try {
    verifySameFolder(folders.actions);
    verifySameFolder(folders.staging);
    // `wx`: a new file only, never one that exists, and never through a link.
    descriptor = openSync(staged, "wx", 0o600);
  } catch (error) {
    if (error instanceof ActionInboxUnavailableError) throw error;
    if (isFolderSwapError(error)) throw notOurFolder(staging);
    throw new ActionInboxUnavailableError(`the action inbox cannot be written: ${(error as Error).message}`);
  }
  try {
    try {
      verifySameFolder(folders.actions);
      verifySameFolder(folders.staging);
      writeFileSync(descriptor, `${JSON.stringify(request)}\n`);
    } finally {
      closeSync(descriptor);
    }
    verifySameFolder(folders.actions);
    verifySameFolder(folders.staging);
    verifySameFolder(folders.inbox);
    renameSync(staged, join(inbox, name));
  } catch (error) {
    // The staged file is this call's own: take it back only while staging is still the verified folder.
    try {
      verifySameFolder(folders.actions);
      verifySameFolder(folders.staging);
      unlinkSync(staged);
    } catch {
      // Already gone or staging changed.
    }
    if (error instanceof ActionInboxUnavailableError) throw error;
    if (isFolderSwapError(error)) throw notOurFolder(inbox);
    throw new ActionInboxUnavailableError(`the action inbox cannot be written: ${(error as Error).message}`);
  }
}

// ---------------------------------------------------------------------------
// The runner's side
// ---------------------------------------------------------------------------

/**
 * The state directory the runner's folders go in must be there: a run never
 * creates it, and a dry run never reads its absence as nothing waiting.
 */
function stateDirectoryThere(directory: string | undefined, refuseSymlink = false): void {
  const state = dirname(actionsDirectory(directory));
  try {
    if (refuseSymlink) {
      const stats = lstatSync(state);
      if (stats.isSymbolicLink() || !stats.isDirectory()) throw notOurFolder(state);
    } else {
      statSync(state);
    }
  } catch (error) {
    if (error instanceof ActionInboxUnavailableError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") throw new ActionInboxUnavailableError(`the runner's folders cannot be prepared: the state directory ${state} is not there`);
    throw error;
  }
}

/** The runner's folders, owner-only, created if absent under a state directory that is there; anything else is refused. */
export function prepareRunnerFolders(directory: string | undefined): void {
  try {
    stateDirectoryThere(directory);
    const actions = ownerOnlyFolder(actionsDirectory(directory));
    verifySameFolder(actions);
    ownerOnlyFolder(actionInboxDirectory(directory));
    verifySameFolder(actions);
    ownerOnlyFolder(actionTakenDirectory(directory));
    verifySameFolder(actions);
  } catch (error) {
    if (error instanceof ActionInboxUnavailableError) throw error;
    throw new ActionInboxUnavailableError(`the runner's folders cannot be prepared: ${(error as Error).message}`);
  }
}

/** Which of the runner's folders are there, for a dry run (`inspectRunnerFolders`). */
export interface RunnerFolders {
  inbox: boolean;
  taken: boolean;
}

/**
 * The runner's folders as a dry run reads them: refused exactly where
 * `prepareRunnerFolders` refuses, but nothing created or narrowed. A folder
 * that is not there, under a state directory that is, holds no request.
 */
export function inspectRunnerFolders(directory: string | undefined): RunnerFolders {
  try {
    stateDirectoryThere(directory);
    const actions = ownerFolder(actionsDirectory(directory), "inspect");
    if (actions === null) return { inbox: false, taken: false };
    verifySameFolder(actions);
    const inbox = ownerFolder(actionInboxDirectory(directory), "inspect") !== null;
    verifySameFolder(actions);
    const taken = ownerFolder(actionTakenDirectory(directory), "inspect") !== null;
    verifySameFolder(actions);
    return { inbox, taken };
  } catch (error) {
    if (error instanceof ActionInboxUnavailableError) throw error;
    throw new ActionInboxUnavailableError(`the runner's folders cannot be read: ${(error as Error).message}`);
  }
}

/** Request file names waiting in the inbox, sorted. Other names are not requests and are left alone. */
export function listInboxRequests(directory: string | undefined): string[] {
  const actions = requireFolder(actionsDirectory(directory));
  const inbox = requireFolder(actionInboxDirectory(directory));
  return readFolderNames(actions, inbox);
}

/** Request file names a run took and did not retire, sorted. */
export function listTakenRequests(directory: string | undefined): string[] {
  const actions = requireFolder(actionsDirectory(directory));
  const taken = requireFolder(actionTakenDirectory(directory));
  return readFolderNames(actions, taken);
}

/** The request ref a request file name carries; null when the name is not one. */
export function requestRefOfName(name: string): string | null {
  return REQUEST_FILE.test(name) ? name.slice(0, -".json".length) : null;
}

/**
 * Take one request: rename it from the inbox into `taken/`. From here it is
 * this run's, and no other run can take it again. Null when it is gone.
 */
export function takeActionRequest(directory: string | undefined, name: string): string | null {
  if (!REQUEST_FILE.test(name)) throw new Error("only a request file can be taken");
  const actions = requireFolder(actionsDirectory(directory));
  const inbox = requireFolder(actionInboxDirectory(directory));
  const takenFolder = requireFolder(actionTakenDirectory(directory));
  const taken = join(actionTakenDirectory(directory), name);
  try {
    verifySameFolder(actions);
    verifySameFolder(inbox);
    verifySameFolder(takenFolder);
    renameSync(join(actionInboxDirectory(directory), name), taken);
  } catch (error) {
    if (error instanceof ActionInboxUnavailableError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      verifySameFolder(actions);
      verifySameFolder(inbox);
      verifySameFolder(takenFolder);
      return null;
    }
    if (isFolderSwapError(error)) throw notOurFolder(inbox.path);
    throw new ActionInboxUnavailableError(`the action request cannot be taken: ${(error as Error).message}`);
  }
  return taken;
}

const REQUEST_KEYS = [
  "version",
  "requestRef",
  "queuedAt",
  "expiresAt",
  "source",
  "action",
  "resourceRef",
  "resourceId",
  "fingerprint",
  "acknowledged",
] as const;

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function isInstant(value: unknown): value is string {
  return typeof value === "string" && ISO_INSTANT.test(value) && Number.isFinite(Date.parse(value));
}

/**
 * The closed reading the runner acts on: exactly the fields the queue writes,
 * each from its closed set, and a name that matches its ref. Anything else is
 * not a request, whatever it asks for.
 */
export function parseTakenRequest(name: string, text: string): ActionRequestFile | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  if (Object.getPrototypeOf(value) !== Object.prototype) return null;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== REQUEST_KEYS.length || !REQUEST_KEYS.every((key) => Object.hasOwn(record, key))) return null;
  const { version, requestRef, queuedAt, expiresAt, source, action, resourceRef, resourceId, fingerprint, acknowledged } = record;
  if (version !== 1) return null;
  if (typeof requestRef !== "string" || `${requestRef}.json` !== name || !REQUEST_FILE.test(name)) return null;
  if (!isInstant(queuedAt) || !isInstant(expiresAt)) return null;
  if (source !== "http" && source !== "terminal") return null;
  if (typeof action !== "string" || !(RESOURCE_FIX_ACTIONS as readonly string[]).includes(action)) return null;
  if (typeof resourceRef !== "string" || !RESOURCE_REF_PATTERN.test(resourceRef)) return null;
  if (typeof resourceId !== "string" || !RESOURCE_REF_PATTERN.test(resourceId)) return null;
  if (typeof fingerprint !== "string" || !RESOURCE_FINGERPRINT_PATTERN.test(fingerprint)) return null;
  if (!Array.isArray(acknowledged)) return null;
  const reasons: ResourceNeedsReviewReason[] = [];
  for (const reason of acknowledged) {
    if (!isResourceNeedsReviewReason(reason) || reasons.includes(reason)) return null;
    reasons.push(reason);
  }
  return {
    version: 1,
    requestRef,
    queuedAt,
    expiresAt,
    source,
    action: action as ResourceFixAction,
    resourceRef,
    resourceId,
    fingerprint,
    acknowledged: reasons,
  };
}

/** Read a taken request: a real file, small, parsed closed. Null when it is not a request. */
export function readTakenRequest(directory: string | undefined, name: string): ActionRequestFile | null {
  const actions = inspectFolder(actionsDirectory(directory));
  if (actions === null) return null;
  verifySameFolder(actions);
  const taken = inspectFolder(actionTakenDirectory(directory));
  if (taken === null) {
    verifySameFolder(actions);
    return null;
  }
  const read = readRegularFile(join(taken.path, name), REQUEST_FILE_MAX_BYTES);
  verifySameFolder(actions);
  verifySameFolder(taken);
  return read.kind === "file" ? parseTakenRequest(name, read.text) : null;
}

/**
 * Read a request where it waits in the inbox, for a dry run, which takes
 * nothing: read and parsed as a taken one is. `gone` when no file is there,
 * as when a run took it meanwhile.
 */
export function readInboxRequest(directory: string | undefined, name: string): { gone: true } | { gone: false; request: ActionRequestFile | null } {
  const actions = inspectFolder(actionsDirectory(directory));
  if (actions === null) return { gone: true };
  verifySameFolder(actions);
  const inbox = inspectFolder(actionInboxDirectory(directory));
  if (inbox === null) {
    verifySameFolder(actions);
    return { gone: true };
  }
  const read = readRegularFile(join(inbox.path, name), REQUEST_FILE_MAX_BYTES);
  verifySameFolder(actions);
  verifySameFolder(inbox);
  if (read.kind === "absent") return { gone: true };
  return { gone: false, request: read.kind === "file" ? parseTakenRequest(name, read.text) : null };
}

/** A taken request is used: its summary is in the audit, so the file goes. */
export function retireTakenRequest(directory: string | undefined, name: string): void {
  if (!REQUEST_FILE.test(name)) throw new Error("only a request file can be retired");
  const actions = requireFolder(actionsDirectory(directory));
  const taken = requireFolder(actionTakenDirectory(directory));
  try {
    verifySameFolder(actions);
    verifySameFolder(taken);
    unlinkSync(join(actionTakenDirectory(directory), name));
  } catch (error) {
    if (error instanceof ActionInboxUnavailableError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      verifySameFolder(actions);
      verifySameFolder(taken);
      return;
    }
    if (isFolderSwapError(error)) throw notOurFolder(taken.path);
    throw new ActionInboxUnavailableError(`the action request cannot be retired: ${(error as Error).message}`);
  }
}
