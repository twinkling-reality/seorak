/**
 * program-path.ts: where the collector looks for a program it starts by name.
 *
 * An entry of PATH that is not absolute (`.`, `bin`, or an empty one) means a folder of
 * wherever the program starts. A hook starts in the repository of the session, and git is
 * started in the one it is asked about, so such an entry would run a program that the
 * repository holds under the name of `git` or `ps`.
 */
import { delimiter, isAbsolute } from "node:path";

/** The folders of the system's own tools. */
export const TOOL_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

/** The absolute folders of this process's PATH, in their order. */
export function absolutePathFolders(): string[] {
  return (process.env.PATH ?? "").split(delimiter).filter((folder) => isAbsolute(folder));
}

/** This process's PATH without the entries that are not absolute, or the system's folders when none is left. */
export function programPath(): string {
  return absolutePathFolders().join(delimiter) || TOOL_PATH;
}
