/** The verification answer for one run, for the loopback plane and the chat it serves. */
import { buildCliVerify, type CliVerifyResult } from "../local-readings/cli-verify.ts";
import { withExistingHistory } from "../local-readings/history.ts";
import { readLocalResourceReadiness } from "../local-resource-readiness.ts";
import { serveSessionRead } from "./projection-serve.ts";

export async function loadSessionVerify(
  directoryOption: { directory?: string },
  sessionId: string,
  now: () => number,
): Promise<CliVerifyResult | null> {
  const session = withExistingHistory(
    directoryOption.directory,
    (database) =>
      database
        .prepare("SELECT repo_id AS repoId FROM local_session WHERE session_id = ?")
        .get(sessionId) as { repoId: string | null } | undefined,
    () => undefined,
  );
  if (session === undefined) return null;
  const { repoId } = session;
  // Everything the answer says is for the instant at which its read starts.
  return await serveSessionRead(
    () => {
      const nowMs = now();
      return {
        kind: "verify",
        directory: directoryOption.directory ?? null,
        nowMs,
        sessionId,
        repoId,
        resources: readLocalResourceReadiness({
          ...directoryOption,
          now: new Date(nowMs),
          repoId,
          includeMachineWide: true,
        }),
      };
    },
    () => buildCliVerify({ ...directoryOption, sessionId, skipGit: true, nowMs: now() }),
  );
}
