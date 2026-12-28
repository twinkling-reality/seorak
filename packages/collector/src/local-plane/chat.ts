import { statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  SESSION_MATERIALIZATION_MAX_ROWS,
  UNKNOWN_TIME_ZONE,
  coerceProjectArchive,
  type ChatHistoryTurn,
  type ChatRequest,
  type ChatWindowDays,
  type LocalChatConfigPatch,
  type LocalChatConfigView,
  type OverviewRangeDays,
  type PrivateRepoScoreboard,
  type ProjectMerges,
} from "@seorak/types";
import { zoneNamed } from "../day-calendar.ts";
import { isPlainObject } from "../json-guards.ts";
import { answerLocalChat } from "../local-chat.ts";
import { inLocalProjects, listLocalProjectNames, readLocalRecordStart } from "../local-chat/project-names.ts";
import { createPlaneReadingAdapters } from "../local-chat/reading-adapters.ts";
import type { DeveloperModelReading, OverviewReading } from "../local-chat/types.ts";
import { readLocalChatConfigView } from "../local-chat-config.ts";
import { listLocalInterventions } from "../local-intervention.ts";
import { alertSettingsIn } from "../local-intervention/evaluators.ts";
import {
  buildLocalLive,
  buildLocalReplay,
  buildLocalScoreboardFold,
  buildLocalSessionPage,
  buildLocalSessionSummary,
} from "../local-projection.ts";
import { cliScoreboardResult } from "../local-readings/cli-scoreboard.ts";
import { DAY_MS } from "../local-readings/time.ts";
import { SESSION_REPLAY_MAX_ROWS } from "../local-plane-defaults.ts";
import { collectorDir } from "../paths.ts";
import { projectIdOf } from "../project-fold.ts";
import type { PlaneBinding } from "../plane-binding.ts";
import { SettingsBusyError, withSettingsLock } from "../settings-lock.ts";
import { isJsonRequest, readBody, sendJson } from "./http.ts";
import { SettingsNotReplaceableError } from "./settings.ts";
import { serveAccounts, serveProjection, serveSessionRead } from "./projection-serve.ts";
import { loadSessionVerify } from "./session-verify.ts";
import { readLocalSettings, readProjectMerges } from "./settings.ts";
import type { ServedPlaneOptions } from "./types.ts";

export interface ChatProjectionLoaders {
  loadOverview: (
    directoryOption: { directory?: string },
    rangeDays: OverviewRangeDays,
    archivedRepoIds: ReadonlySet<string>,
    merges: ProjectMerges,
    timeZone: string | null,
  ) => Promise<{ value: OverviewReading }>;
  loadDeveloperModel: (
    directoryOption: { directory?: string },
    rangeDays: OverviewRangeDays,
    repoId: string | null,
    merges: ProjectMerges,
  ) => Promise<{ value: DeveloperModelReading }>;
}

/**
 * Every repository's scoreboard for the window a question asks about, up to the
 * moment its fold starts. The question has waited for an overview by then.
 */
async function loadScoreboard(
  directoryOption: { directory?: string },
  rangeDays: OverviewRangeDays,
): Promise<PrivateRepoScoreboard> {
  const windowTo = (nowMs: number) => ({
    nowMs,
    rangeDays,
    // The owner's own history on the owner's own machine, so nothing is left out.
    boundary: {
      repoId: null,
      requestedSince: new Date(nowMs - rangeDays * DAY_MS).toISOString(),
      requestedUntil: new Date(nowMs).toISOString(),
      confidentialSince: null,
      confidentialUntil: null,
    },
  });
  const { value } = await serveProjection(
    "scoreboard",
    directoryOption.directory,
    { rangeDays },
    (nowMs) => ({
      kind: "scoreboard",
      directory: directoryOption.directory ?? null,
      ...windowTo(nowMs),
    }),
    (nowMs) => buildLocalScoreboardFold({ ...directoryOption, ...windowTo(nowMs) }),
    // The answer is this question's own.
    { memo: false },
  );
  return value.scoreboard;
}

