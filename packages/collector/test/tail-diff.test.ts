/**
 * tail-diff.test.ts: what the receipt of a run without an end of its own (Antigravity,
 * OpenCode) says about its diff. The conversations live on 2026-12-01, so
 * every commit gets its time from there too, as git's log of HEAD records it.
 */
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SessionEvent, SessionIntegrityEvent } from "@seorak/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildCliVerify, failsStrict } from "../src/local-readings/cli-verify.ts";
import { noteRow, readDiffWhenQuiet } from "../src/tail-diff.ts";
import { PASSIVE_CONVERSATIONS, type PassiveConversation } from "./support/passive-conversations.ts";
import { DIFF, makeRepo, restoreGit, standInForGit } from "./support/temp-repos.ts";

const AGENTS = ["antigravity", "opencode"] as const;
const saved = { ...process.env };
const TEST = 'it("adds", () => { expect(sum(1, 2)).toBe(3); });\n';
const SKIPPED = TEST.replace("it(", "it.skip(");

let sandbox: string;
let repo: string;

const at = (time: string): string => `2026-12-01T${time}.000Z`;

/** A git command of the developer or the run, at that time. */
function git(time: string, ...args: string[]): void {
  const env = { ...process.env, GIT_COMMITTER_DATE: at(time), GIT_AUTHOR_DATE: at(time) };
  execFileSync("git", args, { cwd: repo, env, stdio: "ignore" });
}
const edit = (text: string): void => writeFileSync(join(repo, "a.txt"), text);
const writeTest = (text: string): void => writeFileSync(join(repo, "sum.test.ts"), text);

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "seorak-tail-diff-"));
  process.env.SEORAK_MOMENTUM = "1";
  process.env.GIT_COMMITTER_DATE = at("08:00:00");
  repo = makeRepo(sandbox, "repo");
  delete process.env.GIT_COMMITTER_DATE;
  writeTest(TEST);
  git("08:00:01", "add", "-A");
  git("08:00:01", "commit", "-qm", "a test");
});

afterEach(() => {
  restoreGit();
  for (const name of ["SEORAK_DIR", "SEORAK_MOMENTUM"]) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  vi.restoreAllMocks();
  rmSync(sandbox, { recursive: true, force: true });
});

interface Conversation {
  talk: PassiveConversation;
  poll: (time: string, signal?: AbortSignal) => Promise<number>;
  /** What each stored receipt says, the oldest first. */
  said: () => string[];
  /** From now on a daemon that has just started polls. */
  restart: () => Promise<void>;
}

/** One word for a receipt that has no other fault than its diff. */
function verdict({ receipt }: SessionIntegrityEvent): string {
  if (receipt.status !== "clean") return receipt.status;
  return receipt.hygiene.diffInspected ? "ready" : "not inspected";
}

function begin(agent: (typeof AGENTS)[number], name = "only"): Conversation {
  const files = join(sandbox, name);
  const stateDir = join(files, "state");
  mkdirSync(stateDir, { recursive: true });
  process.env.SEORAK_DIR = stateDir;
  const log = join(stateDir, "events.jsonl");
  const talk = PASSIVE_CONVERSATIONS[agent](files, stateDir, repo);
  let polled = talk;
  return {
    talk,
    poll: (time, signal) => {
      process.env.SEORAK_DIR = stateDir;
      return polled.poll(at(time), signal);
    },
    said: () =>
      (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [])
        .map((line) => JSON.parse(line) as SessionEvent)
        .filter((event) => event.kind === "session.integrity")
        .map(verdict),
    restart: async () => {
      vi.resetModules();
      const fresh = await import("./support/passive-conversations.ts");
      polled = fresh.PASSIVE_CONVERSATIONS[agent](files, stateDir, repo);
    },
  };
}

/** A prompt at 09:00:00, then edits and a passing check at 09:05:00. */
async function run(agent: (typeof AGENTS)[number], during = () => {}, name?: string) {
  const conversation = begin(agent, name);
  conversation.talk.prompt(at("09:00:00"));
  during();
  await conversation.poll("09:00:25");
  edit("b\n");
  conversation.talk.work(at("09:05:00"));
  await conversation.poll("09:05:10");
  return conversation;
}

