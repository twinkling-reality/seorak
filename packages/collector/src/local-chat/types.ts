import type {
  CapacityReading,
  DeveloperModelSnapshot,
  FootprintReading,
  Intervention,
  LeakFinding,
  NotificationSettings,
  OverviewRangeDays,
  OverviewSnapshot,
  ProjectRollup,
  ReplaySession,
  ResourceRow,
  SessionSummary,
  StatCitation,
  WithUsageCounting,
} from "@seorak/types";
import type { AccountsSnapshot } from "../accounts-snapshot.ts";
import type { LeftOutNote } from "./left-out.ts";
import type { ProjectName } from "./project-names.ts";
import type { LocalChatConfigRecord } from "../local-chat-config.ts";
import type { CliPreflightResult } from "../local-readings/cli-preflight.ts";
import type { CliScoreboardResult } from "../local-readings/cli-scoreboard.ts";
import type { CliVerifyResult } from "../local-readings/cli-verify.ts";

export const LOCAL_CHAT_MAX_CONTEXT_TOKENS = 20_000;
export const LOCAL_CHAT_MAX_OUTPUT_TOKENS = 1_200;

// What an answer is made from, each with the note of the usage it leaves out.
export type OverviewReading = WithUsageCounting<OverviewSnapshot>;
/** The overview types its projects without their own notes. */
export type OverviewProject = WithUsageCounting<ProjectRollup>;
export type SessionReading = WithUsageCounting<SessionSummary>;
export type ReplayReading = WithUsageCounting<ReplaySession>;
export type DeveloperModelReading = WithUsageCounting<DeveloperModelSnapshot>;

export interface LocalChatReadAdapters {
  /** With a zone, as `zoneNamed` names it, its days are cut in that one. */
  getOverview: (days: OverviewRangeDays, timeZone?: string) => Promise<OverviewReading> | OverviewReading;
  /** Every project of the record by name, also one with no run in any period. */
  getProjectNames: () => Promise<ProjectName[]> | ProjectName[];
  /** When the record begins, or null for an empty one. */
  getRecordStart?: () => Promise<string | null> | string | null;
  getDeveloperModel: (
    days: OverviewRangeDays,
    repoId?: string | null,
  ) => Promise<DeveloperModelReading> | DeveloperModelReading;
  /** One that reads with a row budget throws `LocalLiveMaterializationTooLargeError` over it. */
  getLive: () => Promise<SessionReading[]> | SessionReading[];
  getInterventions: () => Promise<Intervention[]> | Intervention[];
  /** The fires that `getInterventions` leaves out, because they rested on miscounted usage. */
  getMiscountedInterventions?: () => Promise<Intervention[]> | Intervention[];
  /** The watches as the owner set them. */
  getWatchSettings?: () => Promise<NotificationSettings> | NotificationSettings;
  getSessions: (options?: {
    limit?: number;
    repoId?: string | null;
  }) => Promise<SessionReading[]> | SessionReading[];
  getSessionSummary?: (sessionId: string) => Promise<SessionReading | null> | SessionReading | null;
  /** One that reads with a row budget throws `LocalReplayTooLargeError` for a run over it. */
  getReplay?: (sessionId: string) => Promise<ReplayReading | null> | ReplayReading | null;
  getVerify?: (sessionId: string) => Promise<CliVerifyResult | null> | CliVerifyResult | null;
  getAccounts?: () => Promise<AccountsSnapshot | null> | AccountsSnapshot | null;
  getPreflight?: (repoId?: string | null) => Promise<CliPreflightResult | null> | CliPreflightResult | null;
  getScoreboard?: (days: OverviewRangeDays) => Promise<CliScoreboardResult | null> | CliScoreboardResult | null;
  getFootprint?: () => Promise<FootprintReading | null> | FootprintReading | null;
  /** What the last resource scan could not look into, in words; null when it saw everything. */
  getSkippedRepositories?: () => string | null;
  getCapacity?: () => Promise<CapacityReading | null> | CapacityReading | null;
  getLeaks?: (days: 7 | 30) => Promise<LeakFinding[] | null> | LeakFinding[] | null;
  getResources?: () => Promise<ResourceRow[] | null> | ResourceRow[] | null;
  fetchImpl?: typeof fetch;
}

export interface LocalChatOptions {
  directory?: string;
  nowMs?: number;
  /** Disable Layer B model synthesis even when configured (e.g. --deterministic or remote read). */
  allowModelSynthesis?: boolean;
  /** Optional explicit config override for deterministic tests. */
  configOverride?: LocalChatConfigRecord;
  adapters: LocalChatReadAdapters;
}

export interface GroundedDraft {
  content: string;
  citations: StatCitation[];
  suggestedFollowUps: string[];
  groundedSources: string[];
  facts: Record<string, unknown>;
  /** Usage that these figures miss. The planner says so once, after everything else. */
  leftOut?: LeftOutNote;
}
