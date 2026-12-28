/**
 * Which stored events say that a run was at work on a day, for a reader that is limited
 * to dates. Such a reader sees a run only when all of it is inside the dates, and an
 * event can be stored late, dated before the run's start or after its last activity.
 */
import type { SessionEvent } from "./events.ts";

/** What a run does itself. Dated on either side of the dates, it puts the run outside. */
const RUN_WORK_KINDS = [
  "session.start",
  "session.prompt",
  "tool.call",
  "session.notification",
  "session.turn",
  "session.compact",
  "session.tokens",
  "session.end",
] as const satisfies readonly SessionEvent["kind"][];

/**
 * What was found out about a run. It is written during the run or later, so after the
 * last day it is left out of the answer and the run stays. Before the first day it shows
 * that the run was there already: its commits and lines can be from those days.
 */
const RUN_FINDING_KINDS = [
  "session.delta",
  "session.integrity",
  "session.linesurvival",
] as const satisfies readonly SessionEvent["kind"][];

const sqlList = (kinds: readonly string[]): string => kinds.map((kind) => `'${kind}'`).join(", ");

/** The kinds that put a run outside when one is dated before the first day, as a SQL list. */
export const RUN_KINDS_BEFORE_SQL = sqlList([...RUN_WORK_KINDS, ...RUN_FINDING_KINDS]);

/** The kinds that put a run outside when one is dated after the last day, as a SQL list. */
export const RUN_KINDS_AFTER_SQL = sqlList(RUN_WORK_KINDS);
