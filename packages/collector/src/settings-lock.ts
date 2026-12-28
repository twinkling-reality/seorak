/**
 * settings-lock.ts: one save of a settings file at a time, over all processes.
 *
 * A save reads the file, changes a part of it and writes it whole. The dashboard of the
 * daemon and the one that `seorak local dashboard` serves can do that at the same
 * moment, and so can two `repo add` commands. The file then keeps the last change only.
 * Two of them can also spoil it, because they write it through one temporary file.
 * Readers take no lock.
 *
 * A process that is killed in the middle leaves the lock behind. The next save takes it
 * over. When the system has given the id of that process to another program, it does so once
 * `ps` shows that: not for a Node process, which may be a save that stands still.
 */
import { join } from "node:path";
import { EventLogLockTimeoutError, withEventLogLock } from "./event-log.ts";
import { collectorDir } from "./paths.ts";

const WAIT_MS = 2_000;

/** Another process held the lock for the whole wait, so this save changed nothing. */
export class SettingsBusyError extends Error {
  constructor(cause: EventLogLockTimeoutError) {
    super(
      "another save is not finished yet, so nothing was saved. Try again. " +
        `If no Seorak command is running and this stays, delete ${cause.lockPath}`,
      { cause },
    );
    this.name = "SettingsBusyError";
  }
}

export async function withSettingsLock<T>(
  save: () => T,
  directory: string = collectorDir(),
): Promise<T> {
  try {
    return await withEventLogLock(
      { directory, lock: join(directory, "settings.lock") },
      async () => save(),
      { waitMs: WAIT_MS },
    );
  } catch (error) {
    if (error instanceof EventLogLockTimeoutError) throw new SettingsBusyError(error);
    throw error;
  }
}
