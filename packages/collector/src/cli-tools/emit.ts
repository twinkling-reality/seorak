/**
 * `seorak emit` - validated event submission to loopback local ingest or
 * direct local SQLite/JSONL append when running offline.
 */
import { readFileSync } from "node:fs";
import {
  EVENT_BATCH_SCHEMA_VERSION,
  type SessionEvent,
} from "@seorak/types";
import { parseSessionEvent } from "@seorak/types/event-validation";
import { appendEvents, checkEmittable } from "../append.ts";
import { EmitAllowlistError } from "../emit.ts";
import { momentumEnabled } from "../git.ts";
import { DEFAULT_LOCAL_PLANE_PORT } from "../local-plane-defaults.ts";
import { collectorVersion } from "../package-layout.ts";
import { collectorDir, resolveEventLogPathContext } from "../paths.ts";
import { registerRepoFromCwd } from "../registry.ts";
import { EMIT_FLAGS, validateFlags } from "./shared.ts";


function parseRawEventInput(rawText: string): SessionEvent[] {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) {
    throw new Error("event input is empty");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // Support newline-delimited JSON event streams.
    const lines = trimmed
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    if (lines.length === 0) throw new Error("event input is invalid JSON");
    const items: SessionEvent[] = [];
    for (const line of lines) {
      let obj: unknown;
      try {
        obj = JSON.parse(line);
      } catch {
        throw new Error("event input is invalid JSON");
      }
      checkEmittable(obj as SessionEvent);
      items.push(obj as SessionEvent);
    }
    return items;
  }

  const candidates: unknown[] = Array.isArray(parsed)
    ? parsed
    : parsed !== null &&
        typeof parsed === "object" &&
        Array.isArray((parsed as { events?: unknown }).events)
      ? ((parsed as { events: unknown[] }).events)
      : [parsed];

  if (candidates.length === 0) {
    throw new Error("event batch contains zero events");
  }
  const validated: SessionEvent[] = [];
  for (const candidate of candidates) {
    checkEmittable(candidate as SessionEvent);
    validated.push(candidate as SessionEvent);
  }
  return validated;
}

function resolveLoopbackIngestUrl(explicitUrl: string | undefined): {
  url: string;
  explicit: boolean;
} {
  if (explicitUrl !== undefined) {
    let parsed: URL;
    try {
      parsed = new URL(explicitUrl);
    } catch {
      throw new Error("invalid --url: must be a valid loopback HTTP URL");
    }
    const isLoopback =
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "localhost" ||
        parsed.hostname === "[::1]");
    if (!isLoopback) {
      throw new Error(
        "refusing non-loopback --url: seorak emit only posts to loopback /v1/ingest",
      );
    }
    if (parsed.pathname === "/" || parsed.pathname === "") {
      parsed.pathname = "/v1/ingest";
    }
    return { url: parsed.toString(), explicit: true };
  }
  const rawPort = Number(process.env.SEORAK_LOCAL_PLANE_PORT);
  const port =
    Number.isSafeInteger(rawPort) && rawPort >= 1 && rawPort <= 65535
      ? rawPort
      : DEFAULT_LOCAL_PLANE_PORT;
  return { url: `http://127.0.0.1:${port}/v1/ingest`, explicit: false };
}

