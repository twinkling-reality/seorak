/*
 * The words `seorak reclaim` says for every code a run, a request or an item
 * can end with (reclaim-words.ts). Each table is held whole by the type
 * checker (`satisfies`); this file holds what the checker cannot: that every
 * entry is plain words, in sentence case, with no internal name in it.
 */
import { readFileSync } from "node:fs";
import * as shared from "@seorak/types";
import { describe, expect, it } from "vitest";
import { RESOURCE_ACTION_REFUSAL_MESSAGES } from "../src/actions/request.ts";
import * as words from "../src/reclaim-words.ts";

/** Phrases the CLI puts together into sentences: no closing period. */
const phrases = {
  REQUEST_OUTCOME_WORDS: words.REQUEST_OUTCOME_WORDS,
  REQUEST_REASON_WORDS: words.REQUEST_REASON_WORDS,
  MEMBER_OUTCOME_WORDS: words.MEMBER_OUTCOME_WORDS,
  MEMBER_SKIP_WORDS: words.MEMBER_SKIP_WORDS,
};
const tables = { ...phrases, REFUSED_WORDS: words.REFUSED_WORDS, QUEUE_REFUSED_WORDS: words.QUEUE_REFUSED_WORDS };
/** Whole sentences, printed as they are. */
const sentences = {
  ...Object.fromEntries(Object.entries(words.REFUSED_WORDS).map(([code, text]) => [`REFUSED_WORDS.${code}`, text])),
  ...Object.fromEntries(Object.entries(words.QUEUE_REFUSED_WORDS).map(([code, text]) => [`QUEUE_REFUSED_WORDS.${code}`, text])),
  DRY_RUN_COPY: words.DRY_RUN_COPY,
  LIVE_RUN_DRY_COPY: words.LIVE_RUN_DRY_COPY,
  LOCKED_NOT_LIVE: words.LOCKED_NOT_LIVE,
  GIT_RUNNING_COPY: words.GIT_RUNNING_COPY,
  REMAINDERS_COPY: words.REMAINDERS_COPY,
  NOT_A_TERMINAL: words.NOT_A_TERMINAL,
  AGENT_SESSION: words.AGENT_SESSION,
  QUEUED: words.QUEUED,
  NOT_QUEUED: words.NOT_QUEUED,
  ACK_NOT_NEEDED: words.ACK_NOT_NEEDED,
};

const phraseEntries = (): Array<[string, string]> =>
  Object.entries(phrases).flatMap(([table, entries]) => Object.entries(entries).map(([code, text]): [string, string] => [`${table}.${code}`, text]));
const every = (): Array<[string, string]> => [...phraseEntries(), ...Object.entries(sentences)];