export async function handleChatRequest(
  binding: PlaneBinding,
  method: string,
  req: IncomingMessage,
  res: ServerResponse,
  options: ServedPlaneOptions,
  loaders: ChatProjectionLoaders,
): Promise<void> {
  if (method !== "POST") {
    sendJson(binding, res, 405, { error: "method not allowed" }, { allow: "POST" });
    return;
  }
  if (!isJsonRequest(req)) {
    sendJson(binding, res, 415, { error: "content-type must be application/json" });
    return;
  }
  const rawBody = await readBody(req);
  if (rawBody === null) {
    sendJson(binding, res, 413, { error: "chat payload too large" });
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    parsed = undefined;
  }
  if (
    !isPlainObject(parsed) ||
    typeof parsed.message !== "string" ||
    parsed.message.trim().length === 0 ||
    parsed.message.length > 4_000
  ) {
    sendJson(binding, res, 400, {
      error: "message must be a non-empty string up to 4000 characters",
    });
    return;
  }
  const rawContext = isPlainObject(parsed.context) ? parsed.context : undefined;
  const rawRange = rawContext?.rangeDays;
  const rangeDays: ChatWindowDays | undefined =
    rawRange === 1 || rawRange === 7 || rawRange === 30 || rawRange === 90
      ? rawRange
      : undefined;
  // The settings write null where no zone is chosen, and a page may pass that on.
  const timeZone = rawContext?.timeZone ?? undefined;
  if (timeZone !== undefined && (typeof timeZone !== "string" || zoneNamed(timeZone) === null)) {
    sendJson(binding, res, 400, { error: UNKNOWN_TIME_ZONE });
    return;
  }
  const rawHistory = Array.isArray(parsed.history) ? parsed.history : [];
  const history: ChatHistoryTurn[] = [];
  for (const item of rawHistory.slice(-10)) {
    if (
      isPlainObject(item) &&
      (item.role === "user" || item.role === "assistant") &&
      typeof item.content === "string"
    ) {
      history.push({ role: item.role, content: item.content.slice(0, 1_200) });
    }
  }
  const directoryOption =
    options.directory === undefined ? {} : { directory: options.directory };
  // Read once, so that every reading of one answer folds the same projects.
  const merges = readProjectMerges(directoryOption.directory);
  const chatRequest: ChatRequest = {
    message: parsed.message,
    ...(typeof parsed.conversationId === "string" &&
    parsed.conversationId.trim().length > 0
      ? { conversationId: parsed.conversationId.trim().slice(0, 128) }
      : {}),
    ...(history.length > 0 ? { history } : {}),
    context: {
      surface:
        rawContext?.surface === "terminal" || rawContext?.surface === "mobile"
          ? rawContext.surface
          : "web",
      ...(rangeDays !== undefined ? { rangeDays } : {}),
      ...(typeof rawContext?.route === "string"
        ? { route: rawContext.route.slice(0, 64) }
        : {}),
      ...(typeof rawContext?.repoId === "string" && rawContext.repoId.trim().length > 0
        ? { repoId: projectIdOf(merges, rawContext.repoId.trim().slice(0, 128)) }
        : {}),
      ...(typeof rawContext?.sessionId === "string" &&
      rawContext.sessionId.trim().length > 0
        ? { sessionId: rawContext.sessionId.trim().slice(0, 128) }
        : {}),
      ...(timeZone !== undefined ? { timeZone } : {}),
    },
  };
  const nowMs = options.integrationNow ? options.integrationNow().getTime() : Date.now();
  const isLoopback = binding.mode === "loopback";
  const interventions = (miscounted: boolean) =>
    inLocalProjects(
      listLocalInterventions({ ...directoryOption, nowMs, miscounted }),
      merges,
      directoryOption.directory,
    );
  const archivedRepoIds = new Set(
    Object.keys(
      coerceProjectArchive(readLocalSettings(directoryOption.directory).projectArchive)
        .byRepo,
    ),
  );
  const response = await answerLocalChat(chatRequest, {
    ...directoryOption,
    nowMs,
    allowModelSynthesis: isLoopback,
    adapters: {
      getOverview: async (days: OverviewRangeDays, timeZone?: string) => {
        const projection = await loaders.loadOverview(
          directoryOption,
          days,
          archivedRepoIds,
          merges,
          timeZone ?? null,
        );
        return projection.value;
      },
      getProjectNames: () => listLocalProjectNames(merges, directoryOption.directory),
      getRecordStart: () => readLocalRecordStart(directoryOption.directory),
      getDeveloperModel: async (days: OverviewRangeDays, repoId?: string | null) => {
        const projection = await loaders.loadDeveloperModel(
          directoryOption,
          days,
          repoId ?? null,
          merges,
        );
        return projection.value;
      },
      getLive: () =>
        buildLocalLive({
          ...directoryOption,
          nowMs,
          merges,
          rowBudget: SESSION_MATERIALIZATION_MAX_ROWS,
        }).live,
      getInterventions: () => interventions(false),
      getMiscountedInterventions: () => interventions(true),
      getWatchSettings: () => alertSettingsIn(readLocalSettings(directoryOption.directory)),
      getSessions: (opts) =>
        buildLocalSessionPage({
          ...directoryOption,
          nowMs,
          merges,
          limit: opts?.limit ?? 12,
          repoId: opts?.repoId ?? null,
        }).sessions,
      getSessionSummary: (sessionId) =>
        buildLocalSessionSummary(sessionId, { ...directoryOption, nowMs, merges }),
      getReplay: (sessionId) =>
        serveSessionRead(
          () => ({
            kind: "replay",
            directory: directoryOption.directory ?? null,
            sessionId,
            rowBudget: SESSION_REPLAY_MAX_ROWS,
            as: "value",
          }),
          () =>
            buildLocalReplay(sessionId, {
              ...directoryOption,
              rowBudget: SESSION_REPLAY_MAX_ROWS,
            }),
        ),
      ...(isLoopback
        ? {
            ...createPlaneReadingAdapters({ ...directoryOption, merges }, nowMs, options),
            getAccounts: () => serveAccounts(directoryOption, () => new Date(nowMs)),
            getVerify: (sessionId: string) =>
              loadSessionVerify(directoryOption, sessionId, () => Date.now()),
            getScoreboard: async (days: OverviewRangeDays) =>
              cliScoreboardResult(
                days,
                "portfolio",
                await loadScoreboard(directoryOption, days),
              ),
          }
        : {}),
    },
  });
  sendJson(binding, res, 200, response);
}

