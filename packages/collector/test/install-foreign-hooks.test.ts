/**
 * What setup and uninstall do to the parts of a settings file that are not
 * Seorak's: a command in the same hook group, a command joined to Seorak's own,
 * and every byte around them.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  installHooks,
  mergeCursorHooks,
  mergeGeminiHooks,
  mergeHooks,
  presentEvents,
  removeHooks,
  stripCursorHooks,
  stripGeminiHooks,
  stripHooks,
} from "../src/install.ts";

const BIN = join(dirname(fileURLToPath(import.meta.url)), "..", "bin");
const OLD = "/old/seorak/dist";
const OWN = { type: "command", command: "/usr/bin/say done", timeout: 3 };

type Groups = Record<string, Array<{ matcher?: string; hooks: Array<Record<string, unknown>> }>>;

describe("a person's own command in the same hook group", () => {
  const agents = [
    { name: "Claude Code", event: "Stop", merge: mergeHooks, strip: stripHooks },
    { name: "Gemini CLI", event: "SessionEnd", merge: mergeGeminiHooks, strip: stripGeminiHooks },
  ];
  for (const { name, event, merge, strip } of agents) {
    for (const place of ["push", "unshift"] as const) {
      it(`stays where it is when ${name} hooks are re-pointed and removed (${place})`, () => {
        const settings = merge({}, OLD).settings;
        const group = (settings.hooks as Groups)[event]![0]!;
        group.matcher = "Bash";
        group.hooks[place](OWN);

        const moved = merge(settings, BIN);
        const after = (moved.settings.hooks as Groups)[event]!;
        expect(moved.repaired).toContain(event);
        expect(after).toHaveLength(1);
        expect(after[0]!.matcher).toBe("Bash");
        expect(after[0]!.hooks).toHaveLength(2);
        expect(after[0]!.hooks[place === "push" ? 1 : 0]).toEqual(OWN);
        expect(JSON.stringify(after)).toContain(`${BIN}/`);
        expect(JSON.stringify(moved.settings)).not.toContain(OLD);

        const stripped = strip(moved.settings);
        expect(stripped.removed).toContain(event);
        expect(stripped.settings.hooks).toEqual({ [event]: [{ ...after[0], hooks: [OWN] }] });
      });
    }
  }

  it("is theirs when it is a script of their own with one of Seorak's file names", () => {
    const mine = join(mkdtempSync(join(tmpdir(), "seorak-own-script-")), "hook-turn-end.mjs");
    writeFileSync(mine, "");
    const settings = { hooks: { Stop: [{ hooks: [{ type: "command", command: `node ${mine}` }] }] } };
    const merged = mergeHooks(settings, BIN);
    expect(merged.added).toContain("Stop");
    expect((merged.settings.hooks as Groups).Stop![0]).toEqual(settings.hooks.Stop[0]);
    expect(stripHooks(settings).removed).toEqual([]);
    rmSync(dirname(mine), { recursive: true });
  });

  it.each([
    ["(OWN; echo mine)", "(true; echo mine)"],
    ["(cd /tmp && OWN)", "(cd /tmp && true)"],
    ["(OWN &)", "(true &)"],
    ["X=$(OWN); echo mine", "X=$(true); echo mine"],
    ["X=`OWN`; echo mine", "X=`true`; echo mine"],
    ["(OWN)", null],
  ])("stays a command the shell can read around the brackets of %s", (form, left) => {
    for (const { event, merge, strip } of agents) {
      const old = (merge({}, OLD).settings.hooks as Groups)[event]![0]!.hooks[0]!.command as string;
      const own = old.replace(" || exit 1", "");
      const settings = {
        hooks: { [event]: [{ hooks: [{ type: "command", command: form.replace("OWN", own) }] }] },
      };
      const { settings: moved } = merge(settings, BIN);
      const command = (moved.hooks as Groups)[event]![0]!.hooks[0]!.command as string;
      expect(command).toContain(`${BIN}/`);
      expect(spawnSync("sh", ["-n", "-c", command]).status).toBe(0);
      expect(merge(moved, BIN).repaired).toEqual([]);
      const rest = strip(moved).settings.hooks as Groups | undefined;
      expect(rest?.[event]?.[0]!.hooks[0]!.command ?? null).toBe(left);
    }
  });

  it("leaves lists alone that a person left empty", () => {
    const { settings } = mergeHooks({ hooks: { PreToolUse: [], Stop: [{ hooks: [] }] } }, BIN);
    expect(stripHooks(settings).settings).toEqual({ hooks: { PreToolUse: [], Stop: [{ hooks: [] }] } });
  });

  it("removes a Seorak entry that was moved to an event setup does not bind", () => {
    const { settings } = mergeHooks({}, BIN);
    const hooks = settings.hooks as Groups;
    hooks.PreToolUse = hooks.PostToolUse!;
    expect(stripHooks(settings).settings).toEqual({});
    const cursor = mergeCursorHooks({}, BIN).settings;
    (cursor.hooks as Record<string, unknown>).beforeReadFile = (cursor.hooks as Record<string, unknown>).postToolUse;
    expect(stripCursorHooks(cursor).settings).toEqual({ version: 1, hooks: {} });
  });

  it("keeps what a person wrote around Seorak's command", () => {
    const bind = (command: string) => ({ hooks: { Stop: [{ hooks: [{ type: "command", command }] }] } });
    const commandOf = (settings: Record<string, unknown>) => (settings.hooks as Groups).Stop![0]!.hooks[0]!.command as string;
    const ours = commandOf(mergeHooks({}, BIN).settings);
    const old = commandOf(mergeHooks({}, OLD).settings);
    for (const [before, after] of [
      ["SEORAK_LAUNCHER=mine ", " 2>/dev/null"],
      ["echo hi && ", ""],
      ["", "; /usr/bin/say done"],
      ["nice -n 10 ", " || true"],
    ]) {
      expect(commandOf(mergeHooks(bind(before + old + after), BIN).settings)).toBe(before + ours + after);
    }
    // Only a command that does something of its own survives the uninstall.
    expect(stripHooks(bind(`SEORAK_LAUNCHER=mine ${ours} 2>/dev/null || true`)).settings).toEqual({});
    expect(commandOf(stripHooks(bind(`echo hi && ${ours}`)).settings)).toBe("echo hi && true");
    expect(commandOf(stripHooks(bind(`${ours}; /usr/bin/say done`)).settings)).toBe("true; /usr/bin/say done");
  });

  it("makes one entry of two that pointed at two installs", () => {
    const settings = mergeHooks({}, OLD).settings;
    const hooks = settings.hooks as Groups;
    hooks.Stop!.push(...(mergeHooks({}, BIN).settings.hooks as Groups).Stop!);
    expect((mergeHooks(settings, BIN).settings.hooks as Groups).Stop).toHaveLength(1);
  });

  it("refuses hooks of a shape it does not know instead of replacing them", () => {
    expect(() => mergeHooks({ hooks: "mine" }, BIN)).toThrow(/"hooks" is not an object/);
    expect(() => mergeHooks({ hooks: { Stop: { mine: 1 } } }, BIN)).toThrow(/"hooks.Stop" is not a list/);
  });
});

describe("the bytes around Seorak's entries", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "seorak-foreign-hooks-"));
    for (const name of [".claude", ".gemini", ".cursor"]) mkdirSync(join(home, name));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const files = {
    ".claude/settings.json":
      '{\n    "model" : "opus",\n    "limits": {"a":1.0,  "b":[1,2,3]},\r\n    "hooks": {\n        "Stop": [\n            { "hooks": [ {"type":"command","command":"/usr/bin/say done"} ] }\n        ],\n        "PreToolUse": [ ]\n    }\n}',
    ".gemini/settings.json": '{"selectedAuthType":"oauth-personal","ui":{"theme":"Gr\\u00fcn"}}\n',
    ".cursor/hooks.json":
      '{\n\t"version": 1,\n\t"hooks": {\n\t\t"afterFileEdit": [{ "command": "prettier --check ." }]\n\t}\n}\n',
  };

  it("come back from setup, a second setup, and uninstall unchanged", () => {
    const read = () => Object.keys(files).map((name) => readFileSync(join(home, name), "utf8"));
    for (const [name, text] of Object.entries(files)) writeFileSync(join(home, name), text);
    installHooks({ homeDir: home, binDir: BIN });
    const once = read();
    expect(presentEvents(JSON.parse(once[0]!)).missing).toEqual([]);
    expect(once[0]).toContain('"limits": {"a":1.0,  "b":[1,2,3]},\r\n');
    expect(once[0]).toContain('{ "hooks": [ {"type":"command","command":"/usr/bin/say done"} ] }');
    expect(once[1]!.trimEnd()).not.toContain("\n");
    installHooks({ homeDir: home, binDir: BIN });
    expect(read()).toEqual(once);
    removeHooks({ homeDir: home });
    expect(read()).toEqual(Object.values(files));
  });
});
