/**
 * The rows of one session for a private read, off the thread that answers requests.
 *
 * The request thread resolves the reference and decides whether the credential may see
 * the session. The rows are read later, on a worker, so there the history's authority and
 * the credential's reach are asked again, in the snapshot that the rows come from. Whose
 * read it is stays here, and is asked again once the rows are in.
 */
import {
  WIDEST_OVERVIEW_RANGE_DAYS,
  type ExternalSessionRef,
  type PrivateReplayLensName,
} from "@seorak/types";
import {
  readLocalIntegrationSessionIn,
  type LocalIntegrationPrincipal,
  type LocalIntegrationReadScope,
} from "../local-integration-store.ts";
import { serveSessionRead } from "../local-plane/projection-serve.ts";
import type { LocalSessionRow } from "../local-store.ts";
import {
  assertStandsNow,
  privateWindow,
  querySnapshot,
  visibilityOf,
  visibleSessionOn,
  windowAtFoldStart,
  type LocalDatabase,
  type LocalPrivateQueryOptions,
  type Lookup,
  type PrivateWindow,
} from "./shared.ts";

export type PrivateSessionReading =
  | { of: "outcome" }
  | { of: "receipt" }
  | { of: "replay"; sessionRef: ExternalSessionRef; lens: PrivateReplayLensName };

export interface PrivateSessionReadJob {
  kind: "privateSession";
  directory: string | null;
  nowMs: number;
  sessionId: string;
  boundary: LocalIntegrationReadScope & { restricted: boolean };
  reading: PrivateSessionReading;
}

type Unseen = Omit<Extract<Lookup, { visible: false }>, "boundary">;
type Seen<T> = { visible: true; session: LocalSessionRow; value: T };
export type PrivateSessionRead<T> = Unseen | Seen<T>;

/**
 * Read a session's rows for a job, where the job runs: on the worker, or on the request
 * thread when there is none.
 */
export function readPrivateSession<T>(
  job: PrivateSessionReadJob,
  readOn: (database: LocalDatabase, session: LocalSessionRow) => T,
): PrivateSessionRead<T> {
  return querySnapshot(job.directory ?? undefined, (database) => {
    const stored = readLocalIntegrationSessionIn(database, job.sessionId);
    if (stored === null) return { visible: false, cause: "not-retained" };
    // What a session adds between the start of the job and this snapshot is later than
    // the job's instant, and must not hide a session that was let in as visible.
    // The credential's own dates are judged by what is stored, whatever its instant.
    const now = new Date(job.nowMs);
    const lastEventAt = [stored.lastEventAt, now.toISOString()].sort()[0]!;
    const session = { ...stored, lastEventAt };
    const seen = visibilityOf(database, session, job.boundary, now);
    return seen.visible
      ? { visible: true, session, value: readOn(database, session) }
      : { visible: false, cause: seen.cause };
  });
}

/**
 * One reading of a session the credential may see, or why it may not, for the instant at
 * which the read starts. `inline` is what the worker runs for the same job. `atStart`
 * runs on this thread as the job is made, for what has to be read for the same instant.
 */
export async function loadPrivateSession<T, A = undefined>(
  principal: LocalIntegrationPrincipal,
  sessionRef: ExternalSessionRef,
  reading: PrivateSessionReading,
  options: LocalPrivateQueryOptions,
  inline: (job: PrivateSessionReadJob) => PrivateSessionRead<T>,
  atStart?: (session: LocalSessionRow, now: Date) => A,
): Promise<PrivateWindow & (Unseen | (Seen<T> & { found: A }))> {
  const admitted = privateWindow(principal, WIDEST_OVERVIEW_RANGE_DAYS, options);
  const lookup = querySnapshot(options.directory, (database) =>
    visibleSessionOn(database, principal, sessionRef, admitted.now),
  );
  if (!lookup.visible) return { ...lookup, ...admitted };
  const { session } = lookup;
  const window = windowAtFoldStart(
    admitted,
    principal,
    WIDEST_OVERVIEW_RANGE_DAYS,
    options,
    principal.restrictions.repoId,
  );
  let found: A | undefined;
  const job = (): PrivateSessionReadJob => {
    const { nowMs, boundary } = window.open();
    const { now, boundary: reach } = window.opened();
    found = atStart?.(session, now);
    return {
      kind: "privateSession",
      directory: options.directory ?? null,
      nowMs,
      sessionId: session.sessionId,
      boundary: { ...boundary, restricted: reach.restricted },
      reading,
    };
  };
  let read: PrivateSessionRead<T>;
  try {
    read = await serveSessionRead(job, () => inline(job()));
  } finally {
    // A credential that ended while the read waited is not told that it was refused for
    // another reason either.
    assertStandsNow(principal, options);
  }
  return read.visible
    ? { ...window.opened(), ...read, found: found as A }
    : { ...window.opened(), ...read };
}