/** The quiet minutes after five past, and the inferred end. */
async function end({ poll, said }: Conversation, hour = "09"): Promise<string[]> {
  await poll(`${hour}:05:40`);
  await poll(`${hour}:36:00`);
  return said();
}

/** A prompt at four past, then edits and a passing check at five past, and the end. */
async function runAgain(
  conversation: Conversation,
  hour: string,
  during = () => {},
  only?: "edits" | "check",
): Promise<string[]> {
  conversation.talk.prompt(at(`${hour}:04:00`));
  await conversation.poll(`${hour}:04:20`);
  during();
  conversation.talk.work(at(`${hour}:05:00`), only);
  await conversation.poll(`${hour}:05:10`);
  return end(conversation, hour);
}

/** One more question, and the end after it. */
async function ask(conversation: Conversation, hour: string): Promise<string[]> {
  conversation.talk.prompt(at(`${hour}:05:00`));
  await conversation.poll(`${hour}:05:10`);
  return end(conversation, hour);
}

/** Every command that the inspection gives to git from here on, one line each. */
function watchGit(script = 'real_git "$@"'): () => string[] {
  const log = join(sandbox, "git.log");
  writeFileSync(log, "");
  standInForGit(
    sandbox,
    `case "$*" in *"HEAD@{"*|*" diff --no-color --no-ext-diff"*) echo "$*" >> '${log}';; esac\n${script}`,
  );
  return () => readFileSync(log, "utf8").split("\n").filter(Boolean);
}

describe.each(AGENTS)("the diff of a %s run", (agent) => {
  it("is inspected, so an edited run that passed its tests is ready", async () => {
    expect(await end(await run(agent))).toEqual(["ready"]);
  });

  it("shows a skipped test that is open", async () => {
    const conversation = await run(agent);
    writeTest(SKIPPED);
    expect(await end(conversation)).toEqual(["hygiene_warning"]);
  });

  it("shows a skipped test in a new file that the run wrote and git does not track", async () => {
    const conversation = begin(agent);
    conversation.talk.prompt(at("09:00:00"));
    await conversation.poll("09:00:25");
    conversation.talk.create(at("09:04:00"), "new.test.ts", SKIPPED);
    conversation.talk.work(at("09:05:00"), "check");
    await conversation.poll("09:05:10");
    expect(await end(conversation)).toEqual(["hygiene_warning"]);
  });

  it("does not show one in a new file of somebody else", async () => {
    const conversation = await run(agent);
    writeFileSync(join(repo, "scratch.test.ts"), SKIPPED);
    expect(await end(conversation)).toEqual(["ready"]);
  });

  it("shows a skipped test that the run committed on a new branch", async () => {
    const conversation = await run(agent);
    writeTest(SKIPPED);
    git("09:05:20", "checkout", "-qb", "work");
    git("09:05:21", "commit", "-qam", "skip");
    expect(await end(conversation)).toEqual(["hygiene_warning"]);
  });

  it("shows a skipped test that was committed before the first poll", async () => {
    const conversation = await run(agent, () => {
      writeTest(SKIPPED);
      git("09:00:12", "commit", "-qam", "skip");
    });
    expect(await end(conversation)).toEqual(["hygiene_warning"]);
  });

  it("does not hold what was committed before the prompt", async () => {
    writeTest(SKIPPED);
    git("08:59:50", "commit", "-qam", "skip");
    expect(await end(await run(agent))).toEqual(["ready"]);
  });

  it("does not hold what happened after its quiet minutes", async () => {
    const conversation = await run(agent);
    await conversation.poll("09:05:40");
    rmSync(join(repo, "sum.test.ts"));
    await conversation.poll("09:15:40");
    await conversation.poll("09:36:00");
    expect(conversation.said()).toEqual(["ready"]);
  });

  it("does not hold a commit that was pulled between two clean runs", async () => {
    const conversation = await run(agent);
    await end(conversation);
    git("09:40:00", "commit", "-qam", "mine");
    git("10:30:00", "rm", "-q", "sum.test.ts");
    git("10:30:00", "commit", "-qm", "theirs");
    expect(await runAgain(conversation, "11", () => edit("c\n"))).toEqual(["ready", "ready"]);
  });

  it("is read again when the run goes on after a pause", async () => {
    const conversation = await run(agent);
    await conversation.poll("09:05:40");
    writeTest(SKIPPED);
    conversation.talk.work(at("09:10:00"));
    await conversation.poll("09:10:10");
    await conversation.poll("09:10:40");
    await conversation.poll("09:41:00");
    expect(conversation.said()).toEqual(["hygiene_warning"]);
  });

  it("is not that of an older position when new rows had no quiet minutes", async () => {
    const conversation = await run(agent);
    await conversation.poll("09:05:40");
    conversation.talk.work(at("09:10:00"));
    await conversation.poll("09:10:10");
    await conversation.poll("09:41:00");
    expect(conversation.said()).toEqual(["not inspected"]);
  });

  it("is read once, however often the quiet conversation is polled", async () => {
    const conversation = await run(agent);
    const asked = watchGit();
    for (const time of ["09:05:29", "09:05:40", "09:06:10", "09:09:00"]) await conversation.poll(time);
    expect(asked()).toHaveLength(2);
    await conversation.poll("09:36:00");
    expect(asked()).toHaveLength(2);
    expect(conversation.said()).toEqual(["ready"]);
  });

  it("is not read later than the quiet minutes", async () => {
    const conversation = await run(agent);
    const asked = watchGit();
    await conversation.poll("09:10:01");
    await conversation.poll("09:36:00");
    expect(asked()).toEqual([]);
    expect(conversation.said()).toEqual(["not inspected"]);
  });
});

