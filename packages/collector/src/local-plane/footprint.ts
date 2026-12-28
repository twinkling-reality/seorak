import type { ServerResponse } from "node:http";
import { buildCliPreflight, sampleForPreflight } from "../local-readings/cli-preflight.ts";
import {
  firstPartyCapacity,
  firstPartyFootprint,
  firstPartyLeaks,
  firstPartyResources,
  LocalResourceInputError,
} from "../local-resource-queries.ts";
import type { PlaneBinding } from "../plane-binding.ts";
import { ResourceQueryError } from "../resources/query.ts";
import { readSessionId, sendJson, sendUnavailable } from "./http.ts";
import { loadSessionVerify } from "./session-verify.ts";
import { readProjectMerges } from "./settings.ts";
import type { LocalPlaneOptions, ServedPlaneOptions } from "./types.ts";

export async function sendFootprintRead(
  binding: PlaneBinding,
  res: ServerResponse,
  path: string,
  url: URL,
  options: ServedPlaneOptions,
): Promise<void> {
  const queryOptions = {
    ...(options.directory === undefined ? {} : { directory: options.directory }),
    ...(options.integrationNow === undefined ? {} : { now: options.integrationNow() }),
    readCapacity: options.readCapacity,
  };
  let value: unknown;
  try {
    value =
      path === "/footprint"
        ? await firstPartyFootprint(url, queryOptions)
        : path === "/resources"
          ? firstPartyResources(url, queryOptions)
          : path === "/capacity"
            ? await firstPartyCapacity(url, queryOptions)
            : firstPartyLeaks(url, queryOptions);
  } catch (error) {
    if (error instanceof LocalResourceInputError) {
      sendJson(binding, res, 400, {
        error: error.code === "invalid_cursor" ? "invalid_cursor" : error.message,
      });
      return;
    }
    if (error instanceof ResourceQueryError) {
      sendJson(binding, res, 400, { error: error.message });
      return;
    }
    throw error;
  }
  if (value === null) {
    sendUnavailable(binding, res, path === "/capacity" ? "capacity" : "footprint");
    return;
  }
  sendJson(binding, res, 200, value);
}

export async function sendPreflightRead(
  binding: PlaneBinding,
  res: ServerResponse,
  url: URL,
  options: ServedPlaneOptions,
): Promise<void> {
  const rawRepoId = url.searchParams.get("repoId");
  const repoId = rawRepoId && rawRepoId.trim().length > 0 ? rawRepoId.trim() : null;
  const directory = options.directory === undefined ? {} : { directory: options.directory };
  const sampled = await sampleForPreflight(
    {
      ...directory,
      ...(options.integrationNow ? { nowMs: options.integrationNow().getTime() } : {}),
    },
    options.readMachinePosture,
  );
  sendJson(binding, res, 200, buildCliPreflight({
    ...directory,
    repoId,
    merges: readProjectMerges(options.directory),
    ...sampled,
  }));
}

export async function sendSessionVerifyRead(
  binding: PlaneBinding,
  res: ServerResponse,
  encodedSessionId: string,
  options: LocalPlaneOptions,
): Promise<void> {
  if (binding.mode !== "loopback") {
    sendJson(binding, res, 404, { error: "not found" });
    return;
  }
  const sessionId = readSessionId(binding, res, encodedSessionId);
  if (sessionId === null) return;
  const result = await loadSessionVerify(
    options.directory === undefined ? {} : { directory: options.directory },
    sessionId,
    () => options.integrationNow?.().getTime() ?? Date.now(),
  );
  if (result === null) {
    sendJson(binding, res, 404, { error: "not found" });
    return;
  }
  sendJson(binding, res, 200, result);
}
