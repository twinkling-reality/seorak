/**
 * cli-tools/chat.ts — `seorak ask` and `seorak chat` CLI commands sharing the
 * exact same two-tier grounded chat engine (`local-chat.ts`) as Ask ⌘K.
 */
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import {
  coerceCalendarSettings,
  coerceProjectArchive,
  type ChatHistoryTurn,
  type ChatResponse,
  type ChatWindowDays,
} from "@seorak/types";
import { computerZone } from "../computer-zone.ts";
import { zoneNamed } from "../day-calendar.ts";
import { repoIdentityForReading } from "../git.ts";
import { answerLocalChat, type LocalChatReadAdapters } from "../local-chat.ts";
import { inLocalProjects, listLocalProjectNames, readLocalRecordStart } from "../local-chat/project-names.ts";
import { createOwnerReadingAdapters } from "../local-chat/reading-adapters.ts";
import { listLocalInterventions } from "../local-intervention.ts";
import { alertSettingsIn } from "../local-intervention/evaluators.ts";
import { readLocalSettings, readProjectMerges } from "../local-plane/settings.ts";
import { projectIdOf } from "../project-fold.ts";
import {
  buildLocalDeveloperModel,
  buildLocalLive,
  buildLocalOverview,
  buildLocalReplay,
  buildLocalSessionPage,
  buildLocalSessionSummary,
} from "../local-projection.ts";
import { type CommandFlagSpec, unreadArgument } from "../cli/args.ts";
import { buildCliScoreboard } from "../local-readings/cli-scoreboard.ts";
import { buildCliVerify } from "../local-readings/cli-verify.ts";
import type { LocalCapacityReader } from "../local-resource-queries.ts";
import { collectorDir } from "../paths.ts";

/** The zone whose days a question means: the chosen one, else that of the computer. */
function questionZone(directory: string): { timeZone?: string } {
  const { timeZone } = coerceCalendarSettings(readLocalSettings(directory).calendar);
  return timeZone !== null && zoneNamed(timeZone) !== null ? { timeZone } : computerZone();
}

export function createCliChatAdapters(options: {
  directory?: string;
  nowMs?: number;
  readCapacity?: LocalCapacityReader;
  fetchImpl?: typeof fetch;
} = {}): LocalChatReadAdapters {
  const directory = options.directory;
  const nowMs = options.nowMs ?? Date.now();
  const dirOpt = directory === undefined ? {} : { directory };
  const merges = readProjectMerges(directory);
  const interventions = (miscounted: boolean) =>
    inLocalProjects(listLocalInterventions({ ...dirOpt, nowMs, miscounted }), merges, directory);

  return {
    getOverview: (days, timeZone) => {
      const archivedRepoIds = new Set(
        Object.keys(coerceProjectArchive(readLocalSettings(directory).projectArchive).byRepo),
      );
      return buildLocalOverview({
        ...dirOpt,
        nowMs,
        rangeDays: days,
        archivedRepoIds,
        merges,
        ...(timeZone === undefined ? {} : { timeZone }),
      });
    },
    getProjectNames: () => listLocalProjectNames(merges, directory),
    getRecordStart: () => readLocalRecordStart(directory),
    getDeveloperModel: (days, repoId) =>
      buildLocalDeveloperModel({ ...dirOpt, nowMs, rangeDays: days, repoId: repoId ?? null, merges }),
    getLive: () => buildLocalLive({ ...dirOpt, nowMs, merges }).live,
    getInterventions: () => interventions(false),
    getMiscountedInterventions: () => interventions(true),
    getWatchSettings: () => alertSettingsIn(readLocalSettings(directory)),
    getSessions: (opts) =>
      buildLocalSessionPage({
        ...dirOpt,
        nowMs,
        merges,
        limit: opts?.limit ?? 12,
        repoId: opts?.repoId ?? null,
      }).sessions,
    getSessionSummary: (sessionId) => buildLocalSessionSummary(sessionId, { ...dirOpt, nowMs, merges }),
    getReplay: (sessionId) => buildLocalReplay(sessionId, { ...dirOpt }),
    getVerify: (sessionId) => buildCliVerify({ ...dirOpt, sessionId, skipGit: true, nowMs }),
    ...createOwnerReadingAdapters({ ...dirOpt, merges }, nowMs, options.readCapacity),
    getScoreboard: (days) => buildCliScoreboard({ ...dirOpt, rangeDays: days, all: true, nowMs }),
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
  };
}

const CHAT_FLAGS: CommandFlagSpec = {
  boolean: new Set(["all", "deterministic"]),
  value: new Set(["days", "cwd"]),
};
const ASK_FLAGS: CommandFlagSpec = {
  boolean: new Set(["all", "deterministic", "json"]),
  value: new Set(["days", "cwd"]),
};