/** What `seorak verify --strict` says at that time. */
function strict(time: string) {
  const result = buildCliVerify({ cwd: repo, nowMs: Date.parse(at(time)) })!;
  return { exit: failsStrict(result) ? 1 : 0, skipsAdded: result.receipt.hygiene.skipsAdded, diffUnread: result.diffUnread };
}
const SKIP_SEEN = { exit: 1, skipsAdded: 1, diffUnread: undefined };
const NOT_READ = { exit: 1, skipsAdded: 0, diffUnread: "not_read" };
const PASSES = { exit: 0, skipsAdded: 0, diffUnread: undefined };

describe.each(AGENTS)("a git that does not answer when the diff of a %s run is read", (agent) => {
  /** The commands of a reading that hold `call` are killed. */
  const killed = (call: string) => watchGit(`case "$*" in *"${call}"*) kill -9 $$;; esac\nreal_git "$@"`);

  it.each(["HEAD@{", "--show-object-format", "config --list", DIFF, "ls-files -v"])(
    "is asked again at the next poll: %s",
    async (call) => {
      const conversation = await run(agent);
      killed(call);
      await conversation.poll("09:05:40");
      restoreGit();
      await conversation.poll("09:06:10");
      await conversation.poll("09:36:00");
      expect(conversation.said()).toEqual(["ready"]);
      expect(strict("09:36:10")).toEqual(PASSES);
    },
  );

  it("leaves the run unread at its end, and what it holds is seen once git answers", async () => {
    const conversation = await run(agent);
    writeTest(SKIPPED);
    killed(DIFF);
    expect(await end(conversation)).toEqual(["not inspected"]);
    expect(strict("09:36:10")).toEqual(NOT_READ);
    restoreGit();
    expect(strict("09:36:20")).toEqual(SKIP_SEEN);
    writeTest(TEST);
    expect(strict("09:36:30")).toEqual(PASSES);
    expect(await runAgain(conversation, "11", () => edit("c\n"))).toHaveLength(2);
  });

  it("is not to blame where nobody asked it in the quiet minutes, so work since is not the run's", async () => {
    const conversation = await run(agent);
    await conversation.restart();
    await conversation.poll("09:05:40");
    await conversation.poll("09:36:00");
    expect(conversation.said()).toEqual(["not inspected"]);
    writeTest(SKIPPED);
    expect(strict("09:36:10")).toEqual({ ...PASSES, diffUnread: "unread_at_end" });
  });

  it("is not asked about a diff that is too big, which stays unread", async () => {
    const conversation = await run(agent);
    edit("0123456789abcdef\n".repeat(140_000));
    const asked = watchGit();
    for (const time of ["09:05:40", "09:06:10"]) await conversation.poll(time);
    expect(asked()).toHaveLength(2);
    await conversation.poll("09:36:00");
    expect(strict("09:36:10")).toEqual(NOT_READ);
    edit("b\n");
    expect(strict("09:36:20")).toEqual(NOT_READ);
  });
});

