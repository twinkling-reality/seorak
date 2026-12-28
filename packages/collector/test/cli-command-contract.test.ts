import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { ACCOUNTS_USAGE } from "../src/accounts-cli.ts";
import { run } from "../src/cli.ts";
import { runForegroundDaemon } from "../src/cli/lifecycle.ts";
import { INIT_FLAGS, OPEN_FLAGS, parseArgs, SESSION_FLAGS, START_FLAGS } from "../src/cli/args.ts";
import { HELP } from "../src/cli/help.ts";
import {
  claimCollectorState,
  resolveCollectorLifecyclePaths,
} from "../src/collector-lifecycle.ts";
import { ACTIONS_LAUNCHD_LABEL, LAUNCHD_LABEL } from "../src/paths.ts";
import type { ensureCollectorRuntime } from "../src/runtime-install.ts";

const runtime = vi.hoisted(() => ({ ensure: vi.fn<typeof ensureCollectorRuntime>() }));

vi.mock("../src/runtime-install.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime-install.ts")>()),
  ensureCollectorRuntime: runtime.ensure,
}));

beforeEach(() => {
  runtime.ensure.mockImplementation((stateDir: string) => ({
    version: "0.1.2",
    prefix: stateDir,
    packageRoot: new URL("..", import.meta.url).pathname,
    binDir: new URL("../bin", import.meta.url).pathname,
    installed: false,
    origin: "source",
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
  runtime.ensure.mockReset();
});

/** Each command in these synopses with its flags. `a|b` is a choice, `[a]` may be left out. */
function commandsIn(synopses: RegExpMatchArray[]): Map<string, Set<string>> {
  const commands = new Map<string, Set<string>>();
  for (const [, text = ""] of synopses) {
    const words = /^(?: \[?[a-z][a-z|-]*\]?(?!\S))*/.exec(text.replaceAll(" | ", "|"))?.[0] ?? "";
    const flags = text.match(/--[a-z][a-z-]*/g) ?? [];
    let names = ["seorak"];
    for (const word of words.split(" ").slice(1)) {
      const choices = word.replace(/[[\]]/g, "").split("|");
      const longer = names.flatMap((name) => choices.map((choice) => `${name} ${choice}`));
      names = word.startsWith("[") ? [...names, ...longer] : longer;
    }
    for (const name of names) {
      commands.set(name, new Set([...(commands.get(name) ?? []), ...flags]));
    }
  }
  return commands;
}

describe("CLI command contract", () => {
  it("runs the foreground daemon rather than stopping after module load", async () => {
    let calls = 0;
    await expect(
      runForegroundDaemon(async () => ({
        async runDaemon() {
          calls += 1;
        },
      })),
    ).resolves.toBe(0);
    expect(calls).toBe(1);
  });

  it("reports a foreground daemon startup failure", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      runForegroundDaemon(async () => ({
        async runDaemon() {
          throw new Error("port unavailable");
        },
      })),
    ).resolves.toBe(1);
    expect(error).toHaveBeenCalledWith(
      "✘ foreground collector stopped: port unavailable",
    );
  });

  it("sets up idempotently and keeps init as the same supported path", async () => {
    const sandbox = mkdtempSync(join(tmpdir(), "seorak-setup-command-"));
    const state = join(sandbox, "state");
    const control = join(sandbox, "control");
    const settings = join(sandbox, "settings.json");
    const previous = {
      home: process.env.HOME,
      dir: process.env.SEORAK_DIR,
      control: process.env.SEORAK_CONTROL_DIR,
      settings: process.env.SEORAK_SETTINGS,
    };
    process.env.HOME = sandbox;
    process.env.SEORAK_DIR = state;
    process.env.SEORAK_CONTROL_DIR = control;
    process.env.SEORAK_SETTINGS = settings;
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await expect(run(["setup", "--no-service"])).resolves.toBe(0);
      const firstSettings = readFileSync(settings, "utf8");
      expect(log.mock.calls.flat().join("\n")).toContain("seorak setup");
      expect(log.mock.calls.flat().join("\n")).toContain("✅ capturing");
      // The empty home has no Gemini CLI, Cursor or OpenCode, and setup bound nothing for them.
      expect(log.mock.calls.flat().join("\n")).not.toMatch(/capturing .*(?:Gemini CLI|Cursor|OpenCode)/);

      log.mockClear();
      await expect(run(["setup", "--no-service"])).resolves.toBe(0);
      expect(readFileSync(settings, "utf8")).toBe(firstSettings);
      expect(log.mock.calls.flat().join("\n")).toContain("hooks already registered");

      log.mockClear();
      await expect(run(["init", "--no-service"])).resolves.toBe(0);
      expect(readFileSync(settings, "utf8")).toBe(firstSettings);
      expect(log.mock.calls.flat().join("\n")).toContain("seorak setup");
    } finally {
      if (previous.home === undefined) delete process.env.HOME;
      else process.env.HOME = previous.home;
      if (previous.dir === undefined) delete process.env.SEORAK_DIR;
      else process.env.SEORAK_DIR = previous.dir;
      if (previous.control === undefined) delete process.env.SEORAK_CONTROL_DIR;
      else process.env.SEORAK_CONTROL_DIR = previous.control;
      if (previous.settings === undefined) delete process.env.SEORAK_SETTINGS;
      else process.env.SEORAK_SETTINGS = previous.settings;
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("claims a custom state directory before staging the npx runtime", async () => {
    const sandbox = mkdtempSync(join(tmpdir(), "seorak-setup-runtime-order-"));
    const state = join(sandbox, "custom-state");
    const control = join(sandbox, "control");
    const settings = join(sandbox, "settings.json");
    mkdirSync(state);
    const previous = {
      home: process.env.HOME,
      dir: process.env.SEORAK_DIR,
      control: process.env.SEORAK_CONTROL_DIR,
      settings: process.env.SEORAK_SETTINGS,
    };
    process.env.HOME = sandbox;
    process.env.SEORAK_DIR = state;
    process.env.SEORAK_CONTROL_DIR = control;
    process.env.SEORAK_SETTINGS = settings;
    runtime.ensure.mockImplementation(() => {
      expect(existsSync(join(state, ".seorak-state.json"))).toBe(true);
      return {
        version: "0.1.2",
        prefix: state,
        packageRoot: join(state, "package"),
        binDir: new URL("../bin", import.meta.url).pathname,
        installed: false,
        origin: "source",
      };
    });
    vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await expect(run(["setup", "--no-service"])).resolves.toBe(0);
      expect(runtime.ensure).toHaveBeenCalledTimes(1);
      expect(runtime.ensure.mock.calls[0]?.[0]).toMatch(/\/custom-state$/);
    } finally {
      if (previous.home === undefined) delete process.env.HOME;
      else process.env.HOME = previous.home;
      if (previous.dir === undefined) delete process.env.SEORAK_DIR;
      else process.env.SEORAK_DIR = previous.dir;
      if (previous.control === undefined) delete process.env.SEORAK_CONTROL_DIR;
      else process.env.SEORAK_CONTROL_DIR = previous.control;
      if (previous.settings === undefined) delete process.env.SEORAK_SETTINGS;
      else process.env.SEORAK_SETTINGS = previous.settings;
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("rejects the retired stats subcommand instead of preserving an alias", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    await expect(run(["stats"])).resolves.toBe(1);
    expect(error).toHaveBeenCalledWith("unknown command: stats\n");
    expect(log.mock.calls.flat().join("\n")).toContain("seorak [--once]");
  });

  it("rejects the retired doctor alias instead of preserving a compatibility path", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    await expect(run(["doctor"])).resolves.toBe(1);
    expect(error).toHaveBeenCalledWith("unknown command: doctor\n");
    expect(log.mock.calls.flat().join("\n")).toContain("seorak status");
  });

  it.each([[["--version"]], [["-v"]], [["--json", "-v"]]])("prints the version for %j", async (argv) => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    await expect(run(argv)).resolves.toBe(0);
    expect(log.mock.calls.flat().join("\n")).toMatch(/^seorak \d+\.\d+\.\d+/);
  });

  it("advertises only commands the current direct-SQLite CLI implements", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    await expect(run(["help"])).resolves.toBe(0);
    const output = log.mock.calls.flat().join("\n");
    expect(output).toContain("seorak open [--print]");
    expect(output).toContain("seorak fleet");
    expect(output).toContain("seorak preflight");
    expect(output).toContain("seorak verify");
    expect(output).not.toMatch(/\/(?:range|view|add|remove|layout)\b/);
    expect(output).toContain("uninstall --purge [--dry-run]");
  });

  it("finds every command and flag of the README's code blocks in `seorak help`", () => {
    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
    const blocks = [...readme.matchAll(/^```(?:bash|sh|shell|console)\n(.*?)^```/gms)];
    const printed = commandsIn(
      blocks.flatMap(([, block = ""]) => [
        ...block.matchAll(/^(?:[A-Z][A-Z0-9_]*=\S* )*(?:npx )?seorak(?![\w-])([^#\n]*)/gm),
      ]),
    );
    const listed = commandsIn([...`${HELP}\n${ACCOUNTS_USAGE}`.matchAll(/^ {2}seorak(.*)$/gm)]);
    const unlisted = [...printed].flatMap(([name, flags]) => {
      const known = listed.get(name);
      if (known === undefined) return [name];
      return [...flags].filter((flag) => !known.has(flag)).map((flag) => `${name} ${flag}`);
    });

    expect(printed.size).toBeGreaterThan(0);
    expect(unlisted).toEqual([]);
  });

  it("prints every flag that a command takes, and no other, in `seorak help`", async () => {
    const home = mkdtempSync(join(tmpdir(), "seorak-flags-home-"));
    vi.stubEnv("HOME", home); // Hooks of a Seorak on this machine would refuse the command.
    onTestFinished(() => {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    });
    // A command refuses the first flag that it does not take, before it does
    // anything. So of `--days=1 --bogus=1` it names --days only where it is unknown.
    const listed = commandsIn([...`${HELP}\n${ACCOUNTS_USAGE}`.matchAll(/^ {2}seorak(.*)$/gm)]);
    // The candidates come from the code too: help cannot show what it leaves out.
    const sources = ["cli", "cli-tools", "mcp-setup"].flatMap((folder) =>
      readdirSync(new URL(`../src/${folder}/`, import.meta.url)).map((file) => `${folder}/${file}`),
    );
    const read = ["accounts-cli.ts", "capacity-cli.ts", "reclaim-cli.ts", "status.ts", ...sources]
      .map((file) => readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8"))
      .flatMap((text) => [...text.matchAll(/\bflags(?:\.([a-z]+)\b(?!\()|\["([a-z-]+)"\])/g)])
      .map(([, plain, quoted]) => `--${plain ?? quoted}`);
    const everyFlag = new Set([...[...listed.values()].flatMap((flags) => [...flags]), ...read]);
    // `--version` and `--help` answer whatever else is there. The other two are
    // older names of --print and --dir.
    for (const name of ["--version", "--help", "--h", "--no-open", "--config-dir"]) everyFlag.delete(name);
    // Commands that end before their flags without these words.
    const words = new Map([["seorak ask", ["cost"]], ["seorak local replay", ["s1"]]]);
    const written: string[] = [];
    const note = (text: unknown) => void written.push(String(text));
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(note);
    vi.spyOn(process.stderr, "write").mockImplementation((text) => (note(text), true));

    const wrong: string[] = [];
    for (const [name, printed] of listed) {
      if (name.startsWith("seorak init")) continue; // `init [options]`: those of setup
      for (const flag of everyFlag) {
        written.length = 0;
        const argv = [...name.split(" ").slice(1), ...(words.get(name) ?? []), `${flag}=1`, "--bogus=1"];
        expect(await run(argv), argv.join(" ")).toBe(1);
        const takes = !new RegExp(`unknown .*${flag}(?![\\w-])`).test(written[0] ?? "");
        if (takes !== printed.has(flag)) wrong.push(`${name} ${takes ? "takes" : "does not take"} ${flag}`);
      }
    }
    expect(listed.size).toBeGreaterThan(40);
    expect(wrong).toEqual([]);
  });

  it("gives a flag the word after it only where the help prints a value", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    await run(["accounts", "unknown"]); // prints the usage that `seorak help` leaves out
    const synopses = `${HELP}\n${log.mock.calls.flat().join("\n")}`.match(/^ {2}seorak.*$/gm) ?? [];
    const printed = synopses.flatMap((line) => [...line.matchAll(/--([a-z][a-z-]*)( \[?[^\s|[-])?/g)]);
    const withValue = new Set(printed.filter(([, , value]) => value).map(([, name = ""]) => name));
    const onOff = new Set([
      ...printed.filter(([, , value]) => !value).map(([, name = ""]) => name),
      ...[INIT_FLAGS, START_FLAGS, SESSION_FLAGS, OPEN_FLAGS].flatMap((spec) => [...(spec.boolean ?? [])]),
    ]);
    onOff.delete("version"); // `seorak --version` prints it whatever word follows
    const keepsTheWord = (name: string) => parseArgs(["ask", `--${name}`, "cost"]).extraPositionals[0] === "cost";

    expect([...withValue].filter((name) => onOff.has(name))).toEqual([]);
    expect([...onOff].filter((name) => !keepsTheWord(name))).toEqual([]);
    expect([...withValue].filter(keepsTheWord)).toEqual([]);
    // A value written with `=` still reaches the command, which refuses it.
    expect([...onOff].filter((name) => parseArgs([`--${name}=yes`]).flags[name] !== "yes")).toEqual([]);
  });

  it.each(["--all", "--deterministic"])("answers the same question with %s before it or after it", async (flag) => {
    const home = mkdtempSync(join(tmpdir(), "seorak-ask-home-"));
    vi.stubEnv("HOME", home); // Hooks of a Seorak on this machine would refuse the command.
    onTestFinished(() => {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(run(["ask", "cost", flag])).resolves.toBe(0);
    const answer = log.mock.calls.flat();
    log.mockClear();

    await expect(run(["ask", flag, "cost"])).resolves.toBe(0);
    expect(log.mock.calls.flat()).toEqual(answer);
  });

  it.each([
    ["--unknown", "unknown uninstall flag"],
    ["--purge=false", "--purge does not take a value"],
    ["--dry-run=yes", "--dry-run does not take a value"],
  ])("rejects unsafe uninstall flag form %s before side effects", async (flag, message) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(run(["uninstall", flag])).resolves.toBe(1);
    expect(error.mock.calls.flat().join("\n")).toContain(message);
  });

  it("rejects extra uninstall positionals before destructive flags are evaluated", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      run(["uninstall", "unexpected", "--purge"]),
    ).resolves.toBe(1);
    expect(error).toHaveBeenCalledWith(
      "✘ unexpected uninstall argument: unexpected",
    );
  });

  it("validates and previews purge without mutating service, hooks, lifecycle, or state", async () => {
    const sandbox = mkdtempSync(join(tmpdir(), "seorak-uninstall-dry-"));
    const home = join(sandbox, "home");
    const bin = join(sandbox, "bin");
    const state = join(sandbox, "state");
    const control = join(sandbox, "control");
    const settings = join(sandbox, "settings.json");
    const launchctlLog = join(sandbox, "launchctl.log");
    const fakeLaunchctl = join(bin, "launchctl");
    mkdirSync(home);
    mkdirSync(bin);
    writeFileSync(
      fakeLaunchctl,
      [
        "#!/bin/sh",
        `printf '%s\\n' "$*" >> ${JSON.stringify(launchctlLog)}`,
        'if [ "$1" = "print" ] || [ "$1" = "list" ]; then',
        '  label="${2##*/}"',
        '  printf \'Could not find service "%s"\\n\' "$label" >&2',
        "  exit 113",
        "fi",
        "exit 1",
        "",
      ].join("\n"),
    );
    chmodSync(fakeLaunchctl, 0o755);

    const lifecycle = resolveCollectorLifecyclePaths(state, {
      homeDir: home,
      controlDir: control,
    });
    claimCollectorState(lifecycle, { homeDir: home, controlDir: control });
    writeFileSync(join(state, "events.jsonl"), "retained\n");
    writeFileSync(settings, "{}\n");

    const previousHome = process.env.HOME;
    const previousPath = process.env.PATH;
    const previousDir = process.env.SEORAK_DIR;
    const previousControl = process.env.SEORAK_CONTROL_DIR;
    const previousSettings = process.env.SEORAK_SETTINGS;
    process.env.HOME = home;
    process.env.PATH = previousPath ? `${bin}:${previousPath}` : bin;
    process.env.SEORAK_DIR = state;
    process.env.SEORAK_CONTROL_DIR = control;
    process.env.SEORAK_SETTINGS = settings;
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await expect(
        run(["uninstall", "--purge", "--dry-run"]),
      ).resolves.toBe(0);
      expect(readFileSync(join(state, "events.jsonl"), "utf8")).toBe("retained\n");
      expect(existsSync(lifecycle.lifecycle)).toBe(false);
      expect(readFileSync(settings, "utf8")).toBe("{}\n");
      const output = log.mock.calls.flat().join("\n");
      expect(output).toContain(
        `would permanently purge collector data at ${lifecycle.stateDir}`,
      );
      expect(output).toContain(`no loaded ${LAUNCHD_LABEL} service`);
      expect(output).toContain(`no loaded ${ACTIONS_LAUNCHD_LABEL} service`);
      if (process.platform === "darwin") {
        const uid = process.getuid?.();
        const expected = (label: string) =>
          uid === undefined ? `list ${label}` : `print gui/${uid}/${label}`;
        expect(existsSync(launchctlLog)).toBe(true);
        expect(readFileSync(launchctlLog, "utf8").trim().split("\n")).toEqual([
          expected(LAUNCHD_LABEL),
          expected(ACTIONS_LAUNCHD_LABEL),
        ]);
      } else {
        expect(existsSync(launchctlLog)).toBe(false);
      }
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousDir === undefined) delete process.env.SEORAK_DIR;
      else process.env.SEORAK_DIR = previousDir;
      if (previousControl === undefined) delete process.env.SEORAK_CONTROL_DIR;
      else process.env.SEORAK_CONTROL_DIR = previousControl;
      if (previousSettings === undefined) delete process.env.SEORAK_SETTINGS;
      else process.env.SEORAK_SETTINGS = previousSettings;
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  describe("seorak remote credential", () => {
    function sandbox(): string {
      const path = mkdtempSync(join(tmpdir(), "seorak-remote-credential-"));
      return path;
    }

    async function withState<T>(run: (dir: string) => Promise<T>): Promise<T> {
      const dir = sandbox();
      const previous = process.env.SEORAK_DIR;
      process.env.SEORAK_DIR = dir;
      try {
        return await run(dir);
      } finally {
        if (previous === undefined) delete process.env.SEORAK_DIR;
        else process.env.SEORAK_DIR = previous;
        rmSync(dir, { recursive: true, force: true });
      }
    }

    it("mints a 0600 credential and prints it exactly once", async () => {
      await withState(async (dir) => {
        const log = vi.spyOn(console, "log").mockImplementation(() => {});
        await expect(run(["remote", "credential"])).resolves.toBe(0);

        const path = join(dir, "self-hosted-credential");
        expect(existsSync(path)).toBe(true);
        expect(statSync(path).mode & 0o777).toBe(0o600);
        const credential = readFileSync(path, "utf8").trim();
        expect(credential).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(log.mock.calls.flat().join("\n")).toContain(credential);

        // Never printed again. Reading a live secret back would put it in a
        // scrollback for a caller who may only have been checking whether one
        // exists.
        log.mockClear();
        await expect(run(["remote", "credential"])).resolves.toBe(0);
        const second = log.mock.calls.flat().join("\n");
        expect(second).not.toContain(credential);
        expect(second).toContain("already exists");
        expect(readFileSync(path, "utf8").trim()).toBe(credential);
      });
    });

    it("rotates on request, which is the mitigation the design claims", async () => {
      await withState(async (dir) => {
        const log = vi.spyOn(console, "log").mockImplementation(() => {});
        await expect(run(["remote", "credential"])).resolves.toBe(0);
        const path = join(dir, "self-hosted-credential");
        const first = readFileSync(path, "utf8").trim();

        await expect(run(["remote", "credential", "--rotate"])).resolves.toBe(0);
        const second = readFileSync(path, "utf8").trim();
        expect(second).not.toBe(first);
        expect(statSync(path).mode & 0o777).toBe(0o600);
        expect(log.mock.calls.flat().join("\n")).toContain(second);
      });
    });

    it.each([
      [["remote"]],
      [["remote", "rotate"]],
      [["remote", "credential", "extra"]],
      [["remote", "credential", "--unknown"]],
      [["remote", "credential", "--rotate=yes"]],
    ])("refuses the malformed invocation %j before minting anything", async (argv) => {
      await withState(async (dir) => {
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        await expect(run(argv)).resolves.toBe(1);
        expect(error.mock.calls.flat().join("\n")).toContain(
          "seorak remote credential",
        );
        expect(existsSync(join(dir, "self-hosted-credential"))).toBe(false);
      });
    });
  });

  it("keeps code and authoritative surface docs free of the retired path", () => {
    const cli = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
    const surfaces = readFileSync(
      new URL("../../../docs/specs/surfaces.md", import.meta.url),
      "utf8",
    );

    expect(cli).not.toMatch(/\bcmdOnce\b/);
    expect(cli).not.toMatch(/case\s+["']stats["']/);
    expect(cli).not.toMatch(/case\s+["']doctor["']/);
    expect(readme).not.toContain("seorak doctor");
    for (const canonicalModule of ["status", "worker-url", "paths", "dashboard"]) {
      expect(cli).not.toMatch(
        new RegExp(
          `export\\s*\\{[^}]*\\}\\s*from\\s*["']\\./${canonicalModule}\\.ts["']`,
          "s",
        ),
      );
    }
    expect(cli).not.toMatch(/export\s*\{\s*dashboardDeepLink\s*\}/);
    for (const source of [cli, readme, surfaces]) {
      expect(source).not.toContain("seorak stats");
    }
    expect(readme).toContain("seorak --once");
    expect(surfaces).toContain("`seorak --once`");
  });
});
