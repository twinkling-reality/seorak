import type {
  ChatRequest,
  ChatWindowDays,
  OverviewRangeDays,
  ProjectRollup,
} from "@seorak/types";
import type { LocalChatLoaders } from "../loaders.ts";
import type { AskedDays } from "../periods.ts";
import type { GroundedDraft, OverviewReading } from "../types.ts";

/** Answers the question, or returns null to leave it to the next intent. */
export type LocalChatIntent<Context> = (ctx: Context) => Promise<GroundedDraft | null>;

export interface LocalOpsIntentContext {
  request: ChatRequest;
  question: string;
  q: string;
  windowDays: ChatWindowDays;
  overviewDays: OverviewRangeDays;
  nowMs: number;
  days: AskedDays;
  loaders: LocalChatLoaders;
}

export interface LocalOverviewIntentContext {
  request: ChatRequest;
  question: string;
  q: string;
  windowDays: ChatWindowDays;
  /** Which day a window of one day is: this one, or the one before. */
  daysAgo: 0 | 1;
  overviewDays: OverviewRangeDays;
  days: AskedDays;
  overview: OverviewReading;
  loaders: LocalChatLoaders;
}

/** The same question, with the projects and the agents it is about worked out once for every intent. */
export interface ResolvedOverviewIntentContext extends LocalOverviewIntentContext {
  /** The projects the question names or calls "this project", in the order it names them. */
  matchedProjects: readonly ProjectRollup[];
  /** The projects it is about: those, or the one that the conversation was about. */
  askedProjects: readonly ProjectRollup[];
  /** The agents the question names, in the order it names them. */
  mentionedAgents: readonly string[];
}
