/**
 * How a shell command of Gemini CLI ended, read from the `tool_response` of AfterTool.
 *
 * The response has no field for it, and `error` stays unset for a command that failed.
 * The exit code stands only in lines that the CLI writes below the output, for the model:
 *
 *   Output: 1 failed            0.27.0 and later. `Exit Code` only when it is not 0,
 *   Exit Code: 1                `Signal` when a signal ended the shell. 0.49.0 and later
 *   Process Group PGID: 4242    put `<untrusted_context>` around the whole.
 *
 *   Command: npm test           0.26.0 and earlier: every line, always. A signal reads
 *   ...                         `Exit Code: 0` and `Signal: 9`.
 *
 * PRIVACY: the text is read in memory, from its end, for these lines and nothing else.
 */
import { isPlainObject } from "../json-guards.ts";
import type { CanonicalInput } from "./types.ts";

const WRAPPER = /^<untrusted_context(?: source="[\w-]*")?>\n([\s\S]*)\n<\/untrusted_context>$/;
/** Added by a hook that changed the command, after the shell tool wrote its lines. */
const CHANGED_INPUT = /\n\n\[System\] Tool input parameters [^\n]* by a hook before execution\.$/;
const PROCESS_LINES = /(?:\nBackground PIDs: \d+(?:, \d+)*)?\nProcess Group PGID: \d+$/;
const END_LINES = new RegExp(
  `(?:\\nExit Code: (-?\\d+))?(?:\\nSignal: (\\d+))?${PROCESS_LINES.source}`,
);
const OLD_END_LINES =
  /\nExit Code: (-?\d+|\(none\))\nSignal: (\d+|\(none\))\nBackground PIDs: (?:\(none\)|\d+(?:, \d+)*)\nProcess Group PGID: (?:\d+|\(none\))$/;
const IN_BACKGROUND = /^Command (?:moved to background|is running in background)/;
/** Refused or cancelled before a process existed. */
const NEVER_STARTED =
  /^(?:Command injection detected|Command was cancelled by user before it could start)/;

export type ShellEnd = Pick<CanonicalInput, "commandEnd" | "errored">;

export function geminiShellEnd(response: Record<string, unknown> | undefined): ShellEnd {
  // Set only when no process ran as asked: it could not start, or the sandbox refused it.
  if (response?.error) return { commandEnd: "not-run", errored: true };
  const text = textOf(response?.llmContent)?.replace(CHANGED_INPUT, "");
  if (text === undefined) return { commandEnd: "unknown" };
  const body = WRAPPER.exec(text)?.[1] ?? text;
  if (IN_BACKGROUND.test(body)) return { commandEnd: "unknown", errored: false };
  if (NEVER_STARTED.test(body)) return { commandEnd: "not-run" };
  const code = body.startsWith("Command: ")
    ? codeOf(OLD_END_LINES.exec(body))
    : body.startsWith("Output: ")
      ? codeOf(END_LINES.exec(body), () => isOutputAlone(body, response?.returnDisplay))
      : undefined;
  return code === undefined
    ? { commandEnd: "unknown" }
    : { commandEnd: code, errored: code !== 0 };
}

/** A signal becomes the exit code a shell gives for it, 128 and its number. */
function codeOf(
  lines: RegExpExecArray | null,
  areOutput: () => boolean = () => false,
): number | undefined {
  if (lines === null) return undefined;
  if ((lines[1] !== undefined || lines[2] !== undefined) && areOutput()) return 0;
  const signal = Number(lines[2]);
  if (signal > 0) return 128 + signal;
  return lines[1] === "(none)" ? undefined : Number(lines[1] ?? 0);
}

/**
 * Whether the last lines above the process lines are output of a command that passed:
 * a log that ends in `Exit Code: 1`. `returnDisplay` has the output alone, as text or as
 * padded rows of a terminal, so the two are equal only when the CLI added nothing.
 */
function isOutputAlone(body: string, display: unknown): boolean {
  const shown = Array.isArray(display)
    ? display.map((row) => textOf(row) ?? "").join("\n")
    : display;
  if (typeof shown !== "string" || shown === "") return false;
  return bare(shown) === bare(body.slice("Output: ".length).replace(PROCESS_LINES, ""));
}

function bare(text: string): string {
  return text.replaceAll("&lt;/untrusted_context&gt;", "</untrusted_context>").replace(/\s+/g, "");
}

function textOf(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  return content
    .map((part) => (isPlainObject(part) && typeof part.text === "string" ? part.text : ""))
    .join("");
}
