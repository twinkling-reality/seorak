/**
 * Two transcripts that real Codex programs wrote, read by the tailer from end to end.
 *
 * Paths, prose and tool catalogues were taken out of them, so the lengths of their rows are
 * not those of the originals. Every command, patch, result row and token count is as Codex
 * wrote it.
 */
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SessionEvent, ToolCallEvent } from "@seorak/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sweepCodexRollouts, unknownCodexItems } from "../src/codex-tailer.ts";

const SAMPLES = fileURLToPath(new URL("./fixtures/codex-rollouts/", import.meta.url));

/** One command or patch to a row (0.148.0), and the same work inside `exec` scripts (0.180.0). */
const DIRECT = "rollout-2026-12-24T05-28-17-01a2a685-826b-7601-b2e8-92d3dd7997ba.jsonl";
const SCRIPTED = "rollout-2026-12-24T05-28-33-01a2a685-c065-7b00-aa75-b2c8a4f7f8dc.jsonl";

const BEGAN = Date.parse("2026-12-24T05:28:33.000Z");

let sandbox: string;

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "seorak-samples-"));
  vi.stubEnv("SEORAK_DIR", sandbox);
  vi.stubEnv("SEORAK_CODEX_DIR", join(sandbox, "codex"));
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(sandbox, { recursive: true, force: true });
});

async function capture(sample: string): Promise<{ raw: string; events: SessionEvent[] }> {
  const day = join(sandbox, "codex", "2026", "12", "24");
  mkdirSync(day, { recursive: true });
  copyFileSync(join(SAMPLES, sample), join(day, basename(sample)));
  return finish();
}

async function finish(): Promise<{ raw: string; events: SessionEvent[] }> {
  await sweepCodexRollouts("2026-12-24T05:30:00.000Z");
  await sweepCodexRollouts("2026-12-24T05:30:05.000Z");
  const raw = readFileSync(join(sandbox, "events.jsonl"), "utf8");
  return { raw, events: raw.trim().split("\n").map((row) => JSON.parse(row) as SessionEvent) };
}

/** What each call says of itself, in the order it was stored. */
const outcomes = (events: SessionEvent[]) =>
  events
    .filter((event): event is ToolCallEvent => event.kind === "tool.call")
    .map((call) => [
      call.toolName,
      call.errored === undefined ? "unknown" : call.errored ? "failed" : "done",
      ...(call.verificationKind !== undefined ? [call.verificationKind] : []),
      ...(call.fileId !== undefined ? ["file"] : []),
    ]);