function parseChatWindowFlag(raw: string | boolean | undefined): ChatWindowDays | null {
  if (raw === undefined) return 7;
  if (typeof raw !== "string") return null;
  const n = Number.parseInt(raw, 10);
  return n === 1 || n === 7 || n === 30 || n === 90 ? n : null;
}

function formatCliChatResponse(res: ChatResponse): string {
  const lines: string[] = [res.message.content];
  if (res.fallbackNote) {
    lines.push(`  note: ${res.fallbackNote}`);
  }
  if (res.message.citations && res.message.citations.length > 0) {
    const chips = res.message.citations
      .map((c) => `${c.label}: ${c.value ?? "--"}`)
      .join(" | ");
    lines.push(`  stats: ${chips}`);
  }
  if (res.mode && res.mode !== "deterministic") {
    lines.push(`  mode: ${res.mode}`);
  }
  return lines.join("\n");
}

/** The project that the folder the command runs in counts in, or null for all of them. */
function projectOfCheckout(flags: Record<string, string | boolean>, directory: string): string | null {
  if (flags.all === true) return null;
  const repo = repoIdentityForReading(typeof flags.cwd === "string" ? flags.cwd : process.cwd());
  return repo?.repoId ? projectIdOf(readProjectMerges(directory), repo.repoId) : null;
}

export async function runCliAsk(
  questionParts: readonly string[],
  flags: Record<string, string | boolean>,
): Promise<number> {
  const unread = unreadArgument("ask", [], 0, flags, ASK_FLAGS);
  if (unread !== null) {
    console.error(`✘ ${unread}`);
    return 1;
  }
  const rangeDays = parseChatWindowFlag(flags.days);
  if (rangeDays === null) {
    console.error("✘ --days must be 1, 7, 30, or 90");
    return 1;
  }
  const question = questionParts.join(" ").trim();
  if (!question) {
    console.error('✘ usage: seorak ask "<question>" [--days 1|7|30|90] [--all] [--cwd DIR] [--deterministic] [--json]');
    return 1;
  }
  const directory = collectorDir();
  const repoId = projectOfCheckout(flags, directory);
  const nowMs = Date.now();
  const response = await answerLocalChat(
    {
      message: question,
      context: {
        surface: "terminal",
        rangeDays,
        ...(repoId === null ? {} : { repoId }),
        ...questionZone(directory),
      },
    },
    {
      directory,
      nowMs,
      allowModelSynthesis: flags.deterministic !== true,
      adapters: createCliChatAdapters({ directory, nowMs }),
    },
  );
  if (flags.json === true) {
    console.log(JSON.stringify(response, null, 2));
    return 0;
  }
  console.log(formatCliChatResponse(response));
  return 0;
}

export async function runCliChat(
  flags: Record<string, string | boolean>,
  words: readonly string[] = [],
): Promise<number> {
  const unread = unreadArgument("chat", words, 0, flags, CHAT_FLAGS);
  if (unread !== null) {
    console.error(`✘ ${unread}`);
    return 1;
  }
  const rangeDays = parseChatWindowFlag(flags.days);
  if (rangeDays === null) {
    console.error("✘ --days must be 1, 7, 30, or 90");
    return 1;
  }
  const directory = collectorDir();
  const repoId = projectOfCheckout(flags, directory);
  const history: ChatHistoryTurn[] = [];
  let conversationId: string | undefined;

  console.log("Seorak grounded stat chat (type 'exit' or Ctrl+D to quit, 'reset' to clear context).");
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    while (true) {
      let line: string;
      try {
        line = await rl.question("seorak> ");
      } catch {
        break;
      }
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (trimmed === "exit" || trimmed === "quit" || trimmed === ":q") break;
      if (trimmed === "reset" || trimmed === "clear") {
        history.length = 0;
        conversationId = undefined;
        console.log("Thread cleared.");
        continue;
      }
      // The prompt can stay open for days, so each question is answered as of its own time and zone.
      const nowMs = Date.now();
      const response = await answerLocalChat(
        {
          message: trimmed,
          ...(conversationId !== undefined ? { conversationId } : {}),
          history: history.slice(-8),
          context: {
            surface: "terminal",
            rangeDays,
            ...(repoId === null ? {} : { repoId }),
            ...questionZone(directory),
          },
        },
        {
          directory,
          nowMs,
          allowModelSynthesis: flags.deterministic !== true,
          adapters: createCliChatAdapters({ directory, nowMs }),
        },
      );
      conversationId = response.conversationId;
      history.push({ role: "user", content: trimmed });
      history.push({ role: "assistant", content: response.message.content });
      console.log("");
      console.log(formatCliChatResponse(response));
      console.log("");
    }
  } finally {
    rl.close();
  }
  return 0;
}
