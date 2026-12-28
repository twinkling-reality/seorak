/**
 * A home folder of its own for each test of a file, and the `seorak` command
 * run in it. A file that uses it replaces `launchd.ts` too (`vi.mock`), so no
 * command can stop a service of the machine that runs the tests. One that expects
 * `status` to pass replaces `platform()` of `node:os` as well, because on a Mac
 * `status` fails while the background service is not set up.
 */
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { run } from "../../src/cli.ts";

export function useCliHome() {
  let home = "";

  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "seorak-hook-settings-")));
    vi.stubEnv("HOME", home);
    for (const name of ["SEORAK_SETTINGS", "CLAUDE_CONFIG_DIR", "GEMINI_CLI_HOME", "CURSOR_CONFIG_DIR"]) {
      vi.stubEnv(name, undefined);
    }
    vi.stubEnv("SEORAK_DIR", join(home, ".seorak"));
    vi.stubEnv("SEORAK_CONTROL_DIR", join(home, "control"));
    // A worker thread would keep the real home directory, and the commands would
    // then edit the settings files in it.
    expect(homedir()).toBe(home);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(home, { recursive: true, force: true });
  });

  const at = (name: string) => join(home, name);
  const read = (name: string) => readFileSync(at(name), "utf8");
  const holdsOurs = (name: string) => read(name).includes("--seorak-hook-path=");

  function write(name: string, text: string): void {
    mkdirSync(dirname(at(name)), { recursive: true });
    writeFileSync(at(name), text);
  }

  async function seorak(...args: string[]): Promise<{ code: number; out: string; err: string }> {
    const out: string[] = [];
    const err: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((line = "") => void out.push(String(line)));
    const error = vi.spyOn(console, "error").mockImplementation((line = "") => void err.push(String(line)));
    try {
      return { code: await run(args), out: out.join("\n"), err: err.join("\n") };
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  }

  return { at, read, holdsOurs, write, seorak };
}
