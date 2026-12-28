import { readFileSync } from "node:fs";

/**
 * readRawHookInput() — read + JSON-parse the hook's stdin into a raw object. This
 * is the ONLY tool-touching step outside the adapters, and it is tool-agnostic: it
 * just deserializes the bytes. The per-tool MEANING is assigned by an adapter's
 * parse() (see src/adapters/). Empty input and input that is not JSON are events
 * this process cannot read, so both throw, without the parser's own message
 * because that quotes the input.
 */
export function readRawHookInput(): unknown {
  const raw = readFileSync(0, "utf8");
  if (!raw.trim()) throw new Error("hook input is empty.");
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error("hook input is not JSON.");
  }
}
