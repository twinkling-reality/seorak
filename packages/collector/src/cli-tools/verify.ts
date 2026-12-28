/**
 * `seorak verify` - deterministic run verification receipt and handoff
 * readiness check over local session history and optional unified diff input.
 */
import { readFileSync } from "node:fs";
import { openFailuresAdvice } from "@seorak/types";
import {
  buildCliVerify,
  type CliVerifyActiveSession,
  type DiffUnread,
  failsStrict,
  notSeen,
  notSeenIn,
} from "../local-readings/cli-verify.ts";
import { collectorDir } from "../paths.ts";
import { VERIFY_FLAGS, validateFlags } from "./shared.ts";

const DIFF_UNREAD_TEXT: Record<DiffUnread, string> = {
  base_unknown: "diff not inspected: no record of the commit this run began at",
  empty: "diff not inspected: it is empty, although the run made edits. Git ignores a file that it does not hold, or no edit on record says that the run wrote it",
  commits_unknown: "diff not inspected: it holds a shortcut, and no log of git says whether this run or somebody else made it",
  refused: "diff not inspected: a filter of the repository covers it, and Seorak runs none",
  hidden: "diff not inspected: git shows no line of a changed test or gate file, by a flag in its index or because it calls it binary",
  not_read: "diff not read: git was too slow, the diff too big, or git capture is off",
  unread_at_end: "diff not inspected: the run ended without a word, as Codex runs do, and nobody read it then",
  elsewhere: "diff not read: this folder is not the one the run is recorded in",
};

/** Whether git can have written this as a diff. One without a hunk names no two sides. */
const isDiff = (text: string): boolean =>
  text.trim() === "" || /^@@ /m.test(text) || (/^diff --git /m.test(text) && !/^\+\+\+ /m.test(text));

function formatActiveSession(session: CliVerifyActiveSession): string {
  const parts: string[] = [];
  if (session.recordedIn !== undefined) parts.push(`recorded in ${session.recordedIn}, edited files here`);
  if (session.status !== null) {
    parts.push(`${session.status} [handoff: ${session.verdict}]`);
    if (session.blockingReasons.length > 0) {
      parts.push(`blocking reasons: ${session.blockingReasons.join(", ")}`);
    }
  }
  if (session.openFailures) parts.push(`failed, no pass recorded since: ${session.openFailures.join(", ")}`);
  if (session.staleCheck) parts.push(`out of date: ${session.staleCheck}`);
  // Only this one fails --strict by itself.
  if (session.diffUnread === "not_read") parts.push(DIFF_UNREAD_TEXT.not_read);
  // No status and no edit: a check with a known result would have given it one.
  const nothingSeen = session.status === null && session.editCalls === 0;
  parts.push(...notSeen({ ...session, nothingSeen }));
  if (session.unknownChecks) parts.push(`last result not known: ${session.unknownChecks.join(", ")}`);
  const waiting = session.awaitingInput === true ? " (waiting for you)" : "";
  return `    ${session.agent} ${session.sessionId}${waiting}: ${parts.join(", ")}`;
}

