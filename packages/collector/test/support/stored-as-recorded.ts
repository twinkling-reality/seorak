import { openLocalHistory } from "../../src/local-store.ts";

/**
 * Dates the storing of each event at its own time, as while it was recorded. A test stores a
 * history of past weeks at once, and a transcript that is stored late does not prove that
 * there was a record when it was written.
 */
export function storedAsRecorded(directory: string): void {
  const database = openLocalHistory(directory);
  try {
    database.exec("UPDATE local_event SET captured_at = at");
  } finally {
    database.close();
  }
}