export async function handleChatConfigRequest(
  binding: PlaneBinding,
  method: string,
  req: IncomingMessage,
  res: ServerResponse,
  directory: string | undefined,
  writeConfig: (patch: LocalChatConfigPatch, dir?: string) => LocalChatConfigView,
): Promise<void> {
  if (method === "GET") {
    sendJson(binding, res, 200, readLocalChatConfigView(directory));
    return;
  }
  if (method === "PUT") {
    if (!isJsonRequest(req)) {
      sendJson(binding, res, 415, { error: "content-type must be application/json" });
      return;
    }
    const rawBody = await readBody(req);
    if (rawBody === null) {
      sendJson(binding, res, 413, { error: "chat config payload too large" });
      return;
    }
    let patch: unknown;
    try {
      patch = JSON.parse(rawBody);
    } catch {
      patch = undefined;
    }
    if (!isPlainObject(patch)) {
      sendJson(binding, res, 400, { error: "chat config payload must be an object" });
      return;
    }
    // The lock would make a folder that a purge has taken away.
    statSync(directory ?? collectorDir());
    try {
      const change = patch as LocalChatConfigPatch;
      const updated = await withSettingsLock(
        () => writeConfig(change, directory),
        directory,
      );
      sendJson(binding, res, 200, updated);
    } catch (err) {
      const cannotSave =
        err instanceof SettingsBusyError || err instanceof SettingsNotReplaceableError;
      sendJson(binding, res, cannotSave ? 503 : 400, {
        error: err instanceof Error ? err.message : "invalid chat configuration",
      });
    }
    return;
  }
  sendJson(binding, res, 405, { error: "method not allowed" }, { allow: "GET, PUT" });
}
