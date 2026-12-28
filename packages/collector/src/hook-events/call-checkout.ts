/**
 * Whether an edit names another checkout of the repository than the session is on record in.
 * It is asked on every edit, so git and the history are loaded only once one does.
 */
import { SESSION_ID_SHAPE, type CanonicalInput } from "../adapters/types.ts";
import { checkoutAbove } from "../checkout-id.ts";
import type { SessionStartGit } from "../git.ts";
import { EDIT_TOOL_NAME_LIST } from "../receipt-facts.ts";
import { amendSessionCursor, peekSessionCursor } from "../session-cursors.ts";

/** How long an edit does not ask a git again that was silent twice: it holds the edit for seconds. */
const ASK_AGAIN_MS = 3 * 60_000;

/** Whether nothing is to be looked up, because the record names the checkout, or as one of another
 *  repository, or cannot. */
function isOnRecord(sessionId: string, cwd: string, editedAt: string): boolean {
  try {
    const stored = peekSessionCursor("git", sessionId);
    const start = JSON.parse(stored?.value ?? "{}") as Partial<SessionStartGit>;
    const id = start.checkout ? checkoutAbove(cwd)?.id : null;
    if (!id) return true;
    if (start.strangers?.includes(id)) return true;
    const sinceAsked = Date.parse(editedAt) - Date.parse(start.askedInVain?.[id]?.[1] ?? "");
    if (sinceAsked >= 0 && sinceAsked < ASK_AGAIN_MS) return true;
    const isOfStart = start.checkout?.id === id;
    const open = isOfStart ? start : start.openElsewhere?.find(({ checkout }) => checkout.id === id);
    if (open === undefined || (isOfStart && !start.editedAt)) return isOfStart;
    open.editedAt = editedAt;
    amendSessionCursor("git", sessionId, stored!.value, JSON.stringify(start));
  } catch {
    // The run is then answered for in the folder of its start alone.
  }
  return true;
}

/** Keep, beside the start, that the session made an edit in another worktree or clone. */
export async function recordCheckoutOfCall({ phase, toolName, sessionId, cwd }: CanonicalInput): Promise<void> {
  // One that only looked at a checkout does not answer for what is in it.
  if (phase !== "toolUse" || !toolName || !EDIT_TOOL_NAME_LIST.includes(toolName)) return;
  const editedAt = new Date().toISOString();
  if (!sessionId || !SESSION_ID_SHAPE.test(sessionId) || !cwd || isOnRecord(sessionId, cwd, editedAt)) return;
  const [{ momentumEnabled, noteCheckoutOfEdit }, { openWorkOnRecord }] = await Promise.all([
    import("../git.ts"),
    import("../open-work.ts"),
  ]);
  if (!momentumEnabled()) return;
  noteCheckoutOfEdit(sessionId, cwd, editedAt, (repoId) => openWorkOnRecord(sessionId, repoId));
}