describe("a transcript that Codex wrote", () => {
  it("0.148.0: every command and patch is one call with its result", async () => {
    const { events } = await capture(DIRECT);
    expect(events.filter((event) => event.kind === "session.prompt")).toHaveLength(1);
    expect(outcomes(events)).toEqual([
      ["ApplyPatch", "done", "file"],
      ["ApplyPatch", "failed"],
      ["ApplyPatch", "done", "file"], // one patch of two files
      ["ApplyPatch", "done", "file"],
      ["ApplyPatch", "failed"],
      ["ApplyPatch", "failed"],
      ["ApplyPatch", "failed"],
      ["ApplyPatch", "failed"],
      ["Shell", "done"],
      ["Shell", "failed"],
      ["Shell", "failed"], // `npm test` ended with 254: no package.json, so no test ran
      ["Shell", "failed"],
      ["Shell", "failed"],
      ["Shell", "failed"],
      ["Shell", "done"],
      ["ApplyPatch", "done", "file"],
      ["Shell", "failed"],
      ["Shell", "failed"],
      ["Shell", "unknown"],
    ]);
  });

  it("0.180.0: the commands and patches of a script are the calls", async () => {
    const { events } = await capture(SCRIPTED);
    expect(events.filter((event) => event.kind === "session.prompt")).toHaveLength(1);
    expect(outcomes(events)).toEqual([
      ["Shell", "failed"], // `npm test` ended with 254: no package.json, so no test ran
      ["Shell", "done"],
      ["Shell", "failed"],
      ["ApplyPatch", "done", "file"],
      ["other", "unknown"], // a patch whose text did not match leaves no row of its own
      ["Shell", "failed"],
      ["other", "unknown"],
      ["other", "unknown"],
      ["ApplyPatch", "failed"],
      ["Shell", "failed"],
    ]);
  });

  it.each([
    [DIRECT, { inputTokens: 17_100, outputTokens: 180 }],
    [SCRIPTED, { inputTokens: 5_500, outputTokens: 100 }],
  ])("the last running total is what the program added up itself (%s)", async (sample, total) => {
    const { events } = await capture(sample);
    const totals = events.filter((event) => event.kind === "session.tokens");
    const sum = (field: "inputTokens" | "outputTokens" | "cacheReadTokens") =>
      totals.at(-1)!.models.reduce((all, model) => all + model[field], 0);
    expect(sum("inputTokens") + sum("cacheReadTokens")).toBe(total.inputTokens);
    expect(sum("outputTokens")).toBe(total.outputTokens);
    for (const call of events) {
      if (call.kind === "tool.call") expect(call.inputTokens + call.outputTokens).toBe(0);
    }
  });

  it("an item of a kind nobody knows is counted, and a name that is no plain word is not kept", async () => {
    await capture(DIRECT);
    expect(unknownCodexItems()).toEqual({});
    const item = (type: unknown) =>
      `${JSON.stringify({ timestamp: "2026-12-24T05:31:00.000Z", type: "event_msg", payload: { type: "item_completed", item: { type, id: "x" } } })}\n`;
    appendFileSync(
      join(sandbox, "codex", "2026", "12", "24", DIRECT),
      item("TimeTravel") + item("TimeTravel") + item("constructor") + item("PLANTED /secret/path") + item("Reasoning"),
    );
    await sweepCodexRollouts("2026-12-24T05:31:05.000Z");
    await sweepCodexRollouts("2026-12-24T05:31:10.000Z");
    expect(unknownCodexItems()).toEqual({ TimeTravel: 2, constructor: 1, unnamed: 1 });
    expect(readFileSync(join(sandbox, "codex-tail.json"), "utf8")).not.toContain("PLANTED");
  });

  it("comes to the same when every row is a tick of its own, read back from the saved state", async () => {
    const row = (second: number, type: string, payload: object) =>
      JSON.stringify({ timestamp: new Date(BEGAN + second * 1000).toISOString(), type, payload });
    const item = (second: number, value: object, extra = {}) =>
      row(second, "event_msg", { type: "item_completed", item: value, ...extra });
    const command = (second: number, id: string, cmd: string, exit_code: number, began: number) =>
      item(second, { type: "CommandExecution", id, command: ["/bin/bash", "-lc", cmd], exit_code }, { started_at_ms: BEGAN + began * 1000 });
    const changes = { "a.ts": { type: "add", content: "a" } };
    const meta = row(0, "session_meta", { id: "01a2a685-c065-7b00-aa75-b2c8a4f7f8dc", cwd: "/work", cli_version: "0.180.0" });
    const crafted = [
      [
        meta,
        // A command that was killed after its result row had come.
        item(1, { type: "UserMessage", id: "u" }),
        row(2, "response_item", { type: "function_call", name: "exec_command", call_id: "c", arguments: '{"cmd":"npm test"}' }),
        row(3, "response_item", { type: "function_call_output", call_id: "c", output: "Process running with session ID 7\nOutput:\n" }),
        command(4, "c", "npm test", 137, 2),
        item(5, { type: "Unheard", id: "x" }),
        row(6, "event_msg", { type: "user_message", message: "go" }),
      ],
      [
        meta,
        // A check that began before an edit and ended after it.
        item(8, { type: "FileChange", id: "exec-1", status: "completed", changes }),
        command(9, "exec-2", "npm test", 0, 7),
      ],
    ].map((rows) => `${rows.join("\n")}\n`);
    const samples = [DIRECT, SCRIPTED].map((sample) => readFileSync(join(SAMPLES, sample), "utf8"));

    for (const text of [...samples, ...crafted]) {
      const read = async (chunks: string[]) => {
        rmSync(sandbox, { recursive: true });
        const day = join(sandbox, "codex", "2026", "12", "24");
        mkdirSync(day, { recursive: true });
        for (const chunk of chunks) {
          appendFileSync(join(day, SCRIPTED), chunk);
          await sweepCodexRollouts("2026-12-24T05:29:59.000Z");
        }
        const { events } = await finish();
        const { files } = JSON.parse(readFileSync(join(sandbox, "codex-tail.json"), "utf8")) as { files: object };
        // The totals of tokens are told once a tick, and only the last one counts.
        return { events: events.filter((event) => event.kind !== "session.tokens"), files };
      };
      expect(await read(text.match(/.*\n/g)!)).toEqual(await read([text]));
    }
  });

  it.each([DIRECT, SCRIPTED])("nothing that was typed, run or printed is stored (%s)", async (sample) => {
    const { raw } = await capture(sample);
    const text = readFileSync(join(SAMPLES, sample), "utf8");
    for (const planted of ["PLANTED", "/work/sample", "a.txt", "npm test", "outside-x", "echo ", "TWO", "Begin Patch"]) {
      expect(text).toContain(planted);
      expect(raw).not.toContain(planted);
    }
  });
});