it("verify names why the ended run of an agent whose receipt holds no diff was not read", async () => {
  const files = join(sandbox, "codex");
  const stateDir = join(files, "state");
  mkdirSync(stateDir, { recursive: true });
  process.env.SEORAK_DIR = stateDir;
  const talk = PASSIVE_CONVERSATIONS.codex(files, stateDir, repo);
  talk.prompt(at("09:00:00"));
  await talk.poll(at("09:00:25"));
  edit("b\n");
  talk.work(at("09:05:00"));
  for (const time of ["09:05:10", "09:05:40", "09:36:00"]) await talk.poll(at(time));
  expect(strict("09:36:10")).toEqual({ exit: 0, skipsAdded: 0, diffUnread: "unread_at_end" });
});

describe.each(AGENTS)("the later runs of a %s conversation", (agent) => {
  it("repeat a skipped test until it is taken back", async () => {
    const conversation = await run(agent);
    writeTest(SKIPPED);
    await end(conversation);
    git("10:00:00", "commit", "-qam", "accepted");
    await ask(conversation, "11");
    expect(await runAgain(conversation, "13", () => writeTest(TEST))).toEqual([
      "hygiene_warning",
      "hygiene_warning",
      "ready",
    ]);
  });

  it("repeat it also after a question whose quiet minutes nobody saw", async () => {
    const conversation = await run(agent);
    writeTest(SKIPPED);
    await end(conversation);
    conversation.talk.prompt(at("11:05:00"));
    await conversation.poll("11:05:10");
    await conversation.poll("11:36:00");
    expect(await ask(conversation, "13")).toEqual([
      "hygiene_warning",
      "not inspected",
      "hygiene_warning",
    ]);
  });

  it("are not blamed for a commit before them when the tail state was lost", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const conversation = await run(agent);
    await end(conversation);
    git("09:40:00", "commit", "-qam", "mine");
    git("10:30:00", "rm", "-q", "sum.test.ts");
    git("10:30:00", "commit", "-qm", "theirs");
    writeFileSync(join(process.env.SEORAK_DIR!, `${agent}-tail.json`), "{");
    // A file that was quiet for long is history to a tailer that starts anew.
    const now = new Date(at("11:04:00"));
    if (agent !== "opencode") utimesSync(conversation.talk.path, now, now);
    const said = await runAgain(conversation, "11", () => edit("c\n"));
    expect(said[0]).toBe("ready");
    expect(said.at(-1)).toBe("ready");
  });

  it("stay ready after a question", async () => {
    const conversation = await run(agent);
    await end(conversation);
    git("10:00:00", "commit", "-qam", "mine");
    expect(await ask(conversation, "11")).toEqual(["ready", "ready"]);
  });

  it("do not blame a question for what somebody else skipped", async () => {
    const conversation = await run(agent);
    await end(conversation);
    writeTest(SKIPPED);
    expect(await ask(conversation, "11")).toEqual(["ready", "not inspected"]);
  });

  it("show a skipped test of the second run", async () => {
    const conversation = await run(agent);
    await end(conversation);
    expect(await runAgain(conversation, "11", () => writeTest(SKIPPED))).toEqual([
      "ready",
      "hygiene_warning",
    ]);
  });

  it("stay not inspected after edits that nobody inspected", async () => {
    const conversation = await run(agent);
    await conversation.poll("09:40:00");
    expect(await runAgain(conversation, "11", () => edit("c\n"))).toEqual([
      "not inspected",
      "not inspected",
    ]);
  });

  it("stay not inspected when the daemon was restarted within an edited run", async () => {
    const conversation = await run(agent);
    await conversation.restart();
    await end(conversation);
    expect(await runAgain(conversation, "11", () => edit("c\n"))).toEqual([
      "not inspected",
      "not inspected",
    ]);
  });

  it("are inspected when the daemon was restarted before the first edit", async () => {
    const conversation = begin(agent);
    conversation.talk.prompt(at("09:00:00"));
    await conversation.poll("09:00:25");
    await conversation.restart();
    writeTest(SKIPPED);
    conversation.talk.work(at("09:05:00"));
    await conversation.poll("09:05:10");
    expect(await end(conversation)).toEqual(["hygiene_warning"]);
  });
});

