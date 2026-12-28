/**
 * recovery-download.ts — assembling the customer recovery bundle on the machine
 * that can actually read it.
 *
 * The cell serves the 30-day recovery window as five paginated endpoints, not as
 * a file: a manifest, three listings, and one request per encrypted archive
 * object. Something has to assemble those into the artifact
 * `local-and-managed-lifecycle.md` 1.8 promises, and this is that something.
 *
 * It belongs in the collector, not in a web page, for a reason that outlives the
 * convenience: the archive objects are AES-256-GCM ciphertext produced on this
 * computer, and this computer holds the only key. A browser on the billing
 * origin could fetch the bytes and would still be handing the customer something
 * it cannot open.
 *
 * **A partial bundle is a failed bundle.** The runbook is explicit that a
 * manifest naming an object the bundle lacks is a failure, not a partial
 * success, so the completion receipt is written last and only when every named
 * object has arrived and matched its digest. An object that the cell no longer
 * has does not keep the others from arriving: the download goes on, and names it
 * at the end. A directory without
 * `bundle.json` is an incomplete download, and nothing here rewrites the
 * manifest to agree with what happened to arrive.
 *
 * Nothing in this module decrypts. The plaintext record is the local history
 * that was never at risk, and `seorak local export` is the command that reads
 * it.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readBoundedJsonResponse } from "./bounded-json-response.ts";

/** One listing page. Large enough to be few round trips, small enough that a
 *  retry costs little. The cell caps its own page size regardless. */
const PAGE_SIZE = 200;
const REQUEST_TIMEOUT_MS = 30_000;
/** A listing page is summary JSON. An archive object is not read through this
 *  path at all, so this bound never applies to ciphertext. */
const MAX_PAGE_BYTES = 8 * 1024 * 1024;
/** Refuses a runaway cursor loop rather than paging forever on a cell that
 *  keeps handing back a continuation. */
const MAX_PAGES = 10_000;
/** The cell takes about 60 requests a minute from one address and says how long to wait. */
const MAX_WAITS_FOR_ONE_REQUEST = 3;
const MAX_WAIT_MS = 10 * 60_000;
const DEFAULT_WAIT_MS = 60_000;
/** The waits before a request that met a server error or a broken connection is sent again. */
const FAILURE_WAITS_MS = [500, 2_000];

export interface RecoveryDownloadInput {
  /** Origin of the owner cell, from the mint response's `cellUrl`. */
  cellUrl: string;
  /** The one-time grant. Never written to the bundle, and never logged. */
  token: string;
  /** Directory to assemble into. Must not already hold a bundle. */
  outputDir: string;
  fetchImpl?: typeof fetch;
  nowIso?: () => string;
  wait?: (ms: number) => Promise<void>;
}

export interface RecoveryBundleCounts {
  sessions: number;
  hours: number;
  archives: number;
}

export interface MissingArchive {
  archiveId: string;
  why: string;
}

export type RecoveryDownloadResult =
  | {
      ok: true;
      bundlePath: string;
      counts: RecoveryBundleCounts;
      archiveCiphertextBytes: number;
    }
  | {
      ok: false;
      /**
       * Why it stopped, as a closed set the CLI can speak about precisely.
       *
       * `grant-invalid` and `copy-deleted` are different facts and must not be
       * merged: one means this token no longer opens the window, the other means
       * the window closed and the managed copy is gone.
       */
      reason:
        | "grant-invalid"
        | "copy-deleted"
        | "cell-unreachable"
        | "archive-unavailable"
        | "incomplete"
        | "output-not-empty"
        | "output-unusable";
      detail: string;
      /** Where the incomplete attempt was left, when one was started. */
      partialPath: string | null;
      /** The objects found gone or altered, up to where the download stopped. */
      missingArchives?: MissingArchive[];
    };

function normalizedCellUrl(value: string): string {
  const url = new URL(value);
  url.hash = "";
  url.search = "";
  url.pathname = url.pathname.replace(/\/+$/, "");
  return url.toString().replace(/\/$/, "");
}