export function cmdVerify(
  extraPositionals: string[],
  flags: Record<string, string | boolean>,
): number {
  if (extraPositionals.length > 0) {
    console.error(`✘ unexpected verify argument: ${extraPositionals[0]}`);
    return 1;
  }
  const flagError = validateFlags(flags, VERIFY_FLAGS, "verify");
  if (flagError) {
    console.error(`✘ ${flagError}`);
    return 1;
  }
  const cwd = typeof flags.cwd === "string" ? flags.cwd : process.cwd();
  const sessionId =
    typeof flags.session === "string" ? flags.session : undefined;
  let diffText: string | undefined;
  if (typeof flags["diff-file"] === "string") {
    try {
      diffText = readFileSync(flags["diff-file"], "utf8");
    } catch (error) {
      console.error(`✘ cannot read diff file: ${(error as Error).message}`);
      return 1;
    }
    if (!isDiff(diffText)) {
      console.error(`✘ ${flags["diff-file"]} holds no diff that can be read`);
      return 1;
    }
  }

  const result = buildCliVerify({
    ...(sessionId === undefined ? {} : { sessionId }),
    cwd,
    ...(diffText === undefined ? {} : { diffText }),
    directory: collectorDir(),
  });
  if (result === null) {
    if (flags.json === true) {
      console.log(
        JSON.stringify(
          { error: "session_not_found", sessionId: sessionId ?? null },
          null,
          2,
        ),
      );
    } else {
      console.error(
        sessionId !== undefined
          ? `✘ session not found: ${sessionId}`
          : "✘ no recorded session found in local history",
      );
    }
    return 1;
  }

  if (result.noSessionIn !== undefined && flags.strict === true) {
    if (flags.json === true) {
      console.log(
        JSON.stringify(
          { error: "session_not_found", sessionId: null, repoLabel: result.noSessionIn },
          null,
          2,
        ),
      );
    } else {
      console.error(`✘ no session is recorded in ${result.noSessionIn}`);
    }
    return 1;
  }

  // Without --session the result is a session that is not ready whenever any active one
  // is not (`headlineRank`), so judging it alone fails strict for all of them.
  const strictFail = flags.strict === true && failsStrict(result);

  if (flags.json === true) {
    console.log(JSON.stringify(result, null, 2));
    return strictFail ? 1 : 0;
  }

  const verdict = result.handoff.verdict;
  console.log(
    `seorak verify (${result.repoLabel}, ${result.agent}): ${result.status} [handoff: ${verdict}]`,
  );
  if (result.noSessionIn !== undefined) {
    console.log(
      result.noSessionIn === result.repoLabel
        ? `  no session is recorded for ${result.repoLabel} as it is now, so this is the newest run recorded under that name`
        : `  no session is recorded in ${result.noSessionIn}, so this is the newest run recorded elsewhere, in ${result.repoLabel}`,
    );
  }
  if (result.askedIn !== undefined) {
    console.log(`  recorded under the name ${result.repoLabel}, not ${result.askedIn}`);
  }
  console.log(
    `  edits: ${result.receipt.editCalls}, check runs passed: ${result.receipt.verificationRunsPassed}/${result.receipt.verificationRunsTotal}, unverified edits after check: ${result.receipt.unverifiedEditsAfterCheck}`,
  );
  if (result.openFailures) {
    console.log(`  failed, no pass recorded since: ${result.openFailures.join(", ")}`);
    // No way to run a check puts a pass on record that the agent does not report.
    if (result.passingChecksObservable !== false) {
      console.log(`  ${openFailuresAdvice(result.openFailures)}`);
    }
  }
  if (result.unknownChecks) {
    console.log(`  last result not known: ${result.unknownChecks.join(", ")}`);
    if (result.passingChecksObservable !== false) {
      const rerun = result.unknownChecks.length === 1 ? result.unknownChecks[0] : "each";
      console.log(`  to record a result, run ${rerun} in the foreground, in a command of its own that fails when it finds nothing to check, without a pipe or a filter`);
      if (result.agent === "cursor") {
        console.log("  Cursor does not tell a check that prints nothing from a declined one, so add && echo ok to it");
      }
    }
  }
  if (result.staleCheck) {
    const edits = result.receipt.unverifiedEditsAfterCheck;
    console.log(
      `  out of date: ${edits} ${edits === 1 ? "edit" : "edits"} that the last passing ${result.staleCheck} did not see`,
    );
  }
  const unseen = notSeenIn(result);
  if (unseen.length > 0) console.log(`  not verified: ${unseen.join(", ")}`);
  if (result.receipt.verifiedKinds.length > 0) {
    console.log(`  verified kinds: ${result.receipt.verifiedKinds.join(", ")}`);
  }
  if (result.blockingReasons.length > 0) {
    console.log(`  blocking reasons: ${result.blockingReasons.join(", ")}`);
  }
  if (result.advisoryReasons.length > 0) {
    console.log(`  advisory reasons: ${result.advisoryReasons.join(", ")}`);
  }
  if (result.diffUnread) console.log(`  ${DIFF_UNREAD_TEXT[result.diffUnread]}`);
  if (result.newFilesNotRead === null) {
    console.log("  new files not read: git did not name them, because it was too slow or there are too many");
  } else if (result.newFilesNotRead) {
    const [files, them] = result.newFilesNotRead === 1 ? ["1 new file", "it"] : [`${result.newFilesNotRead} new files`, "them"];
    console.log(`  ${files} not read: git does not track ${them}, and no edit on record says that this run wrote ${them}, or the size is over 2 MB`);
  }
  if (result.activeSessions !== undefined) {
    if (!result.activeSessions.some(({ sessionId: id }) => id === result.sessionId)) {
      console.log(`  this newest run is no longer active: ${result.sessionId}`);
    }
    const where = result.noSessionIn === undefined ? "the same checkout" : result.repoLabel;
    const waiting = result.activeSessions.filter((session) => session.awaitingInput === true).length;
    const waitingNote = waiting > 0 ? `, ${waiting} waiting for you` : "";
    console.log(`  active sessions in ${where}: ${result.activeSessions.length - waiting}${waitingNote}`);
    for (const session of result.activeSessions) console.log(formatActiveSession(session));
    if (failsStrict(result)) console.log("  to judge one run alone: --session ID");
  }
  return strictFail ? 1 : 0;
}