describe.each(AGENTS)("a %s call without a result", (agent) => {
  it("voids what was read before it began", async () => {
    const conversation = await run(agent);
    await conversation.poll("09:05:40");
    conversation.talk.begin(at("09:06:30"), "check");
    await conversation.poll("09:06:40");
    writeTest(SKIPPED);
    git("09:07:00", "commit", "-qam", "skip");
    await conversation.poll("09:07:10");
    await conversation.poll("09:40:00");
    expect(conversation.said()).toEqual(["not inspected"]);
    conversation.talk.finish(at("09:46:00"));
    await conversation.poll("09:46:10");
    await conversation.poll("09:46:50");
    await conversation.poll("10:17:00");
    expect(conversation.said()).toEqual(["not inspected", "hygiene_warning"]);
  });

  it("leaves the run not inspected, and what it did counts once it has one", async () => {
    const conversation = await run(agent);
    conversation.talk.begin(at("09:05:20"), "check");
    await conversation.poll("09:05:30");
    await conversation.poll("09:06:00");
    await conversation.poll("09:36:00");
    writeTest(SKIPPED);
    git("09:45:00", "commit", "-qam", "skip");
    conversation.talk.finish(at("09:46:00"));
    await conversation.poll("09:46:10");
    await conversation.poll("09:46:50");
    await conversation.poll("10:17:00");
    expect(conversation.said()).toEqual(["not inspected", "hygiene_warning"]);
  });

  it("is no inspected run either when it is the only edit", async () => {
    const conversation = begin(agent);
    conversation.talk.prompt(at("09:00:00"));
    await conversation.poll("09:00:25");
    conversation.talk.work(at("09:05:00"), "check");
    conversation.talk.begin(at("09:05:10"), "edit");
    const asked = watchGit();
    await conversation.poll("09:05:20");
    await conversation.poll("09:05:50");
    await conversation.poll("09:36:00");
    expect(asked()).toEqual([]);
    expect(conversation.said()).toHaveLength(1);
    expect(conversation.said()[0]).not.toBe("ready");
  });
});

describe("the file of an antigravity run", () => {
  const agent = "antigravity";
  it("voids the reading when it ends in half a row", async () => {
    const conversation = await run(agent);
    await conversation.poll("09:05:40");
    writeTest(SKIPPED);
    appendFileSync(conversation.talk.path, '{"timestamp":"2026-12-01T09:06:30.000Z","type"');
    const then = new Date(at("09:06:30"));
    utimesSync(conversation.talk.path, then, then);
    await conversation.poll("09:07:10");
    await conversation.poll("09:40:00");
    expect(conversation.said()).toEqual(["not inspected"]);
  });

  it("voids it when other rows end at the same place after a cut", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const conversation = begin(agent);
    conversation.talk.prompt(at("09:00:00"));
    await conversation.poll("09:00:25");
    const beforeWork = readFileSync(conversation.talk.path);
    edit("b\n");
    conversation.talk.work(at("09:05:00"));
    await conversation.poll("09:05:10");
    await conversation.poll("09:05:40");
    writeFileSync(conversation.talk.path, beforeWork);
    await conversation.poll("09:06:10");
    writeTest(SKIPPED);
    conversation.talk.work(at("09:07:00"));
    await conversation.poll("09:07:10");
    await conversation.poll("09:07:40");
    await conversation.poll("09:38:00");
    expect(conversation.said()).toEqual(["hygiene_warning"]);
  });
});