describe("reclaim words", () => {
  it("says every entry in sentence case, as a whole sentence, with no internal name", () => {
    const codes = new Set(Object.values(tables).flatMap((entries) => Object.keys(entries)));
    for (const [name, text] of every()) {
      expect(text, name).toMatch(/^[A-Z]/);
      expect(text, name).not.toMatch(/[_`]/);
      expect(text, name).not.toMatch(/\s{2}/);
      // No code in the words, but a word that is also plain English (gone, protected, invalid) as part of a sentence.
      for (const code of codes) if (code.includes("_")) expect(text, name).not.toContain(code);
      expect(text, name).not.toMatch(/\u2014/);
    }
    for (const [name, text] of phraseEntries()) expect(text, name).toMatch(/[^.:\s]$/);
    for (const [name, text] of Object.entries(sentences)) expect(text, name).toMatch(/[.:]$/);
    // The doctor pointer names the command to run, so it starts with it.
    expect(words.DOCTOR_POINTER).toMatch(/^seorak reclaim doctor [a-z ]+\.$/);
  });

  it("says to run again when no git process runs, and that a dry run's counts are at most what a run would do", () => {
    expect(words.GIT_RUNNING_COPY).toContain("run this again when none is");
    expect(words.MEMBER_SKIP_WORDS.git_running).toMatch(/git process/i);
    expect(words.DRY_RUN_COPY).toContain("Each request is counted as if no earlier one had acted, so these counts are at most what a run would do.");
    expect(words.DRY_RUN_COPY).toContain("It did not check that the audit can be written");
  });

  it("says a lock no live run holds otherwise than a run in progress", () => {
    expect(words.LOCKED_NOT_LIVE).not.toContain("in progress");
    expect(words.REFUSED_WORDS.locked).toContain("in progress");
  });

  it("says a request's outcome, its reason, an item's skip and the census copy from @seorak/types, as the web does", () => {
    expect(words.REQUEST_OUTCOME_WORDS).toBe(shared.REQUEST_OUTCOME_WORDS);
    expect(words.REQUEST_REASON_WORDS).toBe(shared.REQUEST_REASON_WORDS);
    expect(words.MEMBER_SKIP_WORDS).toBe(shared.MEMBER_SKIP_WORDS);
    expect(words.GIT_RUNNING_COPY).toBe(shared.GIT_RUNNING_COPY);
  });

  it("gives every queue refusal its own plain sentence, never the plane's lowercase message, and pins the terminal queueing copy", () => {
    const reasons = Object.keys(RESOURCE_ACTION_REFUSAL_MESSAGES).sort();
    expect(Object.keys(words.QUEUE_REFUSED_WORDS).sort()).toEqual(reasons);
    expect(words.QUEUE_REFUSED_WORDS).toEqual({
      invalid_request: "This fix request could not be accepted, so nothing was queued.",
      unknown_ref: "No item in the footprint matches that ref, so nothing was queued.",
      stale_fingerprint: "It changed while you were deciding. Run the command again to see it as it is now.",
      not_offered: "Seorak does not offer that fix for this item, so nothing was queued.",
      unacknowledged: "This item needs your review, and every reason must be acknowledged, so nothing was queued.",
      already_pending: "A fix is already queued for this item, so nothing new was queued.",
      inbox_full: "The queue is full. Run seorak reclaim run to clear it, then try again.",
      inbox_unavailable: "The queue folder cannot be used right now, so nothing was queued.",
      ledger_unavailable: "The footprint's ledger cannot be read right now, so nothing was queued.",
      actions_disabled: "Actions are turned off in this shell's environment, so nothing was queued.",
    });
    for (const [reason, planeMessage] of Object.entries(RESOURCE_ACTION_REFUSAL_MESSAGES)) {
      const terminal = words.QUEUE_REFUSED_WORDS[reason as keyof typeof words.QUEUE_REFUSED_WORDS];
      expect(terminal, reason).not.toBe(planeMessage);
      expect(terminal.toLowerCase(), reason).not.toContain(planeMessage.toLowerCase());
    }
    expect(words.NOT_A_TERMINAL).toBe("This command needs a person at a terminal, so nothing was queued.");
    expect(words.AGENT_SESSION).toBe(
      "This shell carries the agent session marker {marker}, so nothing was queued. Run this command from a terminal no agent started.",
    );
    expect("NOT_YET" in words).toBe(false);
    expect(words.QUEUED).toBe("Queued as {requestRef}. It expires at {expiresAt}.");
    expect(words.NOT_QUEUED).toBe("Nothing was queued.");
    expect(words.ACK_NOT_NEEDED).toBe("This item is reclaimable and takes no --ack reasons, so nothing was queued.");
    expect(words.VERB_ACTIONS).toEqual({
      clean: "clean",
      trash: "trash",
      "remove-worktree": "remove_worktree",
      "clear-lock": "clear_lock",
    });
    expect("stop" in words.VERB_ACTIONS).toBe(false);
  });

  it("is pure data: type-only imports, no runtime import, no path", () => {
    const source = readFileSync(new URL("../src/reclaim-words.ts", import.meta.url), "utf8");
    const imports = source.split("\n").filter((line) => /^\s*import\b/.test(line));
    expect(imports.length).toBeGreaterThan(0);
    for (const line of imports) expect(line).toMatch(/^import type /);
    expect(source).not.toMatch(/\bfunction\b|=>/);
    expect(source).not.toMatch(/\/(?:Users|tmp|var|private)\//);
  });
});
