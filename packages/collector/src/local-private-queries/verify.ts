/**
 * Local private verify_run query producing deterministic run verification
 * receipts and handoff readiness for a session.
 */
import {
  openFailuresAdvice,
  resolveCapabilities,
  type ExternalSessionRef,
  type PrivateVerifyRunDto,
} from "@seorak/types";
import { showsPassingChecks } from "../integrity/receipt.ts";
import {
  readLocalDeclaredCapabilitiesIn,
  type LocalIntegrationPrincipal,
} from "../local-integration-store.ts";
import {
  evaluateVerifyHandoffReadiness,
  readLocalResourceReadiness,
  unobservedResourceReadiness,
} from "../local-resource-readiness.ts";
import {
  loadPrivateSession,
  readPrivateSession,
  type PrivateSessionReadJob,
} from "./session-read.ts";
import { metadata, type LocalPrivateQueryOptions } from "./shared.ts";
import { readVerificationReceiptOn } from "./verification-receipt.ts";

/** The rows of `queryLocalPrivateVerifyRun`, wherever they are read. */
export function readPrivateReceipt(job: PrivateSessionReadJob) {
  return readPrivateSession(job, (database, session) => {
    const { agent, sessionId } = session;
    const { receipt, passOnRecord, openFailures, unknownChecks } = readVerificationReceiptOn(
      database,
      session,
      job.boundary,
      job.nowMs,
    );
    const { verification } = resolveCapabilities(
      agent,
      readLocalDeclaredCapabilitiesIn(database, [sessionId]).get(sessionId),
    );
    // A pass that is on record was observed, whatever the agent declares.
    const passesObservable = passOnRecord || showsPassingChecks(verification);
    return { receipt, passesObservable, openFailures, unknownChecks };
  });
}

export async function queryLocalPrivateVerifyRun(
  principal: LocalIntegrationPrincipal,
  sessionRef: ExternalSessionRef,
  options: LocalPrivateQueryOptions = {},
): Promise<PrivateVerifyRunDto> {
  const dateRestricted =
    principal.restrictions.dataNotBefore !== null ||
    principal.restrictions.dataNotAfter !== null;
  const read = await loadPrivateSession(
    principal,
    sessionRef,
    { of: "receipt" },
    options,
    readPrivateReceipt,
    // A scan that ends after `now` would count as stale, so this is not read once the
    // answer is in.
    (session, now) =>
      dateRestricted
        ? unobservedResourceReadiness()
        : (options.readResources ?? readLocalResourceReadiness)({
            ...(options.directory === undefined ? {} : { directory: options.directory }),
            now,
            repoId: session.repoId,
            includeMachineWide: principal.restrictions.repoId === null,
          }),
  );
  if (!read.visible) {
    return {
      ...metadata(read.boundary, read.now, {
        matched: 0,
        included: 0,
        observedFrom: null,
        observedThrough: null,
        unavailable: read.cause,
      }),
      sessionRef,
      receipt: null,
      handoff: null,
      resources: null,
    };
  }
  const { session, value: { receipt, passesObservable, openFailures, unknownChecks }, found: resources } = read;
  return {
    ...metadata(read.boundary, read.now, {
      matched: 1,
      included: 1,
      observedFrom: session.lastEventAt,
      observedThrough: session.lastEventAt,
    }),
    sessionRef,
    receipt,
    handoff: evaluateVerifyHandoffReadiness(receipt, resources, unknownChecks),
    resources,
    ...(passesObservable ? {} : { passingChecksObservable: false as const }),
    ...(openFailures.length > 0 && { openFailures }),
    ...(openFailures.length > 0 &&
      passesObservable && { openFailuresAdvice: openFailuresAdvice(openFailures) }),
    ...(unknownChecks.length > 0 && { unknownChecks }),
  };
}
