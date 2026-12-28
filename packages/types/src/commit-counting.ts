/**
 * What the `commitsLanded` of a stored `session.delta` counts from.
 *
 * A session stores one delta each time it ends, and it can end several times. The
 * hooks of Claude Code, Gemini CLI and Cursor note where HEAD is at every start, so
 * each of their rows counts one stretch of the session, and the rows add up. Codex,
 * Antigravity and OpenCode tell nobody when a session ends. The daemon infers an end
 * after 30 quiet minutes and counts from the first start of the conversation, so each
 * of their rows holds the commits of every row before it, and only what it has beyond
 * them is new.
 *
 * The row says which it is by its own id. A tailer makes its ids from a hash, so that
 * reading a transcript again stores nothing twice: 64 hex digits for Codex, a UUID of
 * version 5 for the other two. A hook makes a UUID of version 8 for each start that it
 * counts from, and draws a random one, which is version 4, for a row without a count.
 * The rule asks the row and nothing else, so it holds for rows that are stored already
 * and where the agent of the session is not at hand. A row that another program brings
 * through the ingest counts one stretch, unless its id has one of these shapes.
 */
const FROM_A_HASH =
  /^(?:[0-9a-f]{64}|[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/;

/** Whether this delta counts from the first start of its session, not from the latest. */
export function countsFromFirstStart(deltaEventId: string): boolean {
  return FROM_A_HASH.test(deltaEventId);
}
