/**
 * node-path.ts: the path under which hooks and the LaunchAgents start Node.
 *
 * `process.execPath` is the real file, and a version manager keeps that in a
 * folder named after the version. `brew upgrade node` deletes the folder, and
 * every hook bound to it stops. A link such as /opt/homebrew/bin/node stays.
 */
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, sep } from "node:path";

export interface NodePathOptions {
  execPath?: string;
  path?: string;
  /** Folders that something else empties: temporary ones, and one shell's own. */
  shortLived?: readonly string[];
}

function realpath(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/** The oldest Node that runs the hooks, as `engines` in package.json says. */
export const MIN_NODE = [22, 18] as const;

/**
 * The version of the Node behind `path` when it is too old for the hooks. A link
 * that a version manager moves can come to lead to one. The version is read from
 * the folder name the managers give it, so null also means that none is there.
 */
export function olderNodeThanNeeded(path: string): string | null {
  const version = /[/\\](?:node-)?v?(\d+)\.(\d+)\.\d+(?=[-/\\])/.exec(realpath(path) ?? "");
  if (version === null) return null;
  const [major, minor] = [Number(version[1]), Number(version[2])];
  const enough = major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1]);
  return enough ? null : `${major}.${minor}`;
}

/** Links that Homebrew and fnm keep to a versioned Node, also when they are not on PATH. */
function managerLinks(execPath: string): string[] {
  const brew = /^(.*)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/.exec(execPath);
  if (brew) return [`${brew[1]}/opt/${brew[2]}/bin/node`];
  const fnm = /^(.*)\/node-versions\/[^/]+\/installation\/bin\/node$/.exec(execPath);
  return fnm ? [`${fnm[1]}/aliases/default/bin/node`] : [];
}

/**
 * A path to the Node that runs this process and that outlives an upgrade of it,
 * where the machine has one. `process.execPath` itself where it has none.
 */
export function durableNodePath(options: NodePathOptions = {}): string {
  const execPath = options.execPath ?? process.execPath;
  if (process.platform === "win32") return execPath;
  const real = realpath(execPath);
  // Only a folder named after a version goes away with it.
  if (real === null || !/\/(?:[\w@]+-)?v?\d+(?:\.\d+)*(?:-[\w-]+)?\//.test(real)) return execPath;
  const shortLived = (
    options.shortLived ?? [
      tmpdir(),
      "/tmp",
      "/private/tmp",
      "/var/folders",
      "/private/var/folders",
      "/run/user",
      ...(process.env.XDG_RUNTIME_DIR ? [process.env.XDG_RUNTIME_DIR] : []),
    ]
  ).map((folder) => folder.replace(/\/+$/, "") + sep);
  const lasts = (path: string) =>
    !shortLived.some((folder) => path.startsWith(folder)) &&
    // fnm makes one folder for each shell, and npm puts a project's own first.
    !path.split(sep).some((part) => ["fnm_multishells", "_npx", "node_modules"].includes(part));
  const onPath = (options.path ?? process.env.PATH ?? "")
    .split(delimiter)
    .filter((folder) => isAbsolute(folder))
    .map((folder) => join(folder, basename(execPath)));
  return (
    [...onPath, ...managerLinks(execPath)].find(
      (path) => path !== execPath && lasts(path) && realpath(path) === real,
    ) ?? execPath
  );
}