interface Cell {
  base: string;
  token: string;
  fetchImpl: typeof fetch;
  wait: (ms: number) => Promise<void>;
}

type Answer<Body> = { status: number; body: Body | null };

/** How long a 429 asks to wait. Null when that is too long to sit through. */
function waitAsked(response: Response): number | null {
  const seconds = Number(response.headers.get("retry-after") ?? Number.NaN);
  const ms = Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds * 1000) : DEFAULT_WAIT_MS;
  return ms <= MAX_WAIT_MS ? ms : null;
}

/**
 * Ask the cell for one thing. Waits when it says it was asked too often, and asks again a
 * few times after a server error or a connection that broke, in the middle of a body too.
 * Null when the last try got no whole answer.
 */
async function ask<Body>(
  cell: Cell,
  path: string,
  read: (response: Response) => Promise<Body>,
): Promise<Answer<Body> | null> {
  let waits = 0;
  let failures = 0;
  while (true) {
    let answer: Answer<Body> | null = null;
    let asked: number | null = null;
    try {
      const response = await cell.fetchImpl(`${cell.base}${path}`, {
        headers: { authorization: `Bearer ${cell.token}`, accept: "application/json" },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (response.status === 429) asked = waitAsked(response);
      answer = { status: response.status, body: response.ok ? await read(response) : null };
    } catch {
      // Tried again below.
    }
    if (answer?.status === 429) {
      if (asked === null || waits === MAX_WAITS_FOR_ONE_REQUEST) return answer;
      waits += 1;
      await cell.wait(asked);
    } else if (answer === null || answer.status >= 500) {
      const pause = FAILURE_WAITS_MS[failures];
      if (pause === undefined) return answer;
      failures += 1;
      await cell.wait(pause);
    } else {
      return answer;
    }
  }
}

type StopReason = Exclude<
  Extract<RecoveryDownloadResult, { ok: false }>["reason"],
  "output-not-empty"
>;

/**
 * Plain fields rather than constructor parameter properties: the collector runs
 * under Node's `--experimental-strip-types`, which erases annotations and does
 * not synthesize the assignments a parameter property implies.
 */
class RecoveryStop extends Error {
  reason: StopReason;
  detail: string;

  constructor(reason: StopReason, detail: string) {
    super(detail);
    this.reason = reason;
    this.detail = detail;
  }
}

/** Map a cell refusal to the fact it states. The cell answers `401` for a grant
 *  it will not honor and `410` once the copy is deleted. */
function stopForStatus(status: number, path: string): RecoveryStop {
  if (status === 401) {
    return new RecoveryStop(
      "grant-invalid",
      "the recovery grant was refused; it may be expired, revoked, or for another home",
    );
  }
  if (status === 410) {
    return new RecoveryStop(
      "copy-deleted",
      "the recovery window has closed and the managed copy is deleted",
    );
  }
  return new RecoveryStop(
    "cell-unreachable",
    `${path} answered ${status}`,
  );
}

async function getJson(cell: Cell, path: string): Promise<Record<string, unknown>> {
  const answer = await ask(cell, path, (response) => readBoundedJsonResponse(response, MAX_PAGE_BYTES));
  if (answer === null) throw new RecoveryStop("cell-unreachable", `${path} could not be reached`);
  if (answer.status < 200 || answer.status > 299) throw stopForStatus(answer.status, path);
  if (answer.body === null || typeof answer.body !== "object") {
    throw new RecoveryStop("cell-unreachable", `${path} returned unreadable JSON`);
  }
  return answer.body as Record<string, unknown>;
}

async function collectListing(
  cell: Cell,
  resource: "sessions" | "hours" | "archives",
): Promise<unknown[]> {
  const items: unknown[] = [];
  let cursor = "";
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const query = `?limit=${PAGE_SIZE}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const body = await getJson(cell, `/recovery/v1/${resource}${query}`);
    if (!Array.isArray(body.items)) {
      throw new RecoveryStop(
        "cell-unreachable",
        `/recovery/v1/${resource} returned no item list`,
      );
    }
    items.push(...body.items);
    const next = body.nextCursor;
    if (typeof next !== "string" || next === "") return items;
    cursor = next;
  }
  throw new RecoveryStop(
    "cell-unreachable",
    `/recovery/v1/${resource} did not stop paging`,
  );
}

interface ArchivePointer {
  archiveId: string;
  objectPath: string;
  ciphertextDigest: string;
}

/**
 * Read the pointer fields this download depends on.
 *
 * An unrecognized pointer is a stop, not a skip. Skipping one would produce a
 * bundle that is missing an object the manifest counts, which is the exact
 * failure this module refuses to call success.
 */
function archivePointer(value: unknown): ArchivePointer {
  const row = value as Record<string, unknown> | null;
  const archiveId = row?.archiveId;
  const objectPath = row?.objectPath;
  const digest = row?.ciphertextDigest;
  if (
    typeof archiveId !== "string" ||
    typeof objectPath !== "string" ||
    typeof digest !== "string" ||
    // The id becomes a file name, and the pattern below lets no slash through.
    objectPath !== `/recovery/v1/archives/${archiveId}` ||
    !/^\/recovery\/v1\/archives\/[A-Za-z0-9._-]+$/.test(objectPath)
  ) {
    throw new RecoveryStop(
      "incomplete",
      "an archive listing row did not name an object this version can fetch",
    );
  }
  return { archiveId, objectPath, ciphertextDigest: digest };
}

/**
 * Fetch one ciphertext object and prove it is the one the listing named.
 *
 * The digest is checked against the listing rather than only against the
 * response header, so a cell that served the wrong bytes and a matching header
 * still fails. The customer spends their own key on this later; they should not
 * spend it on bytes nobody verified.
 *
 * An object that is gone or altered will not arrive on another try either, so it is
 * returned as missing. Everything else that goes wrong stops the download.
 */
async function downloadArchive(
  cell: Cell,
  pointer: ArchivePointer,
  directory: string,
): Promise<number | MissingArchive> {
  const answer = await ask(
    cell,
    pointer.objectPath,
    async (response) => new Uint8Array(await response.arrayBuffer()),
  );
  if (answer === null) {
    throw new RecoveryStop(
      "archive-unavailable",
      `archive ${pointer.archiveId} could not be reached`,
    );
  }
  if (answer.status === 503) {
    // The pointer exists and the object store does not. That is unreachable,
    // never "your archive is gone".
    throw new RecoveryStop(
      "archive-unavailable",
      `archive ${pointer.archiveId} is temporarily unavailable at the cell`,
    );
  }
  if (answer.status === 404) {
    return { archiveId: pointer.archiveId, why: "the cell no longer holds it" };
  }
  const bytes = answer.body;
  if (bytes === null) throw stopForStatus(answer.status, pointer.objectPath);
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== pointer.ciphertextDigest) {
    return { archiveId: pointer.archiveId, why: "it did not match the digest the listing named" };
  }
  writeFileSync(join(directory, `${pointer.archiveId}.bin`), bytes, {
    mode: 0o600,
  });
  return bytes.byteLength;
}

/** Whether the target already holds something. Kept separate from creating the
 *  directory so a permission failure is never reported as "not empty". */
function outputIsOccupied(outputDir: string): boolean {
  return existsSync(outputDir) && readdirSync(outputDir).length > 0;
}

function countOf(manifest: Record<string, unknown>, key: string): number {
  const counts = manifest.counts as Record<string, unknown> | undefined;
  const value = counts?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : -1;
}

/**
 * Download the managed recovery bundle.
 *
 * Order is deliberate: the manifest first, because it is the statement of what
 * the bundle must contain, and the receipt last, because it is the only claim
 * that the bundle contains it.
 */
export async function downloadRecoveryBundle(
  input: RecoveryDownloadInput,
): Promise<RecoveryDownloadResult> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const nowIso = input.nowIso ?? (() => new Date().toISOString());
  let base: string;
  try {
    base = normalizedCellUrl(input.cellUrl);
  } catch {
    return {
      ok: false,
      reason: "cell-unreachable",
      detail: "the cell URL is not a valid absolute URL",
      partialPath: null,
    };
  }
  const unusable = (error: unknown, partialPath: string | null): RecoveryDownloadResult => ({
    ok: false,
    reason: "output-unusable",
    detail: `the output directory cannot be used: ${(error as Error).message}`,
    partialPath,
  });
  let occupied: boolean;
  try {
    occupied = outputIsOccupied(input.outputDir);
    if (!occupied) mkdirSync(join(input.outputDir, "archives"), { recursive: true, mode: 0o700 });
  } catch (error) {
    return unusable(error, null);
  }
  if (occupied) {
    // Overwriting in place could leave one download's objects beside another's
    // manifest, and the receipt would describe neither.
    return {
      ok: false,
      reason: "output-not-empty",
      detail: "the output directory already holds files; choose an empty path",
      partialPath: null,
    };
  }

  const cell: Cell = {
    base,
    token: input.token,
    fetchImpl,
    wait: input.wait ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
  };
  const missingArchives: MissingArchive[] = [];
  try {
    const manifest = await getJson(cell, "/recovery/v1/manifest");
    writeFileSync(
      join(input.outputDir, "manifest.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
      { mode: 0o600 },
    );

    const sessions = await collectListing(cell, "sessions");
    const hours = await collectListing(cell, "hours");
    const archives = await collectListing(cell, "archives");
    writeFileSync(
      join(input.outputDir, "sessions.json"),
      `${JSON.stringify(sessions, null, 2)}\n`,
      { mode: 0o600 },
    );
    writeFileSync(
      join(input.outputDir, "hours.json"),
      `${JSON.stringify(hours, null, 2)}\n`,
      { mode: 0o600 },
    );
    writeFileSync(
      join(input.outputDir, "archives.json"),
      `${JSON.stringify(archives, null, 2)}\n`,
      { mode: 0o600 },
    );

    // Every listing is checked against the manifest it came with. A cell that
    // enumerated fewer rows than it counted has not handed over the copy it
    // says it holds, and calling that a download would be the lie this whole
    // window exists to avoid.
    for (const [key, listed] of [
      ["sessions", sessions.length],
      ["hours", hours.length],
      ["archives", archives.length],
    ] as const) {
      const counted = countOf(manifest, key);
      if (counted !== listed) {
        return {
          ok: false,
          reason: "incomplete",
          detail: `the manifest counts ${counted} ${key} and the listing returned ${listed}`,
          partialPath: input.outputDir,
        };
      }
    }

    let archiveCiphertextBytes = 0;
    for (const row of archives) {
      const arrived = await downloadArchive(
        cell,
        archivePointer(row),
        join(input.outputDir, "archives"),
      );
      if (typeof arrived === "number") archiveCiphertextBytes += arrived;
      else missingArchives.push(arrived);
    }
    if (missingArchives.length > 0) {
      return {
        ok: false,
        reason: "incomplete",
        detail: `${missingArchives.length} of ${archives.length} archives are missing; everything else arrived`,
        partialPath: input.outputDir,
        missingArchives,
      };
    }

    const counts: RecoveryBundleCounts = {
      sessions: sessions.length,
      hours: hours.length,
      archives: archives.length,
    };
    // Written last, and only here. Its presence is the completeness claim.
    writeFileSync(
      join(input.outputDir, "bundle.json"),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          completedAt: nowIso(),
          counts,
          archiveCiphertextBytes,
          archivesRequireLocalKey: true,
          archiveEncryption: "aes-256-gcm",
          authoritativeCopy: "local-history",
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );
    return {
      ok: true,
      bundlePath: input.outputDir,
      counts,
      archiveCiphertextBytes,
    };
  } catch (error) {
    if (error instanceof RecoveryStop) {
      return {
        ok: false,
        reason: error.reason,
        detail: error.detail,
        partialPath: input.outputDir,
        ...(missingArchives.length > 0 ? { missingArchives } : {}),
      };
    }
    // Everything else in here that can fail with a code writes a file.
    if (typeof (error as NodeJS.ErrnoException).code === "string") return unusable(error, input.outputDir);
    throw error;
  }
}