it("the diff of an OpenCode run begins at its prompt, not where its session was created", async () => {
  const conversation = begin("opencode");
  const database = new DatabaseSync(conversation.talk.path);
  const created = Date.parse(at("08:10:00"));
  database
    .prepare("INSERT INTO session_v2 VALUES (?, ?, '2.0.18', NULL, NULL, ?, ?, ?, NULL)")
    .run("019f4ccd-0cea-7492-a137-e55d0be08fee", repo, created, created, created);
  database.close();
  await conversation.poll("08:10:10");
  git("08:30:00", "rm", "-q", "sum.test.ts");
  git("08:30:00", "commit", "-qm", "the developer's");
  conversation.talk.prompt(at("09:00:00"));
  await conversation.poll("09:00:25");
  edit("b\n");
  conversation.talk.work(at("09:05:00"));
  await conversation.poll("09:05:10");
  expect((await end(conversation)).at(-1)).toBe("ready");
});

describe.each(AGENTS)("the diff of a %s run that git cannot give", (agent) => {
  it("is not inspected when it is empty, because the edits are elsewhere", async () => {
    const conversation = begin(agent);
    conversation.talk.prompt(at("09:00:00"));
    await conversation.poll("09:00:25");
    conversation.talk.work(at("09:05:00"));
    await conversation.poll("09:05:10");
    expect(await end(conversation)).toEqual(["not inspected"]);
  });

  it("is not inspected when git keeps no log of HEAD", async () => {
    const conversation = await run(agent);
    rmSync(join(repo, ".git", "logs"), { recursive: true });
    expect(await end(conversation)).toEqual(["not inspected"]);
  });

  it("does not stop the poll when the folder is a file by now", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const conversation = await run(agent);
    rmSync(repo, { recursive: true });
    writeFileSync(repo, "a file");
    expect(await end(conversation)).toEqual(["not inspected"]);
    expect(errors).not.toHaveBeenCalled();
  });

  it("is not asked for without an edit, or with momentum off", async () => {
    const asked = watchGit();
    const question = begin(agent, "question");
    question.talk.prompt(at("09:05:00"));
    await question.poll("09:05:10");
    await end(question);
    process.env.SEORAK_MOMENTUM = "0";
    expect(await end(await run(agent, undefined, "off"))).toEqual(["not inspected"]);
    expect(asked()).toEqual([]);
  });

  it("waits for the next poll once git took 4 s of this one", async () => {
    const conversations = [];
    for (const name of ["one", "two", "three"]) conversations.push(await run(agent, undefined, name));
    const asked = watchGit();
    let ms = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => (ms += 2_500));
    for (const { poll } of conversations) await poll("09:05:40");
    expect(asked()).toHaveLength(4);
    for (const { poll } of conversations) await poll("09:06:10");
    clock.mockRestore();
    expect(asked()).toHaveLength(6);
    for (const { poll } of conversations) await poll("09:36:00");
    expect(conversations.map(({ said }) => said())).toEqual([["ready"], ["ready"], ["ready"]]);
  });

  it("is no longer waited for when the daemon stops, and is read at the next poll", async () => {
    const conversation = await run(agent);
    // It ignores the polite signal and goes on, as a git on a dead network drive does.
    const asked = watchGit(
      'case "$*" in *"HEAD@{"*) trap "" TERM; for i in 1 2 3 4 5 6 7 8; do sleep 0.25; done;; esac\nreal_git "$@"',
    );
    const stop = new AbortController();
    const startedAt = performance.now();
    const polling = conversation.poll("09:05:40", stop.signal);
    await vi.waitFor(() => expect(asked()).toHaveLength(1));
    stop.abort();
    await polling;
    expect(performance.now() - startedAt).toBeLessThan(1_500);
    restoreGit();
    await conversation.poll("09:06:10");
    await conversation.poll("09:36:00");
    expect(conversation.said()).toEqual(["ready"]);
  });
});

