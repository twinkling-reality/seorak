import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** The id of the checkout with this git folder. Throws where there is none. */
export function checkoutId(gitDir: string): string {
  const { ino, birthtimeMs } = statSync(gitDir);
  return `${ino}-${Math.trunc(birthtimeMs)}`;
}

/** The checkout that holds `cwd`, found without git, or null where there is none. Throws where a
 *  folder on the way cannot be read. */
export function checkoutAbove(cwd: string): { id: string; path: string } | null {
  for (let path = realpathSync(cwd); ; path = dirname(path)) {
    const found = join(path, ".git");
    if (existsSync(found)) {
      if (statSync(found).isDirectory()) return { id: checkoutId(found), path };
      // A linked worktree has a file there, which names its own git folder.
      const gitDir = resolve(path, readFileSync(found, "utf8").replace(/^gitdir: /, "").trimEnd());
      return { id: checkoutId(gitDir), path };
    }
    if (path === dirname(path)) return null;
  }
}
