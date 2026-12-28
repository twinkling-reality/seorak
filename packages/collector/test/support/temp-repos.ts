/**
 * Real repositories in a temporary folder, and a script that answers in git's place.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const PATH = process.env.PATH ?? "";

/** In every command that asks git for the diff of a run: as a whole, and where the
 *  configuration of the machine has a filter such as Git LFS, of the index and as text. */
export const DIFF = "--dst-prefix=b/ -U0";

/** A repository named `name` with one commit, so its identity rests on a root commit. */
export function makeRepo(root: string, name: string): string {
  const repo = join(root, name);
  mkdirSync(repo);
  const git = (...args: string[]): void => {
    execFileSync("git", args, { cwd: repo, stdio: "ignore" });
  };
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@t.t");
  git("config", "user.name", "t");
  git("config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "a.txt"), `${name}\n`);
  git("add", "-A");
  git("commit", "-q", "-m", name);
  return repo;
}

/**
 * Put a shell script named `git` in front of the real one for the rest of the test. In
 * the script, `real_git "$@"` is the real git. Restore PATH with `restoreGit`.
 */
export function standInForGit(root: string, script: string): void {
  const folder = join(root, "bin");
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "git"),
    `#!/bin/sh\nreal_git() { PATH='${PATH}' git "$@"; }\n${script}\n`,
  );
  chmodSync(join(folder, "git"), 0o755);
  process.env.PATH = `${folder}:${PATH}`;
}

export function restoreGit(): void {
  process.env.PATH = PATH;
}

/**
 * Do `act` while git is asked for `command` for the `nth` time by `work`. Git goes on when
 * `act` is done, which only a thread that is free can do.
 */
export async function duringGit<T>(
  root: string,
  command: string,
  act: (stop: AbortController) => void,
  work: (signal: AbortSignal) => Promise<T>,
  nth = 1,
): Promise<T> {
  const [asked, answered, times] = [join(root, "asked"), join(root, "answered"), join(root, "times")];
  for (const file of [asked, answered, times]) rmSync(file, { force: true });
  standInForGit(
    root,
    `case "$*" in *"${command}"*) echo >> '${times}'; [ -e '${asked}' ] || [ $(wc -l < '${times}') -lt ${nth} ] || { : > '${asked}'; until [ -e '${answered}' ]; do sleep 0.01; done; };; esac\nreal_git "$@"`,
  );
  const stop = new AbortController();
  const acting = setInterval(() => {
    if (!existsSync(asked) || existsSync(answered)) return;
    act(stop);
    writeFileSync(answered, "");
  }, 5);
  try {
    const result = await work(stop.signal);
    if (!existsSync(answered)) throw new Error(`nobody was free while git was asked for ${command}`);
    return result;
  } finally {
    clearInterval(acting);
  }
}
