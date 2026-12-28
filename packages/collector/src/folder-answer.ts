/**
 * folder-answer.ts: whether a folder can be looked into at all. On a network drive that is away a
 * look never ends, and a synchronous one holds the whole daemon for as long.
 *
 * PRIVACY: folders are LOCAL ONLY.
 */
import { readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { collectorDir } from "./paths.ts";

/** How long a folder has to answer. A drive that was asleep takes some seconds, and then it is
 *  there for the next look. */
const ANSWER_MS = 2_000;

/** Each look that does not end keeps one of the four threads that Node has for files. No more
 *  than this many are at work at once, and one is left for the rest of the daemon. */
const THREADS_KEPT = 3;

/** What each look that has not ended says when it does, or once `ANSWER_MS` are over. */
const looks = new Map<string, Promise<boolean>>();
/** Those that said so. They are left alone until they end. */
const hanging = new Set<string>();
/** Who waits for a thread. One goes on when a look ends, and all once every thread hangs. */
const waiting: (() => void)[] = [];
/** Folders that answered in the last look, and whether they are on the disk that has the state
 *  of Seorak. When that hangs, nothing here goes on anyway. */
const answered = new Map<string, boolean>();

/** Whether `folder` answers, be it that there is nothing. When too many looks hang to begin
 *  another, one on the disk that answered before is taken to do so, and no other is. */
export async function folderAnswers(folder: string): Promise<boolean> {
  while (!looks.has(folder) && looks.size >= THREADS_KEPT) {
    if (hanging.size >= THREADS_KEPT) return answered.get(folder) === true;
    await new Promise<void>((resolve) => void waiting.push(resolve));
  }
  const begun = looks.get(folder);
  if (begun !== undefined) {
    if (looks.size < THREADS_KEPT) waiting.shift()?.();
    return await begun;
  }
  const look = lookInto(folder).then((isLocal) => {
    looks.delete(folder);
    hanging.delete(folder);
    answered.set(folder, isLocal);
    waiting.shift()?.();
    return true;
  });
  const said = withLimit(look).then((isThere) => {
    if (!isThere) {
      hanging.add(folder);
      answered.delete(folder);
      if (hanging.size >= THREADS_KEPT) for (const goOn of waiting.splice(0)) goOn();
    }
    return isThere;
  });
  looks.set(folder, said);
  return await said;
}

async function withLimit(look: Promise<boolean>): Promise<boolean> {
  const limit = new AbortController();
  const isThere = await Promise.race([look, late(limit.signal).catch(() => false)]);
  limit.abort();
  return isThere;
}

/** Waits in parts. While the daemon stands still no folder can say anything, and after that the
 *  part that is over comes before the answers. */
async function late(signal: AbortSignal): Promise<boolean> {
  for (let part = 0; part < 10; part += 1) await delay(ANSWER_MS / 10, null, { signal, ref: false });
  return false;
}

/** Look at a folder and at where git keeps what it has, which can be on another drive. Whether
 *  all of it is on the disk that has the state. */
async function lookInto(folder: string): Promise<boolean> {
  const devices = new Set<number>();
  const note = async (path: string): Promise<void> => void devices.add((await stat(path)).dev);
  try {
    await note(collectorDir());
    await note(folder);
    const entry = join(folder, ".git");
    const own = /^gitdir: (.*)$/m.exec(await readFile(entry, "utf8").catch(() => ""))?.[1];
    const store = own === undefined ? entry : resolve(folder, own);
    await note(store);
    const shared = await readFile(join(store, "commondir"), "utf8").catch(() => ".");
    await note(resolve(store, shared.trimEnd()));
    await readFile(join(store, "HEAD"));
    return devices.size === 1;
  } catch {
    return false;
  }
}

/** `folders`, apart from those that do not answer. */
export async function sortOutHanging(
  folders: Iterable<string>,
): Promise<{ there: string[]; away: string[] }> {
  const each = [...new Set(folders)];
  const answers = await Promise.all(each.map(folderAnswers));
  return { there: each.filter((_, n) => answers[n]), away: each.filter((_, n) => !answers[n]) };
}