export async function cmdEmit(
  extraPositionals: string[],
  flags: Record<string, string | boolean>,
  options: { readStdin?: () => string } = {},
): Promise<number> {
  if (extraPositionals.length > 0) {
    console.error(`✘ unexpected emit argument: ${extraPositionals[0]}`);
    return 1;
  }
  const flagError = validateFlags(flags, EMIT_FLAGS, "emit");
  if (flagError) {
    console.error(`✘ ${flagError}`);
    return 1;
  }

  const sources = [
    flags.stdin === true ? "stdin" : null,
    typeof flags.file === "string" ? "file" : null,
    typeof flags.event === "string" ? "event" : null,
  ].filter((s): s is "stdin" | "file" | "event" => s !== null);

  if (sources.length !== 1) {
    console.error(
      "✘ specify exactly one event source: --stdin, --file <path>, or --event <json>",
    );
    return 1;
  }

  let rawText: string;
  try {
    if (sources[0] === "file") {
      rawText = readFileSync(flags.file as string, "utf8");
    } else if (sources[0] === "event") {
      rawText = flags.event as string;
    } else {
      rawText = options.readStdin ? options.readStdin() : readFileSync(0, "utf8");
    }
  } catch (error) {
    console.error(`✘ failed to read event input: ${(error as Error).message}`);
    return 1;
  }

  let events: SessionEvent[];
  try {
    events = parseRawEventInput(rawText);
  } catch (error) {
    const message =
      error instanceof EmitAllowlistError
        ? error.message
        : (error as Error).message;
    if (flags.json === true) {
      console.log(JSON.stringify({ ok: false, error: message }, null, 2));
    } else {
      console.error(`✘ event validation failed: ${message}`);
    }
    return 1;
  }

  if (typeof flags.cwd === "string" && flags.cwd.trim().length > 0) {
    if (momentumEnabled()) {
      registerRepoFromCwd(flags.cwd.trim(), new Date().toISOString(), {
        isStart: events.some((event) => event.kind === "session.start"),
      });
    }
  }

  const localOnly = flags.local === true;
  if (localOnly) {
    try {
      await appendEvents(events, resolveEventLogPathContext(collectorDir()));
      if (flags.json === true) {
        console.log(
          JSON.stringify(
            { ok: true, mode: "local", accepted: events.length },
            null,
            2,
          ),
        );
      } else {
        console.log(`✓ appended ${events.length} event(s) locally`);
      }
      return 0;
    } catch (error) {
      console.error(`✘ local append failed: ${(error as Error).message}`);
      return 1;
    }
  }

  let target: { url: string; explicit: boolean };
  try {
    target = resolveLoopbackIngestUrl(
      typeof flags.url === "string" ? flags.url : undefined,
    );
  } catch (error) {
    console.error(`✘ ${(error as Error).message}`);
    return 1;
  }

  const deviceId =
    typeof flags["device-id"] === "string" && flags["device-id"].length > 0
      ? flags["device-id"]
      : "cli-emit-device";
  const body = JSON.stringify({
    schemaVersion: EVENT_BATCH_SCHEMA_VERSION,
    collectorVersion: collectorVersion(),
    deviceId,
    events,
  });

  try {
    const response = await fetch(target.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal: AbortSignal.timeout(1_500),
    });
    if (response.ok) {
      if (flags.json === true) {
        console.log(
          JSON.stringify(
            {
              ok: true,
              mode: "http",
              accepted: events.length,
              url: target.url,
            },
            null,
            2,
          ),
        );
      } else {
        console.log(`✓ emitted ${events.length} event(s) to ${target.url}`);
      }
      return 0;
    }
    const status = response.status;
    if (flags.json === true) {
      console.log(
        JSON.stringify(
          { ok: false, error: `ingest returned HTTP ${status}`, status },
          null,
          2,
        ),
      );
    } else {
      console.error(`✘ ingest endpoint returned HTTP ${status}`);
    }
    return 1;
  } catch (error) {
    if (target.explicit) {
      if (flags.json === true) {
        console.log(
          JSON.stringify(
            { ok: false, error: (error as Error).message },
            null,
            2,
          ),
        );
      } else {
        console.error(
          `✘ could not reach ${target.url}: ${(error as Error).message}`,
        );
      }
      return 1;
    }
    // Daemon offline on default loopback port: append directly to local store.
    try {
      await appendEvents(events, resolveEventLogPathContext(collectorDir()));
      if (flags.json === true) {
        console.log(
          JSON.stringify(
            { ok: true, mode: "local-fallback", accepted: events.length },
            null,
            2,
          ),
        );
      } else {
        console.log(
          `✓ daemon offline; appended ${events.length} event(s) locally`,
        );
      }
      return 0;
    } catch (appendError) {
      console.error(
        `✘ local fallback append failed: ${(appendError as Error).message}`,
      );
      return 1;
    }
  }
}
