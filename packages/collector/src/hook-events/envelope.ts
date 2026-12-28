/** The two envelope fields every builder here mints: when the event happened and its id. */
import { randomUUID } from "node:crypto";
import { countedOnceEventId, unreadUsageEventId } from "@seorak/types";
import { saltedHash } from "../salt.ts";

export const nowIso = () => new Date().toISOString();
export const newEventId = () => randomUUID();

/** The id of a call whose usage could not be read. */
export const newUnreadEventId = (): string => unreadUsageEventId(randomUUID());

/** The id of an event whose usage was read here. It says that every reply was counted
 *  once, and for a subagent which one it was, as a hash with this machine's salt: the id
 *  of a teammate holds the name that a person gave it, and event ids leave the machine. */
export function newCountedEventId(sessionId: string, subagentId?: string): string {
  return countedOnceEventId(
    randomUUID(),
    subagentId === undefined
      ? undefined
      : saltedHash(`subagent\0${sessionId}\0${subagentId}`).slice(0, 8),
  );
}
