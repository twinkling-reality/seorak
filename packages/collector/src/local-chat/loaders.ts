import type {
  CapacityReading,
  ChatWindowDays,
  FootprintReading,
  Intervention,
  LeakFinding,
  NotificationSettings,
  OverviewRangeDays,
  ResourceRow,
  WithUsageCounting,
} from "@seorak/types";
import type { AccountsSnapshot } from "../accounts-snapshot.ts";
import {
  LocalLiveMaterializationTooLargeError,
  LocalReplayTooLargeError,
} from "../local-projection.ts";
import type { CliPreflightResult } from "../local-readings/cli-preflight.ts";
import type { CliScoreboardResult } from "../local-readings/cli-scoreboard.ts";
import type { CliVerifyResult } from "../local-readings/cli-verify.ts";
import { missingIn } from "../usage-counting-words.ts";
import type { AskedDays } from "./periods.ts";
import type { ProjectName } from "./project-names.ts";
import type {
  DeveloperModelReading,
  LocalChatReadAdapters,
  OverviewReading,
  ReplayReading,
  SessionReading,
} from "./types.ts";

/** The live board. `sessions` is null when it holds more than the plane reads one by one. */
export interface LiveBoard {
  /** The sessions at work and the ones that wait for the developer. */
  count: number;
  sessions: SessionReading[] | null;
}

export interface LocalChatLoaders {
  sources: Set<string>;
  /** Its spend, session and line changes have no prior leg where the record does not hold that whole period. */
  getOverview: (days?: OverviewRangeDays) => Promise<OverviewReading>;
  /** Why nothing is compared with the period before, or null when the record holds all of it. */
  getPriorGap: (days: OverviewRangeDays) => Promise<string | null>;
  /** Which project a question means. It gives an answer no figure, so it is not a source. */
  projectNames: readonly ProjectName[];
  getLiveBoard: () => Promise<LiveBoard>;
  /** The same board as of the moment the overview was read, for an answer that gives both. */
  liveBoardIn: (overview: OverviewReading) => SessionReading[];
  getInterventions: () => Promise<Intervention[]>;
  getMiscountedInterventions: () => Promise<Intervention[]>;
  getWatchSettings: () => Promise<NotificationSettings | null>;
  getDeveloperModel: (
    days?: OverviewRangeDays,
    repoId?: string | null,
  ) => Promise<DeveloperModelReading>;
  getSessions: (limit?: number, repoId?: string | null) => Promise<SessionReading[]>;
  getSessionSummary: (sessionId: string) => Promise<SessionReading | null>;
  /** Returns the refusal of a run too long to replay, because the rest of the run still answers. */
  getReplay: (sessionId: string) => Promise<ReplayReading | LocalReplayTooLargeError | null>;
  getVerify: (sessionId: string) => Promise<CliVerifyResult | null>;
  /** False where nothing but the recorded receipt can be told, which every answer about a run already does. */
  canVerify: boolean;
  getAccounts: () => Promise<AccountsSnapshot | null>;
  getPreflight: (repoId?: string | null) => Promise<CliPreflightResult | null>;
  getScoreboard: (days?: OverviewRangeDays) => Promise<CliScoreboardResult | null>;
  queryFootprint: () => Promise<FootprintReading | null>;
  querySkippedRepositories: () => Promise<string | null>;
  queryCapacity: () => Promise<CapacityReading | null>;
  queryLeaks: (days: 7 | 30) => Promise<LeakFinding[] | null>;
  queryResources: () => Promise<ResourceRow[] | null>;
}

/** An entry without sessions says why there is no comparison, and here another reason holds. */
function withoutPriorNote<T extends object>(answer: WithUsageCounting<T>): WithUsageCounting<T> {
  const { usageCountedSince: _, ...rest } = answer;
  const missing = missingIn(answer);
  return { ...rest, ...(missing.length > 0 ? { usageCountedSince: missing } : {}) } as WithUsageCounting<T>;
}

function withoutPriorNotes(overview: OverviewReading): OverviewReading {
  const { usage } = overview;
  return {
    ...withoutPriorNote(overview),
    usage: { ...usage, projects: usage.projects.map((project) => withoutPriorNote(project)) },
  };
}

