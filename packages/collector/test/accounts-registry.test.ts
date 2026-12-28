import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ACCOUNT_REF_PATTERN } from "@seorak/types";
import {
  addOrUpdateAccountProfile,
  buildLaunchCommand,
  connectAllDiscoveredAccounts,
  deriveAccountRef,
  discoverLocalAccounts,
  extractShellProfileHints,
  maskEmailForLocalHint,
  readAccountProfiles,
  readTransientLocalAccountIdentity,
  removeAccountProfile,
  repairAllProfileHooks,
  suggestAccountLabel,
  updateAccountProfile,
} from "../src/accounts-registry.ts";
import { cmdAccounts } from "../src/accounts-cli.ts";
import { parseArgs } from "../src/cli/args.ts";
import { inspectProfileHooks, seorakCommandAccountRef, SEORAK_EVENTS } from "../src/install.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("multi-account registry, hook setup, and read-only discovery", () => {
  it("derives deterministic machine-salted opaque accountRefs that never leak paths", () => {
    const stateA = makeTempDir("seorak-acct-state-a-");
    const stateB = makeTempDir("seorak-acct-state-b-");
    const home = makeTempDir("seorak-acct-home-");
    const dir1 = join(home, ".claude-secret-alice");
    mkdirSync(dir1, { recursive: true });

    const ref1 = deriveAccountRef("claude-code", dir1, stateA, home);
    const ref2 = deriveAccountRef("claude-code", dir1, stateA, home);
    const refOtherMachine = deriveAccountRef("claude-code", dir1, stateB, home);

    expect(ref1).toMatch(ACCOUNT_REF_PATTERN);
    expect(ref1).toBe(ref2);
    expect(ref1).not.toBe(refOtherMachine);
    expect(ref1).not.toContain("alice");
    expect(ref1).not.toContain("claude");
  });

  it("connects 4 Claude Max 20x profiles plus Codex and binds distinct accountRef hooks", () => {
    const stateDir = makeTempDir("seorak-acct-4x-state-");
    const home = makeTempDir("seorak-acct-4x-home-");
    const claudeDirs = [
      join(home, ".claude"),
      join(home, ".claude-2"),
      join(home, ".claude-3"),
      join(home, ".claude-4"),
    ];
    for (const dir of claudeDirs) {
      mkdirSync(dir, { recursive: true });
      // Preserve an existing custom user hook in each profile's settings.json.
      writeFileSync(
        join(dir, "settings.json"),
        JSON.stringify(
          {
            hooks: {
              SessionStart: [{ matcher: "", hooks: [{ type: "command", command: "echo user-hook" }] }],
            },
          },
          null,
          2,
        ),
      );
    }
    const codexDir = join(home, ".codex");
    mkdirSync(codexDir, { recursive: true });

    const refs = new Set<string>();
    claudeDirs.forEach((dir, idx) => {
      const added = addOrUpdateAccountProfile({
        agent: "claude-code",
        configDir: dir,
        label: `Claude 20x #${idx + 1}`,
        quotaPollingEnabled: idx < 3,
        directory: stateDir,
        homeDir: home,
      });
      expect(added.created).toBe(true);
      expect(added.hookStatus).toBe("bound");
      expect(added.hooksBound).toBe(SEORAK_EVENTS.length);
      refs.add(added.profile.accountRef);

      const settings = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")) as {
        hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
      };
      // Custom user hook preserved alongside Seorak hook.
      const commands = settings.hooks.SessionStart!.flatMap((g) => g.hooks.map((h) => h.command));
      expect(commands).toContain("echo user-hook");
      const seorakCmd = commands.find((cmd) => cmd.includes("hook-session-start.mjs"));
      expect(seorakCmd).toBeDefined();
      expect(seorakCommandAccountRef(seorakCmd!)).toBe(added.profile.accountRef);
    });

    const codexAdded = addOrUpdateAccountProfile({
      agent: "codex",
      configDir: codexDir,
      label: "Codex Pro",
      quotaPollingEnabled: true, // coerced false for non-claude-code
      directory: stateDir,
      homeDir: home,
    });
    expect(codexAdded.profile.quotaPollingEnabled).toBe(false);
    expect(codexAdded.hookStatus).toBe("not-applicable");

    expect(refs.size).toBe(4);
    expect(readAccountProfiles(stateDir)).toHaveLength(5);

    // Build ADR 008 tell-only launch prefixes.
    expect(buildLaunchCommand("claude-code", claudeDirs[0]!, home)).toBe("claude");
    expect(buildLaunchCommand("claude-code", claudeDirs[1]!, home)).toBe(
      "CLAUDE_CONFIG_DIR=~/.claude-2 claude",
    );
    expect(buildLaunchCommand("codex", codexDir, home)).toBe("codex");

    // Reject duplicate case-insensitive labels across accounts.
    expect(() =>
      addOrUpdateAccountProfile({
        agent: "claude-code",
        configDir: join(home, ".claude-5"),
        label: "claude 20x #1",
        directory: stateDir,
        homeDir: home,
      }),
    ).toThrow(/already exists/);

    // Rename & toggle polling.
    const firstRef = readAccountProfiles(stateDir)[0]!.accountRef;
    const updated = updateAccountProfile({
      accountRef: firstRef,
      label: "Claude Work Main",
      quotaPollingEnabled: false,
      directory: stateDir,
      homeDir: home,
    });
    expect(updated.profile.label).toBe("Claude Work Main");
    expect(updated.profile.quotaPollingEnabled).toBe(false);

    // Repair all hooks helper succeeds across every profile.
    const repaired = repairAllProfileHooks({ directory: stateDir });
    expect(repaired).toHaveLength(5);

    // Disconnect and strip hooks on the second Claude profile.
    const removed = removeAccountProfile({
      accountRefOrLabel: "Claude 20x #2",
      stripHooks: true,
      directory: stateDir,
    });
    expect(removed.removed.label).toBe("Claude 20x #2");
    expect(inspectProfileHooks("claude-code", claudeDirs[1]!).hookStatus).toBe("missing");
    // User hook still preserved after stripping Seorak hooks.
    const afterStrip = JSON.parse(readFileSync(join(claudeDirs[1]!, "settings.json"), "utf8")) as {
      hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    };
    expect(
      afterStrip.hooks.SessionStart!.flatMap((g) => g.hooks.map((h) => h.command)),
    ).toContain("echo user-hook");
  });

  it("discovers default dirs, sibling dirs, and shell RC aliases while ignoring secrets", () => {
    const stateDir = makeTempDir("seorak-discover-state-");
    const home = makeTempDir("seorak-discover-home-");

    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(join(home, ".claude-personal"), { recursive: true });
    mkdirSync(join(home, ".codex"), { recursive: true });
    mkdirSync(join(home, ".codex-work"), { recursive: true });
    mkdirSync(join(home, ".config", "claude-team"), { recursive: true });
    writeFileSync(
      join(home, ".claude", ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "SECRET-NEVER-READ" } }),
    );
    writeFileSync(
      join(home, ".zshrc"),
      [
        "# Personal shell config",
        "export ANTHROPIC_API_KEY=sk-ant-api03-SHOULD-NEVER-APPEAR",
        "export OPENAI_API_KEY=sk-proj-SHOULD-NEVER-APPEAR",
        "alias cwork='CLAUDE_CONFIG_DIR=~/.claude-work claude'",
        'alias codex2="CODEX_HOME=$HOME/.codex-work codex"',
      ].join("\n"),
    );

    const parsedHints = extractShellProfileHints(
      readFileSync(join(home, ".zshrc"), "utf8"),
      home,
    );
    expect(parsedHints).toHaveLength(2);
    expect(parsedHints[0]).toMatchObject({ agent: "claude-code", aliasHint: "cwork" });
    expect(parsedHints[1]).toMatchObject({ agent: "codex", aliasHint: "codex2" });

    const discovered = discoverLocalAccounts({
      directory: stateDir,
      homeDir: home,
      env: {},
    });

    const dirs = discovered.candidates.map((c) => c.configDir);
    expect(dirs.some((d) => d.endsWith(".claude"))).toBe(true);
    expect(dirs.some((d) => d.endsWith(".claude-personal"))).toBe(true);
    expect(dirs.some((d) => d.endsWith(".claude-work"))).toBe(true);
    expect(dirs.some((d) => d.endsWith("claude-team"))).toBe(true);
    expect(dirs.some((d) => d.endsWith(".codex"))).toBe(true);
    expect(dirs.some((d) => d.endsWith(".codex-work"))).toBe(true);

    const serialized = JSON.stringify(discovered);
    expect(serialized).not.toContain("SECRET-NEVER-READ");
    expect(serialized).not.toContain("SHOULD-NEVER-APPEAR");
  });

  it("supports seorak accounts CLI discover --connect-all, add, poll, list, and remove", async () => {
    const stateDir = makeTempDir("seorak-cli-acct-state-");
    const home = makeTempDir("seorak-cli-acct-home-");
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(join(home, ".claude-2"), { recursive: true });

    const origLog = console.log;
    const lines: string[] = [];
    console.log = (...args: unknown[]) => lines.push(args.map(String).join(" "));
    try {
      const rcDiscover = await cmdAccounts(
        ["discover"],
        { "connect-all": true, json: true },
        { directory: stateDir, homeDir: home },
      );
      expect(rcDiscover).toBe(0);
      expect(readAccountProfiles(stateDir)).toHaveLength(2);

      const rcAdd = await cmdAccounts(
        ["add", "Claude 20x #3"],
        { dir: join(home, ".claude-3"), agent: "claude-code", poll: true, json: true },
        { directory: stateDir, homeDir: home },
      );
      expect(rcAdd).toBe(0);
      expect(readAccountProfiles(stateDir)).toHaveLength(3);
      expect(existsSync(join(home, ".claude-3", "settings.json"))).toBe(true);

      const rcPoll = await cmdAccounts(
        ["poll", "on", "Claude 20x #3"],
        { json: true },
        { directory: stateDir, homeDir: home },
      );
      expect(rcPoll).toBe(0);

      lines.length = 0;
      const rcList = await cmdAccounts(
        ["list"],
        { json: true },
        { directory: stateDir, homeDir: home },
      );
      expect(rcList).toBe(0);
      const snapshot = JSON.parse(lines.join("\n")) as { accounts: Array<{ label: string }> };
      expect(snapshot.accounts).toHaveLength(3);

      const rcRemove = await cmdAccounts(
        ["remove", "Claude 20x #3"],
        { "strip-hooks": true, json: true },
        { directory: stateDir, homeDir: home },
      );
      expect(rcRemove).toBe(0);
      expect(readAccountProfiles(stateDir)).toHaveLength(2);
    } finally {
      console.log = origLog;
    }
  });

  it("reads the label after --poll, --no-hooks and --strip-hooks, and never `--poll off` as a label", async () => {
    const stateDir = makeTempDir("seorak-cli-acct-state-");
    const home = makeTempDir("seorak-cli-acct-home-");
    const dir = join(home, ".claude-2");
    const settings = join(dir, "settings.json");
    const accounts = (...argv: string[]) => {
      const { extraPositionals, flags } = parseArgs(["accounts", ...argv]);
      return cmdAccounts(extraPositionals, flags, { directory: stateDir, homeDir: home });
    };
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(accounts("add", "--dir", dir, "--poll", "off")).resolves.toBe(1);
      expect(error).toHaveBeenLastCalledWith("✘ unexpected accounts add argument: off");
      expect(readAccountProfiles(stateDir)).toEqual([]);

      await expect(accounts("add", "--dir", dir, "--agent", "claud")).resolves.toBe(1);
      expect(error).toHaveBeenLastCalledWith(expect.stringMatching(/^Unknown agent "claud"\. Supported: claude-code, codex/));

      await expect(accounts("add", "--poll", "--no-hooks", "Work", "--dir", dir)).resolves.toBe(0);
      expect(readAccountProfiles(stateDir)).toMatchObject([{ label: "Work", quotaPollingEnabled: true }]);
      expect(existsSync(settings)).toBe(false);

      await expect(accounts("remove", "--strip-hooks", "Work")).resolves.toBe(0);
      expect(readAccountProfiles(stateDir)).toEqual([]);
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  });

  it("generates clean deduped profile labels across Claude, Antigravity, Codex, and shell aliases", () => {
    const home = makeTempDir("seorak-label-home-");
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(join(home, ".claude-acct2"), { recursive: true });
    mkdirSync(join(home, ".claude-acct3"), { recursive: true });
    mkdirSync(join(home, ".claude-work"), { recursive: true });
    mkdirSync(join(home, ".gemini", "antigravity"), { recursive: true });
    mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
    mkdirSync(join(home, ".codex-personal"), { recursive: true });

    expect(suggestAccountLabel("claude-code", join(home, ".claude"), [], undefined, home)).toBe(
      "Claude Code Default",
    );
    expect(suggestAccountLabel("claude-code", join(home, ".claude-acct2"), [], undefined, home)).toBe(
      "Claude Code #2",
    );
    expect(suggestAccountLabel("claude-code", join(home, ".claude-acct3"), [], undefined, home)).toBe(
      "Claude Code #3",
    );
    expect(suggestAccountLabel("claude-code", join(home, ".claude-work"), [], undefined, home)).toBe(
      "Claude Code Work",
    );
    expect(
      suggestAccountLabel("antigravity", join(home, ".gemini", "antigravity"), [], undefined, home),
    ).toBe("Antigravity Default");
    expect(
      suggestAccountLabel("antigravity", join(home, ".gemini", "antigravity-cli"), [], undefined, home),
    ).toBe("Antigravity CLI");
    expect(suggestAccountLabel("codex", join(home, ".codex-personal"), [], "codex2", home)).toBe(
      "Codex #2",
    );
    expect(suggestAccountLabel("claude-code", join(home, ".claude-work"), [], "cwork", home)).toBe(
      "Claude Code (cwork)",
    );
    // Dedupes collisions cleanly.
    expect(
      suggestAccountLabel("claude-code", join(home, ".claude-work"), ["Claude Code Work"], undefined, home),
    ).toBe("Claude Code Work #2");

    // Launch commands across agents.
    expect(buildLaunchCommand("antigravity", join(home, ".gemini", "antigravity"), home)).toBe(
      "antigravity",
    );
    expect(buildLaunchCommand("antigravity", join(home, ".gemini", "antigravity-cli"), home)).toBe(
      "agy",
    );
    expect(buildLaunchCommand("codex", join(home, ".codex-personal"), home)).toBe(
      "CODEX_HOME=~/.codex-personal codex",
    );
  });

  it("supports one-command connect-all across Claude, Gemini CLI, Cursor, Codex, Antigravity, and OpenCode", async () => {
    const stateDir = makeTempDir("seorak-connect-all-state-");
    const home = makeTempDir("seorak-connect-all-home-");
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(join(home, ".claude-acct2"), { recursive: true });
    mkdirSync(join(home, ".codex"), { recursive: true });
    mkdirSync(join(home, ".gemini", "antigravity"), { recursive: true });
    mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
    mkdirSync(join(home, ".gemini-work", ".gemini"), { recursive: true });
    mkdirSync(join(home, ".cursor"), { recursive: true });
    mkdirSync(join(home, ".local", "share", "opencode"), { recursive: true });

    // Pre-connect ~/.claude without hooks so connect-all also repairs missing hooks.
    addOrUpdateAccountProfile({
      agent: "claude-code",
      configDir: join(home, ".claude"),
      installHooks: false,
      directory: stateDir,
      homeDir: home,
    });
    expect(inspectProfileHooks("claude-code", join(home, ".claude")).hookStatus).toBe("missing");

    const bulk = connectAllDiscoveredAccounts({
      directory: stateDir,
      homeDir: home,
      env: {},
      quotaPollingEnabled: false,
    });
    expect(bulk.errors).toEqual([]);
    expect(bulk.repaired).toHaveLength(1);
    expect(bulk.repaired[0]?.hookStatus).toBe("bound");
    expect(bulk.connected.length).toBeGreaterThanOrEqual(7);

    // Every profile gets clean labels and polling stays OFF by default.
    const profiles = readAccountProfiles(stateDir);
    expect(profiles.every((p) => p.quotaPollingEnabled === false)).toBe(true);
    expect(profiles.some((p) => p.label === "Antigravity CLI")).toBe(true);
    expect(profiles.some((p) => p.label === "Claude Code #2")).toBe(true);

    // Nested GEMINI_CLI_HOME/.gemini/settings.json received hooks cleanly.
    expect(existsSync(join(home, ".gemini-work", ".gemini", "settings.json"))).toBe(true);
    expect(inspectProfileHooks("gemini-cli", join(home, ".gemini-work")).hookStatus).toBe("bound");
    expect(inspectProfileHooks("cursor", join(home, ".cursor")).hookStatus).toBe("bound");
    expect(inspectProfileHooks("claude-code", join(home, ".claude-acct2")).hookStatus).toBe("bound");

    // CLI `seorak accounts connect-all --json` is idempotent on second run.
    const origLog = console.log;
    const lines: string[] = [];
    console.log = (...args: unknown[]) => lines.push(args.map(String).join(" "));
    try {
      const rc = await cmdAccounts(
        ["connect-all"],
        { json: true },
        { directory: stateDir, homeDir: home },
      );
      expect(rc).toBe(0);
      const parsed = JSON.parse(lines.join("\n")) as { connected: unknown[]; repaired: unknown[] };
      expect(parsed.connected).toHaveLength(0);
      expect(parsed.repaired).toHaveLength(0);
    } finally {
      console.log = origLog;
    }
  });

  it("derives transient local-only displayName and masked email hints without persisting or leaking raw emails", async () => {
    const stateDir = makeTempDir("seorak-hint-state-");
    const home = makeTempDir("seorak-hint-home-");
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(join(home, ".claude-acct2"), { recursive: true });

    // Default ~/.claude keeps oauthAccount in ~/.claude.json; custom dir in <configDir>/.claude.json.
    writeFileSync(
      join(home, ".claude.json"),
      JSON.stringify({
        oauthAccount: {
          displayName: "G",
          emailAddress: "alice.primary@example.com",
        },
      }),
    );
    writeFileSync(
      join(home, ".claude-acct2", ".claude.json"),
      JSON.stringify({
        oauthAccount: {
          displayName: "Work Slot",
          emailAddress: "bob.secondary@example.com",
        },
      }),
    );

    expect(maskEmailForLocalHint("alice.primary@example.com")).toBe("al***ry@example.com");
    expect(maskEmailForLocalHint("ab@example.com")).toBe("a***@example.com");
    expect(maskEmailForLocalHint("not-an-email")).toBeNull();

    const id1 = readTransientLocalAccountIdentity("claude-code", join(home, ".claude"), home);
    const id2 = readTransientLocalAccountIdentity("claude-code", join(home, ".claude-acct2"), home);
    expect(id1.accountHint).toBe("G (al***ry@example.com)");
    expect(id2.accountHint).toBe("Work Slot (bo***ry@example.com)");

    const discovered = discoverLocalAccounts({ directory: stateDir, homeDir: home, env: {} });
    const cand1 = discovered.candidates.find((c) => c.configDir.endsWith(".claude"));
    const cand2 = discovered.candidates.find((c) => c.configDir.endsWith(".claude-acct2"));
    expect(cand1?.suggestedLabel).toBe("Claude Code (G)");
    expect(cand1?.accountHint).toBe("G (al***ry@example.com)");
    expect(cand2?.suggestedLabel).toBe("Claude Code (Work Slot)");
    expect(cand2?.accountHint).toBe("Work Slot (bo***ry@example.com)");

    // Connect both and verify raw emails NEVER appear in discovered JSON or accounts.json.
    connectAllDiscoveredAccounts({ directory: stateDir, homeDir: home, env: {} });
    const registryRaw = readFileSync(join(stateDir, "accounts.json"), "utf8");
    const discoveredRaw = JSON.stringify(discovered);
    for (const rawEmail of ["alice.primary@example.com", "bob.secondary@example.com"]) {
      expect(discoveredRaw).not.toContain(rawEmail);
      expect(registryRaw).not.toContain(rawEmail);
    }
    expect(registryRaw).not.toContain("al***ry@example.com");

    // Rename via CLI subcommand.
    const origLog = console.log;
    console.log = () => {};
    try {
      const rc = await cmdAccounts(
        ["rename", "Claude Code (Work Slot)", "Claude Work"],
        {},
        { directory: stateDir, homeDir: home },
      );
      expect(rc).toBe(0);
    } finally {
      console.log = origLog;
    }
    expect(readAccountProfiles(stateDir).some((p) => p.label === "Claude Work")).toBe(true);
  });
});
