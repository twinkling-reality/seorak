/**
 * Which of two stored rows is the newer one, and which agent tree a session
 * belongs to. One copy, so the CLI and the private queries cannot answer either
 * question differently.
 */
import { storedTime } from "../local-store/event-time.ts";

/**
 * Newest by instant, then by event id, whichever spelling each time is in. A payload
 * keeps the time as the event gave it, and so does the row an older build stored.
 */
export function isNewerByAtAndId(
  candidate: { at: string; eventId: string },
  existing: { at: string; eventId: string },
): boolean {
  const at = storedTime(candidate.at);
  const existingAt = storedTime(existing.at);
  return at > existingAt || (at === existingAt && candidate.eventId > existing.eventId);
}

/**
 * The top of the tree a session belongs to: the first root named on the way up, or else the
 * last parent, stored or not. How far up is the loader's limit. One in here would end the
 * walks of a worker and its lead at two different sessions.
 */
export function resolveTreeRootId(
  sessionId: string,
  lineage: ReadonlyMap<
    string,
    { parentSessionId?: string | null; rootSessionId?: string | null }
  >,
): string {
  const visited = new Set<string>();
  let current = sessionId;
  while (true) {
    const node = lineage.get(current);
    if (node?.rootSessionId) return node.rootSessionId;
    visited.add(current);
    const parent = node?.parentSessionId;
    if (!parent || visited.has(parent)) return current;
    current = parent;
  }
}