export function createLocalChatLoaders(
  adapters: LocalChatReadAdapters,
  windowDays: ChatWindowDays,
  overviewDays: OverviewRangeDays,
  projectNames: readonly ProjectName[],
  nowMs: number,
  askedDays: AskedDays,
): LocalChatLoaders {
  const sources = new Set<string>();
  const overviewCache = new Map<OverviewRangeDays, OverviewReading>();
  const modelCache = new Map<string, DeveloperModelReading>();
  let recordStart: string | null | undefined;
  const getPriorGap = async (days: OverviewRangeDays): Promise<string | null> => {
    if (recordStart === undefined) recordStart = (await adapters.getRecordStart?.()) ?? null;
    if (recordStart === null || Date.parse(recordStart) <= nowMs - 2 * days * 86_400_000) return null;
    return `The record begins on ${askedDays.dateOf(recordStart)}, so there is no whole prior period of ${days} days to compare with.`;
  };
  let boardCache: LiveBoard | null = null;
  let interventionsCache: Intervention[] | null = null;
  let accountsCache: AccountsSnapshot | null | undefined;

  return {
    sources,
    getOverview: async (days: OverviewRangeDays = overviewDays) => {
      const cached = overviewCache.get(days);
      if (cached) return cached;
      sources.add(`/overview?days=${days}${askedDays.timeZone === undefined ? "" : `&timeZone=${askedDays.timeZone}`}`);
      const read = await adapters.getOverview(days, askedDays.timeZone);
      const snap = (await getPriorGap(days)) === null ? read : withoutPriorNotes(read);
      overviewCache.set(days, snap);
      return snap;
    },
    getPriorGap,
    projectNames,
    getLiveBoard: async () => {
      if (boardCache !== null) return boardCache;
      sources.add("/live");
      try {
        const sessions = (await adapters.getLive()).filter((s) => s.status !== "ended");
        boardCache = { count: sessions.length, sessions };
      } catch (error) {
        // The refusal carries the count, and the rest of the answer does not need the list.
        if (!(error instanceof LocalLiveMaterializationTooLargeError)) throw error;
        boardCache = { count: error.projectedRows, sessions: null };
      }
      return boardCache;
    },
    liveBoardIn: (overview) => {
      sources.add("/live");
      return overview.live;
    },
    getInterventions: async () => {
      if (interventionsCache !== null) return interventionsCache;
      sources.add("/interventions");
      interventionsCache = await adapters.getInterventions();
      return interventionsCache;
    },
    getMiscountedInterventions: async () => (await adapters.getMiscountedInterventions?.()) ?? [],
    getWatchSettings: async () => {
      if (!adapters.getWatchSettings) return null;
      sources.add("/settings");
      return adapters.getWatchSettings();
    },
    getDeveloperModel: async (
      days: OverviewRangeDays = windowDays === 1 ? 30 : overviewDays,
      repoId?: string | null,
    ) => {
      const key = `${days}:${repoId ?? "all"}`;
      const cached = modelCache.get(key);
      if (cached) return cached;
      sources.add(
        repoId
          ? `/developer-model?days=${days}&repoId=${repoId}`
          : `/developer-model?days=${days}`,
      );
      const snap = await adapters.getDeveloperModel(days, repoId);
      modelCache.set(key, snap);
      return snap;
    },
    getSessions: async (limit = 12, repoId?: string | null) => {
      sources.add(repoId ? `/sessions?repoId=${repoId}` : "/sessions");
      return adapters.getSessions({ limit, ...(repoId !== undefined ? { repoId } : {}) });
    },
    getSessionSummary: async (sessionId: string) => {
      if (!adapters.getSessionSummary) return null;
      return adapters.getSessionSummary(sessionId);
    },
    getReplay: async (sessionId: string) => {
      if (!adapters.getReplay) return null;
      sources.add(`/replay/${sessionId}`);
      try {
        return await adapters.getReplay(sessionId);
      } catch (error) {
        if (error instanceof LocalReplayTooLargeError) return error;
        throw error;
      }
    },
    canVerify: adapters.getVerify !== undefined,
    getVerify: async (sessionId: string) => {
      if (!adapters.getVerify) return null;
      sources.add(`/sessions/${sessionId}/verify`);
      return adapters.getVerify(sessionId);
    },
    getAccounts: async () => {
      if (accountsCache !== undefined) return accountsCache;
      if (!adapters.getAccounts) {
        accountsCache = null;
        return null;
      }
      sources.add("/accounts");
      accountsCache = await adapters.getAccounts();
      return accountsCache;
    },
    getPreflight: async (repoId?: string | null) => {
      if (!adapters.getPreflight) return null;
      sources.add(repoId ? `/preflight?repoId=${repoId}` : "/preflight");
      return adapters.getPreflight(repoId);
    },
    getScoreboard: async (days: OverviewRangeDays = overviewDays) => {
      if (!adapters.getScoreboard) return null;
      sources.add(`/scoreboard?days=${days}`);
      return adapters.getScoreboard(days);
    },
    queryFootprint: async () => {
      if (!adapters.getFootprint) return null;
      sources.add("/footprint");
      return adapters.getFootprint();
    },
    querySkippedRepositories: async () => adapters.getSkippedRepositories?.() ?? null,
    queryCapacity: async () => {
      if (!adapters.getCapacity) return null;
      sources.add("/capacity");
      return adapters.getCapacity();
    },
    queryLeaks: async (days: 7 | 30) => {
      if (!adapters.getLeaks) return null;
      sources.add(`/leaks?rangeDays=${days}`);
      return adapters.getLeaks(days);
    },
    queryResources: async () => {
      if (!adapters.getResources) return null;
      sources.add("/resources");
      return adapters.getResources();
    },
  };
}