describe.each(AGENTS)("the edges of the diff of a %s run", (agent) => {
  it.each(["09:05:30", "09:10:00"])("are inside its quiet minutes: %s", async (time) => {
    const conversation = await run(agent);
    await conversation.poll(time);
    await conversation.poll("09:36:00");
    expect(conversation.said()).toEqual(["ready"]);
  });

  it("do not forgive a later run what an older reading did not cover", async () => {
    const conversation = await run(agent);
    await conversation.poll("09:05:40");
    conversation.talk.work(at("09:10:00"));
    await conversation.poll("09:10:10");
    await conversation.poll("09:41:00");
    const said = await runAgain(conversation, "11", () => edit("c\n"));
    expect(said).toEqual(["not inspected", "not inspected"]);
  });

  it("begin anew after an end without an edit", async () => {
    const conversation = begin(agent);
    await ask(conversation, "09");
    git("10:00:00", "rm", "-q", "sum.test.ts");
    git("10:00:00", "commit", "-qm", "theirs");
    expect(await runAgain(conversation, "11", () => edit("c\n"))).toEqual(["not inspected", "ready"]);
  });

  it("stay where they were when only a question went without a reading", async () => {
    const conversation = await run(agent);
    await end(conversation);
    conversation.talk.prompt(at("11:05:00"));
    await conversation.poll("11:05:10");
    await conversation.poll("11:36:00");
    writeTest(SKIPPED);
    git("12:00:00", "commit", "-qam", "skip");
    const said = await runAgain(conversation, "13", () => edit("c\n"));
    expect(said).toEqual(["ready", "not inspected", "hygiene_warning"]);
  });

  it("do not move back for a row that says no later time", async () => {
    const conversation = await run(agent);
    await end(conversation);
    conversation.talk.prompt(at("09:05:00"));
    await conversation.poll("09:36:30");
    git("10:30:00", "rm", "-q", "sum.test.ts");
    git("10:30:00", "commit", "-qm", "theirs");
    const said = await runAgain(conversation, "11", () => edit("c\n"));
    expect(said.at(-1)).toBe("ready");
  });
});

describe("an antigravity transcript", () => {
  const agent = "antigravity";
  it("that ends in half a row belongs to a run that is still at work", async () => {
    const conversation = await run(agent);
    const { path } = conversation.talk;
    appendFileSync(path, '{"timestamp":"2026-12-01T09:05');
    utimesSync(path, new Date(at("09:05:20")), new Date(at("09:05:20")));
    const asked = watchGit();
    await conversation.poll("09:06:00");
    expect(asked()).toEqual([]);
  });

  it("whose open call was given up on leaves edits that nobody inspected", async () => {
    const conversation = await run(agent);
    conversation.talk.begin(at("09:05:20"), "check");
    await conversation.poll("09:05:30");
    await conversation.poll("09:36:00");
    const nextDay = (time: string) => `2026-12-02T${time}.000Z`;
    for (const time of ["09:06:00", "09:06:30"]) await conversation.talk.poll(nextDay(time));
    conversation.talk.prompt(nextDay("11:04:00"));
    await conversation.talk.poll(nextDay("11:04:20"));
    writeTest(SKIPPED);
    conversation.talk.work(nextDay("11:05:00"));
    for (const time of ["11:05:10", "11:05:40", "11:36:00"]) await conversation.talk.poll(nextDay(time));
    expect(conversation.said().at(-1)).toBe("not inspected");
  });
});

it("is not read while an OpenCode turn goes on after a finished reply", async () => {
  const conversation = await run("opencode");
  const database = new DatabaseSync(conversation.talk.path);
  database.exec("UPDATE session_v2 SET time_idle = time_idle - 600000");
  database.close();
  const asked = watchGit();
  await conversation.poll("09:05:40");
  expect(asked()).toEqual([]);
});

