import { readFileSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename } from "node:path";
import {
  SETTINGS_FAMILIES,
  UNKNOWN_TIME_ZONE,
  coerceCalendarSettings,
  coerceCaptureSettings,
  coerceLiveActivitySettings,
  coerceNotificationSettings,
  coerceProjectArchive,
  coerceProjectMerges,
  coerceProjectThemes,
  foldMergedProjectSettings,
  projectsEditedBy,
  type ProjectMerges,
  type SettingsDocument,
  type SettingsFamily,
} from "@seorak/types";
import { captureSettingsIn } from "../capture-settings.ts";
import { zoneNamed } from "../day-calendar.ts";
import { readTextIfExists } from "../fs-utils.ts";
import { isPlainObject } from "../json-guards.ts";
import { captureSettingsPath, collectorDir, localChatConfigPath, localSettingsPath } from "../paths.ts";
import type { PlaneBinding } from "../plane-binding.ts";
import { SettingsBusyError, withSettingsLock } from "../settings-lock.ts";
import { readBody, sendJson } from "./http.ts";

type Coercer = (raw: unknown) => unknown;

export const FAMILY_COERCERS: Record<SettingsFamily, Coercer> = {
  capture: coerceCaptureSettings,
  notifications: coerceNotificationSettings,
  liveActivity: coerceLiveActivitySettings,
  projectThemes: coerceProjectThemes,
  projectMerges: coerceProjectMerges,
  projectArchive: coerceProjectArchive,
  calendar: coerceCalendarSettings,
};

export function readJsonFile(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

const WHY_NOT_REPLACEABLE = {
  unreadable: "cannot be read right now, so nothing was saved",
  damaged: "is damaged, so nothing was saved. Repair it, or delete it to start again with the defaults",
};

/** A settings file is there and does not tell what it holds, so it must not be replaced. */
export class SettingsNotReplaceableError extends Error {
  readonly path: string;
  readonly state: keyof typeof WHY_NOT_REPLACEABLE;
  constructor(path: string, state: keyof typeof WHY_NOT_REPLACEABLE, cause: unknown) {
    super(`${basename(path)} ${WHY_NOT_REPLACEABLE[state]}`, { cause });
    this.path = path;
    this.state = state;
  }
}

/** The settings stored at `path`, for a writer that is about to replace the file. Empty when
 *  there is no file. Throws when the file cannot be read or is damaged: the save would
 *  put back the defaults of every setting that it does not name. */
export function readStoredFamilies(path: string): Record<string, unknown> {
  let text: string | null;
  try {
    text = readTextIfExists(path);
  } catch (error) {
    throw new SettingsNotReplaceableError(path, "unreadable", error);
  }
  try {
    const stored: unknown = JSON.parse(text ?? "{}");
    if (isPlainObject(stored)) return stored;
    throw new Error("it holds no settings");
  } catch (error) {
    throw new SettingsNotReplaceableError(path, "damaged", error);
  }
}

export interface UnusableSettingsFile {
  path: string;
  state: "unreadable" | "damaged";
}

/** The settings files that no save replaces, because they do not tell what they hold. */
export function unusableSettingsFiles(directory?: string): UnusableSettingsFile[] {
  const found: UnusableSettingsFile[] = [];
  for (const path of [
    captureSettingsPath(directory),
    localSettingsPath(directory),
    localChatConfigPath(directory),
  ]) {
    try {
      readStoredFamilies(path);
    } catch (error) {
      if (!(error instanceof SettingsNotReplaceableError)) throw error;
      found.push({ path, state: error.state });
    }
  }
  return found;
}

export function deepMerge(base: unknown, patch: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(patch)) return patch;
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete merged[key];
      continue;
    }
    merged[key] = deepMerge(base[key], value);
  }
  return merged;
}

export function readLocalSettings(directory?: string): SettingsDocument {
  const stored = readJsonFile(localSettingsPath(directory));
  const record =
    typeof stored === "object" && stored !== null && !Array.isArray(stored)
      ? (stored as Record<string, unknown>)
      : {};
  const document = {} as Record<SettingsFamily, unknown>;
  for (const family of SETTINGS_FAMILIES) {
    document[family] =
      family === "capture" ? captureSettingsIn(directory) : FAMILY_COERCERS[family](record[family]);
  }
  return document as SettingsDocument;
}

/** The settings as GET and PUT /settings answer them: one override for a merged project. */
export function shownLocalSettings(directory?: string): SettingsDocument {
  const settings = readLocalSettings(directory);
  const merges = coerceProjectMerges(settings.projectMerges);
  return {
    ...settings,
    notifications: foldMergedProjectSettings(
      coerceNotificationSettings(settings.notifications),
      merges,
    ),
    liveActivity: foldMergedProjectSettings(
      coerceLiveActivitySettings(settings.liveActivity),
      merges,
    ),
  };
}

/** The stored families that a save of `patch` starts from. A project that it names takes
 *  over the overrides of the ids that are merged into it. */
export function settingsToEdit(
  record: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const merges = coerceProjectMerges(record.projectMerges);
  const base = { ...record };
  if (Object.hasOwn(patch, "notifications")) {
    base.notifications = foldMergedProjectSettings(
      coerceNotificationSettings(record.notifications),
      merges,
      projectsEditedBy(patch.notifications),
    );
  }
  if (Object.hasOwn(patch, "liveActivity")) {
    base.liveActivity = foldMergedProjectSettings(
      coerceLiveActivitySettings(record.liveActivity),
      merges,
      projectsEditedBy(patch.liveActivity),
    );
  }
  return base;
}

/** The merges that every read showing projects folds by; none where the file does not tell. */
export function readProjectMerges(directory?: string): ProjectMerges {
  const stored = readJsonFile(localSettingsPath(directory));
  return coerceProjectMerges(isPlainObject(stored) ? stored.projectMerges : undefined);
}

export async function handleSettingsPut(
  binding: PlaneBinding,
  req: IncomingMessage,
  res: ServerResponse,
  directory: string | undefined,
  writeSettings: (patch: Record<string, unknown>, dir?: string) => SettingsDocument,
): Promise<void> {
  const body = await readBody(req);
  if (body === null) {
    sendJson(binding, res, 413, { error: "settings payload too large" });
    return;
  }
  let patch: unknown;
  try {
    patch = JSON.parse(body);
  } catch {
    patch = undefined;
  }
  if (!isPlainObject(patch)) {
    sendJson(binding, res, 400, { error: "settings payload must be an object" });
    return;
  }
  // A choice that could not be kept is refused, or it would read as "follow the device".
  const { calendar } = patch;
  const zone = isPlainObject(calendar) ? calendar.timeZone : undefined;
  const isMisshapen = calendar !== undefined && !isPlainObject(calendar);
  if (isMisshapen || (zone != null && (typeof zone !== "string" || zoneNamed(zone) === null))) {
    sendJson(binding, res, 400, { error: UNKNOWN_TIME_ZONE });
    return;
  }
  let saved: SettingsDocument;
  try {
    // The lock would make a folder that a purge has taken away.
    statSync(directory ?? collectorDir());
    const change = patch;
    saved = await withSettingsLock(() => writeSettings(change, directory), directory);
  } catch (error) {
    if (error instanceof SettingsBusyError) {
      sendJson(binding, res, 503, { error: error.message });
      return;
    }
    if (!(error instanceof SettingsNotReplaceableError)) throw error;
    console.error(`[seorak/collector] ${error.message} (${error.path}: ${String(error.cause)})`);
    sendJson(binding, res, 503, { error: error.message });
    return;
  }
  sendJson(binding, res, 200, saved);
}
