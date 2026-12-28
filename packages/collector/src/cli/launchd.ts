import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  CODEX_EXTRA_DIRS_ENV,
  parseCodexExtraDirs,
} from "../codex-tailer.ts";
import { collectorExecutableDirectory } from "../package-layout.ts";
import { ACTIONS_LAUNCHD_LABEL, LAUNCHD_LABEL } from "../paths.ts";

/** Absolute path to the daemon entry owned by this source or package layout. */
export function daemonEntryPath(binDir: string = collectorExecutableDirectory()): string {
  return join(binDir, "daemon.mjs");
}

/** Absolute path to the CLI entry owned by this source or package layout. */
export function cliEntryPath(binDir: string = collectorExecutableDirectory()): string {
  return join(binDir, "seorak.mjs");
}

export interface PlistOptions {
  nodeBin: string;
  daemonPath: string;
  workerUrl?: string;
  stdoutPath: string;
  stderrPath: string;
  /** Canonical absolute collector state directory shared by CLI and daemon. */
  stateDir: string;
  /** SEORAK_CONTROL_DIR of the shell that ran setup. */
  controlDir?: string;
  label?: string;
  ingestKey?: string;
  readKey?: string;
  codexExtraDirs?: string;
  resourcesEnabled?: boolean;
}

export function resolveInitCodexExtraDirs(
  env: NodeJS.ProcessEnv,
  baked: string | null,
): { value: string | undefined; rejected: string[] } {
  const raw = env[CODEX_EXTRA_DIRS_ENV] ?? baked ?? "";
  const { entries, rejected } = parseCodexExtraDirs(raw);
  return { value: entries.length > 0 ? entries.join(":") : undefined, rejected };
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * The daemon keeps its lease in the lifecycle directory and looks there for a
 * purge, so it has to be the one that the commands of this user look in.
 */
function controlDirEntry(controlDir: string | undefined): string {
  return controlDir === undefined
    ? ""
    : `
		<key>SEORAK_CONTROL_DIR</key>
		<string>${xmlEscape(controlDir)}</string>`;
}

export function buildLaunchAgentPlist(opts: PlistOptions): string {
  const label = opts.label ?? LAUNCHD_LABEL;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${xmlEscape(label)}</string>
	<key>ProgramArguments</key>
	<array>
		<string>${xmlEscape(opts.nodeBin)}</string>
		<string>${xmlEscape(opts.daemonPath)}</string>
	</array>
	<key>EnvironmentVariables</key>
	<dict>${
    opts.workerUrl
      ? `
		<key>SEORAK_WORKER_URL</key>
		<string>${xmlEscape(opts.workerUrl)}</string>`
      : ""
  }${
    opts.ingestKey
      ? `
		<key>SEORAK_INGEST_KEY</key>
		<string>${xmlEscape(opts.ingestKey)}</string>`
      : ""
  }${
    opts.readKey !== undefined
      ? `
		<key>SEORAK_READ_KEY</key>
		<string>${xmlEscape(opts.readKey)}</string>`
      : ""
  }
		<key>SEORAK_DIR</key>
		<string>${xmlEscape(opts.stateDir)}</string>${controlDirEntry(opts.controlDir)}${
    opts.codexExtraDirs
      ? `
		<key>${CODEX_EXTRA_DIRS_ENV}</key>
		<string>${xmlEscape(opts.codexExtraDirs)}</string>`
      : ""
  }${
    opts.resourcesEnabled
      ? `
		<key>SEORAK_RESOURCES</key>
		<string>1</string>`
      : ""
  }
	</dict>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<true/>
	<key>StandardOutPath</key>
	<string>${xmlEscape(opts.stdoutPath)}</string>
	<key>StandardErrorPath</key>
	<string>${xmlEscape(opts.stderrPath)}</string>
</dict>
</plist>
`;
}

export interface ActionsPlistOptions {
  nodeBin: string;
  cliPath: string;
  watchPath: string;
  stdoutPath: string;
  stderrPath: string;
  stateDir: string;
  /** As in PlistOptions. */
  controlDir?: string;
  label?: string;
}

export function buildActionsLaunchAgentPlist(opts: ActionsPlistOptions): string {
  const label = opts.label ?? ACTIONS_LAUNCHD_LABEL;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${xmlEscape(label)}</string>
	<key>ProgramArguments</key>
	<array>
		<string>${xmlEscape(opts.nodeBin)}</string>
		<string>${xmlEscape(opts.cliPath)}</string>
		<string>reclaim</string>
		<string>run</string>
	</array>
	<key>EnvironmentVariables</key>
	<dict>
		<key>SEORAK_DIR</key>
		<string>${xmlEscape(opts.stateDir)}</string>${controlDirEntry(opts.controlDir)}
	</dict>
	<key>WatchPaths</key>
	<array>
		<string>${xmlEscape(opts.watchPath)}</string>
	</array>
	<key>StandardOutPath</key>
	<string>${xmlEscape(opts.stdoutPath)}</string>
	<key>StandardErrorPath</key>
	<string>${xmlEscape(opts.stderrPath)}</string>
</dict>
</plist>
`;
}

export function assertRealDirectory(path: string): void {
  const stats = lstatSync(path);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`${path} is not a real directory`);
  }
}

export function assertAbsentOrRegularFile(path: string): void {
  try {
    const stats = lstatSync(path);
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new Error(`${path} is not a regular file`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

export function writeFileNoFollow(path: string, content: string): void {
  const fd = openSync(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    0o644,
  );
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) throw new Error(`${path} is not a regular file`);
    writeFileSync(fd, content, "utf8");
  } finally {
    closeSync(fd);
  }
}