describe("one tick", () => {
  const tailed = { sessionId: "tailed", cwd: "", edits: 1, open: false };
  async function read(id: string, nowMs: number): Promise<void> {
    noteRow(id, { at: null, edits: 0 }, at("09:00:00"));
    await readDiffWhenQuiet(id, 1, { ...tailed, cwd: repo }, 60_000, { nowMs, signal: undefined });
  }

  it("begins no reading at 4 s of git, and one at 3.9 s", async () => {
    const asked = watchGit();
    let ms = 0;
    vi.spyOn(performance, "now").mockImplementation(() => (ms += 2_000));
    for (const id of ["a", "b", "c"]) await read(`two-${id}`, 1);
    expect(asked()).toHaveLength(4);
    vi.spyOn(performance, "now").mockImplementation(() => (ms += 1_300));
    for (const id of ["a", "b", "c", "d"]) await read(`three-${id}`, 2);
    expect(asked()).toHaveLength(4 + 8);
  });

  it("does not look into the daemon's own folder for a run without one", async () => {
    const asked = watchGit();
    noteRow("nowhere", { at: null, edits: 0 }, at("09:00:00"));
    await readDiffWhenQuiet("nowhere", 1, { ...tailed, cwd: undefined }, 60_000, {
      nowMs: 3,
      signal: undefined,
    });
    expect(asked()).toEqual([]);
  });

  it("does not take edits that nobody counted for none", async () => {
    const asked = watchGit();
    noteRow("uncounted", { at: null, edits: undefined }, at("09:00:00"));
    await readDiffWhenQuiet("uncounted", 1, { ...tailed, cwd: repo }, 60_000, {
      nowMs: 4,
      signal: undefined,
    });
    expect(asked()).toEqual([]);
  });
});

it("is inspected when the daemon was restarted while the first Antigravity edit had no result", async () => {
  const conversation = begin("antigravity");
  conversation.talk.prompt(at("09:00:00"));
  conversation.talk.begin(at("09:01:00"), "edit");
  await conversation.poll("09:01:10");
  await conversation.restart();
  edit("b\n");
  conversation.talk.finish(at("09:02:00"));
  await conversation.poll("09:02:10");
  conversation.talk.work(at("09:05:00"), "check");
  await conversation.poll("09:05:10");
  expect(await end(conversation)).toEqual(["ready"]);
});

describe.each(AGENTS)("a %s run read after a pause that nobody watched", (agent) => {
  /** A colleague's commit deletes a test while the daemon is off or asleep. */
  const pull = (): void => {
    git("12:30:00", "rm", "-q", "sum.test.ts");
    git("12:30:00", "commit", "-qm", "theirs");
  };
  const secondRun = async (conversation: Conversation): Promise<string[]> => {
    conversation.talk.prompt(at("15:00:00"));
    edit("c\n");
    conversation.talk.work(at("15:05:00"));
    await conversation.poll("15:05:10");
    return end(conversation, "15");
  };

  it("is not inspected when it follows a run that ended while the daemon was off", async () => {
    const conversation = begin(agent);
    conversation.talk.prompt(at("09:00:00"));
    edit("b\n");
    conversation.talk.work(at("09:05:00"));
    pull();
    expect(await secondRun(conversation)).toEqual(["not inspected"]);
  });

  it("is not inspected when the machine slept until the next prompt", async () => {
    const conversation = await run(agent);
    pull();
    expect(await secondRun(conversation)).toEqual(["not inspected"]);
  });

  it("is not blamed for the pause after a question", async () => {
    const conversation = begin(agent);
    conversation.talk.prompt(at("09:00:00"));
    pull();
    expect(await secondRun(conversation)).toEqual(["ready"]);
  });
});

it("a question that nobody saw end does not leave the runs after it uninspected", async () => {
  for (const agent of AGENTS) {
    const conversation = await run(agent, undefined, agent);
    await end(conversation);
    git("09:50:00", "commit", "-qam", `mine, ${agent}`);
    conversation.talk.prompt(at("11:05:00"));
    await conversation.poll("11:05:10");
    writeTest(SKIPPED);
    git("12:30:00", "commit", "-qam", "theirs");
    expect(await runAgain(conversation, "15", () => edit("c\n"))).toEqual(["ready", "ready"]);
    writeTest(TEST);
    git("16:00:00", "commit", "-qam", "back");
  }
});
