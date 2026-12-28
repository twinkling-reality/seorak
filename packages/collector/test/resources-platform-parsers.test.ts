/*
 * The pure parsers and the one spawn helper under the platform adapters (ADR
 * 011 decision 5): lsof field output, the ps table, /proc/net/tcp, and
 * runCapture's argv-only, minimal-environment, timeout and byte-cap rules.
 */
import { EventEmitter, getEventListeners } from "node:events";
import { MACHINE_COMMAND_DESCRIPTOR_PATTERN } from "@seorak/types";
import { afterEach, describe, expect, test, vi } from "vitest";
import { killLiveToolGroups, liveToolGroupCount, runCapture } from "../src/resources/platform/exec.ts";

const spawnHook = vi.hoisted(() => ({
  next: null as (() => unknown) | null,
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: (...args: Parameters<typeof actual.spawn>) => {
      const factory = spawnHook.next;
      spawnHook.next = null;
      if (factory !== null) return factory() as ReturnType<typeof actual.spawn>;
      return actual.spawn(...args);
    },
  };
});

afterEach(() => {
  spawnHook.next = null;
  vi.restoreAllMocks();
});
import { platformAdapter } from "../src/resources/platform/index.ts";
import { LSOF_READINGS_MAX, lsofNameReadings, parseLsofFiles, parseLsofListen } from "../src/resources/platform/lsof.ts";
import { parseListening } from "../src/resources/platform/proc-net.ts";
import { parsePsNames, parsePsTable } from "../src/resources/platform/ps.ts";
import { foldedSnapshot, isWithin, processesUnder, type ProcessSnapshot } from "../src/resources/platform/types.ts";
import { folded } from "../src/resources/protection.ts";

const nul = (...tokens: string[]) => tokens.map((token) => `${token}\0`).join("");

describe("parseLsofFiles", () => {
  test("reads cwd, program text and numbered open files per pid from -F0 output", () => {
    const out = parseLsofFiles(
      nul("p101", "fcwd", "n/work/repo", "ftxt", "n/work/repo/bin/tool", "fmem", "n/usr/lib/dyld") +
        nul("f3", "n/work/repo/out.log", "f4", "n127.0.0.1:5000", "f5", "n/work/repo/../repo/x") +
        nul("p202", "fcwd", "n/", "f7", "n/elsewhere/file"),
    )!;
    expect(out.cwd).toEqual(new Map([[101, "/work/repo"]]));
    expect(out.text).toEqual(new Map([[101, ["/work/repo/bin/tool"]]]));
    expect(out.open).toEqual(
      new Map([
        [101, ["/work/repo/out.log", "/work/repo/x"]],
        [202, ["/elsewhere/file"]],
      ]),
    );
  });

  test("keeps only names under the caller's roots, but always keeps the working directory", () => {
    const out = parseLsofFiles(
      nul("p9", "fcwd", "n/home/u", "f3", "n/home/u/a", "f4", "n/scan/root/b", "ftxt", "n/usr/bin/x"),
      (name) => isWithin(name, "/scan/root"),
    )!;
    expect(out.cwd.get(9)).toBe("/home/u");
    expect(out.open.get(9)).toEqual(["/scan/root/b"]);
    expect(out.text.has(9)).toBe(false);
  });

  test("accepts newline field output and ignores garbage", () => {
    const out = parseLsofFiles("p12\nfcwd\nn/a/b\nf3\nn/a/b/c\npnotapid\nf4\nn/x\n")!;
    expect(out.cwd.get(12)).toBe("/a/b");
    expect(out.open.get(12)).toEqual(["/a/b/c"]);
    expect([...out.open.keys()]).toEqual([12]);
  });
});

describe("re-check of e5c4a4b1, B2: a name lsof escapes is read as the name on disk", () => {
  // As lsof 4.91 on macOS 26.7.3 printed them on 2026-12-09, for names the audit and this lane made and held open. The
  // adapter runs lsof under LC_ALL=C, where every byte above 0x7f is escaped; under a UTF-8 locale printable characters
  // come through raw and only the rest are escaped. A control character prints in caret notation, which a literal caret
  // followed by the same character also prints as.
  const C_LOCALE: Array<[string, string]> = [
    ["live-caf\\xc3\\xa9", "live-caf\u00e9"],
    ["live-nfd-e\\xcc\\x81", "live-nfd-e\u0301"],
    ["live-emoji-\\xf0\\x9f\\x98\\x80", "live-emoji-\u{1F600}"],
    ["live-tab\\tx", "live-tab\tx"],
    ["live-nl\\nx", "live-nl\nx"],
    ["live-cr\\rx", "live-cr\rx"],
    ["live-bs\\bx", "live-bs\bx"],
    ["live-ff\\fx", "live-ff\fx"],
    ["live-back\\\\slash", "live-back\\slash"],
    ["live-lit\\\\x41", "live-lit\\x41"],
    ["live-del\\x7fx", "live-del\u007fx"],
    ["live-bom\\xef\\xbb\\xbfx", "live-bom\ufeffx"],
    ["live-sp ace", "live-sp ace"],
  ];
  const UTF8_LOCALE: Array<[string, string]> = [
    ["live-caf\u00e9", "live-caf\u00e9"],
    ["live-nfd-e\u0301", "live-nfd-e\u0301"],
    ["live-emoji-\u{1F600}", "live-emoji-\u{1F600}"],
    ["live-tab\\tx", "live-tab\tx"],
    ["live-back\\\\slash", "live-back\\slash"],
    ["live-lit\\\\x41", "live-lit\\x41"],
    ["live-nel\\xc2\\x85x", "live-nel\u0085x"],
    ["live-bom\\xef\\xbb\\xbfx", "live-bom\ufeffx"],
  ];

  for (const [locale, table] of [["C", C_LOCALE], ["UTF-8", UTF8_LOCALE]] as const) {
    test(`in the ${locale} locale, each name decodes to one reading, and a process in it or with a file open in it is inside it`, () => {
      for (const [printed, disk] of table) {
        expect(lsofNameReadings(`/t/${printed}/f`), printed).toEqual([`/t/${disk}/f`]);
        const files = parseLsofFiles(nul("p7", `fcwd`, `n/t/${printed}`, "p8", "f3", `n/t/${printed}/f`, "ftxt", `n/t/${printed}/bin`))!;
        expect(files.cwd.get(7), printed).toBe(`/t/${disk}`);
        expect(files.open.get(8), printed).toEqual([`/t/${disk}/f`]);
        const snapshot: ProcessSnapshot = { takenAtMs: 0, processes: [], ...files };
        expect(processesUnder(snapshot, `/t/${disk}`).map((use) => [use.pid, use.how]), printed).toEqual([[7, ["cwd"]], [8, ["open", "text"]]]);
      }
    });
  }

  test("caret notation reads both ways, and a name is inside a root when either reading is", () => {
    // Every control character caret notation can name, and DEL, which another lsof may print as ^?. No name holds NUL,
    // so ^@ is only itself.
    for (let code = 1; code < 32; code += 1) {
      const letter = String.fromCharCode(code + 64);
      expect(lsofNameReadings(`/t/a^${letter}z`), letter).toEqual([`/t/a^${letter}z`, `/t/a${String.fromCharCode(code)}z`]);
    }
    expect(lsofNameReadings("/t/a^?z")).toEqual(["/t/a^?z", "/t/a\u007fz"]);
    expect(lsofNameReadings("/t/a^@z")).toEqual(["/t/a^@z"]);
    // A caret before anything else is only a caret.
    expect(lsofNameReadings("/t/a^ab^1^")).toEqual(["/t/a^ab^1^"]);
    // Overlapping: each split is a reading.
    expect(lsofNameReadings("/t/^^A")).toEqual(["/t/^^A", "/t/^\u0001", "/t/\u001eA"]);

    const files = parseLsofFiles(nul("p7", "fcwd", "n/t/live-c^Ax", "p8", "f3", "n/t/live-c^Bx/f"))!;
    const snapshot: ProcessSnapshot = { takenAtMs: 0, processes: [], ...files };
    expect(files.cwd.get(7)).toBe("/t/live-c^Ax");
    expect(files.cwdAlso.get(7)).toEqual(["/t/live-c\u0001x"]);
    expect(files.open.get(8)).toEqual(["/t/live-c^Bx/f", "/t/live-c\u0002x/f"]);
    for (const [root, pids] of [["/t/live-c^Ax", [7]], ["/t/live-c\u0001x", [7]], ["/t/live-c^Bx", [8]], ["/t/live-c\u0002x", [8]], ["/t/live-c", []]] as const) {
      expect(processesUnder(snapshot, root).map((use) => use.pid), root).toEqual(pids);
    }
  });

  test("the caller's roots keep a name when any of its readings is under one", () => {
    const files = parseLsofFiles(nul("p9", "f3", "n/scan/live-c^Ax/f", "f4", "n/scan/live-caf\\xc3\\xa9/g", "f5", "n/else/h"), (name) =>
      ["/scan/live-c\u0001x", "/scan/live-caf\u00e9"].some((root) => isWithin(name, root)),
    )!;
    expect(files.open.get(9)).toEqual(["/scan/live-c\u0001x/f", "/scan/live-caf\u00e9/g"]);
  });

  test(`a name with more than ${LSOF_READINGS_MAX} readings leaves the snapshot unknown, since no reading can be ruled out`, () => {
    const many = "^A".repeat(Math.ceil(Math.log2(LSOF_READINGS_MAX)) + 1);
    expect(lsofNameReadings(`/t/${many}`)).toBeNull();
    expect(lsofNameReadings(`/t/${"^A".repeat(Math.log2(LSOF_READINGS_MAX))}`)).toHaveLength(LSOF_READINGS_MAX);
    expect(parseLsofFiles(nul("p7", "f3", `n/else/${many}`))).toBeNull();
    expect(parseLsofFiles(nul("p7", "fcwd", `n/else/${many}`))).toBeNull();
  });
});

describe("parseLsofListen", () => {
  test("reads pid, port and address, once each", () => {
    const ports = parseLsofListen(
      nul("p50", "f10", "n127.0.0.1:5173", "f11", "n[::1]:5173", "f12", "n*:8080", "f13", "n*:8080") +
        nul("p51", "f3", "nlocalhost:99999", "f4", "n10.0.0.2:3000"),
    );
    expect(ports).toEqual([
      { pid: 50, port: 5173, address: "127.0.0.1" },
      { pid: 50, port: 5173, address: "::1" },
      { pid: 50, port: 8080, address: "*" },
      { pid: 51, port: 3000, address: "10.0.0.2" },
    ]);
  });
});

describe("parseListening (/proc/net/tcp)", () => {
  const header =
    "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";
  test("keeps listening sockets with their inode, and decodes both families", () => {
    const tcp = [
      header,
      "   0: 0100007F:1435 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 41234 1 0000000000000000 100 0 0 10 0",
      "   1: 0100007F:1F90 0100007F:D431 01 00000000:00000000 00:00000000 00000000  1000        0 41235 1 0000000000000000 20 4 30 10 -1",
      "   2: 00000000:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 0 1 0000000000000000 100 0 0 10 0",
    ].join("\n");
    expect(parseListening(tcp, 4)).toEqual([{ inode: 41234, port: 5173, address: "127.0.0.1" }]);
    const tcp6 = [
      header,
      "   0: 00000000000000000000000001000000:1F90 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 51000 1 0000000000000000 100 0 0 10 0",
    ].join("\n");
    expect(parseListening(tcp6, 6)).toEqual([{ inode: 51000, port: 8080, address: "0:0:0:0:0:0:0:1" }]);
  });
});

describe("parsePsTable", () => {
  test("reads pid, parent, user, memory and start time, and keeps only a sanitized command", () => {
    const now = Date.parse("2026-12-06T12:00:00.000Z");
    const names = parsePsNames("  101 node\n  202 Google Chrome He\n");
    const rows = parsePsTable(
      [
        "  101     1   501  20480    01:30 node /secret/path/server.js --token=abc",
        "  202   101   501   1024 1-00:00:00 /Applications/x.app/Contents/MacOS/x",
        "  bad line",
        "  303     1   501    100   nonsense node x",
      ].join("\n"),
      names,
      now,
    );
    expect(rows.map((row) => [row.pid, row.ppid, row.uid, row.rssBytes, row.startedAtMs])).toEqual([
      [101, 1, 501, 20_971_520, now - 90_000],
      [202, 101, 501, 1_048_576, now - 86_400_000],
    ]);
    for (const row of rows) {
      expect(row.command).toMatch(MACHINE_COMMAND_DESCRIPTOR_PATTERN);
      expect(row.command).not.toContain("secret");
      expect(row.command).not.toContain("token");
    }
  });
});

describe("parsePsTable process flags", () => {
  test("marks shells, and stdio MCP servers by the capacity check's own matcher", () => {
    const now = Date.parse("2026-12-06T12:00:00.000Z");
    const stdout = [
      "  10     1   501  1000 01:00:00 /usr/local/bin/claude --output-format stream-json",
      "  11    10   501  1000    05:00 node /x/node_modules/.bin/mcp-server-fetch",
      "  12    10   501  1000    00:10 node /x/node_modules/.bin/mcp-server-fetch",
      "  13    10   501  1000    05:00 /bin/zsh -c npx something-mcp",
      "  14    99   501  1000    05:00 node /x/context7-mcp",
      "  15    10   501  1000    05:00 node /x/vite.js",
    ].join("\n");
    const rows = parsePsTable(stdout, new Map(), now, () => new Set([10]));
    const flags = Object.fromEntries(rows.map((row) => [row.pid, [row.shell, row.stdioMcpServer]]));
    expect(flags).toEqual({
      10: [false, false],
      11: [false, true],
      12: [false, false], // under a minute: a tool call, not a server
      13: [true, false],
      14: [false, false], // its parent is no session host
      15: [false, false],
    });
    // With no session hosts known, nothing is a stdio MCP server.
    expect(parsePsTable(stdout, new Map(), now).some((row) => row.stdioMcpServer)).toBe(false);
  });

  test("U-B1 part 2: asks for the session hosts once, with every row read and none marked, and marks only the children of the hosts it answers", () => {
    const now = Date.parse("2026-12-06T12:00:00.000Z");
    const stdout = [
      "  10     1   501  1000 01:00:00 /usr/local/bin/claude --output-format stream-json",
      "  11    10   501  1000    05:00 node /x/node_modules/.bin/mcp-server-fetch",
      "  20     1   501  1000 01:00:00 node /x/stranger.js",
      "  21    20   501  1000    05:00 node /x/context7-mcp",
    ].join("\n");
    const asked: Array<{ pids: number[]; starts: number[]; marked: number }> = [];
    const rows = parsePsTable(stdout, new Map(), now, (table) => {
      asked.push({
        pids: table.map((row) => row.pid),
        starts: table.map((row) => row.startedAtMs),
        marked: table.filter((row) => row.stdioMcpServer).length,
      });
      // The host at 20 is a reused pid the caller ruled out: only 10 runs as a session host.
      return new Set([10]);
    });
    expect(asked).toEqual([{ pids: [10, 11, 20, 21], starts: [now - 3_600_000, now - 300_000, now - 3_600_000, now - 300_000], marked: 0 }]);
    expect(rows.filter((row) => row.stdioMcpServer).map((row) => row.pid)).toEqual([11]);
    // An empty table asks too, so the caller always learns its hosts from the one read.
    let emptyAsked = 0;
    expect(
      parsePsTable("", new Map(), now, () => {
        emptyAsked += 1;
        return new Set();
      }),
    ).toEqual([]);
    expect(emptyAsked).toBe(1);
  });
});

describe("processesUnder", () => {
  test("names each process holding a path by working directory, program text or open file", () => {
    const snapshot: ProcessSnapshot = {
      takenAtMs: 0,
      processes: [
        { pid: 7, ppid: 1, uid: 501, startedAtMs: 123, command: "node", rssBytes: 0, shell: false, stdioMcpServer: false },
      ],
      cwd: new Map([
        [7, "/w/repo/sub"],
        [8, "/w/repo-other"],
      ]),
      text: new Map([[9, ["/w/repo/bin/x"]]]),
      open: new Map([[7, ["/w/repo/log"]]]),
    };
    expect(processesUnder(snapshot, "/w/repo")).toEqual([
      { pid: 7, startedAtMs: 123, command: "node", how: ["cwd", "open"] },
      { pid: 9, startedAtMs: null, command: null, how: ["text"] },
    ]);
  });

  test("re-check of 362068bc, S3: a snapshot's names are folded once, however many rows ask, past the folded memo's size", () => {
    // More distinct names than the memo keeps, as the audit's 70,000 and 150,000 name tables have.
    const count = 70_000;
    const snapshot: ProcessSnapshot = {
      takenAtMs: 0,
      processes: [],
      cwd: new Map([[1, "/w/Repo"]]),
      cwdAlso: new Map([[1, ["/w/r\u00e9po"]]]),
      text: new Map([[2, ["/w/repo/bin/x"]]]),
      open: new Map([[3, Array.from({ length: count }, (_, index) => `/w/other/F-${index}`)]]),
    };
    const once = foldedSnapshot(snapshot);
    expect(foldedSnapshot(snapshot)).toBe(once);
    expect(once.keys.length).toBe(count + 3);
    expect([once.keys[0], once.keys[1], once.keys[2], once.keys.at(-1)]).toEqual(["/w/repo", folded("/w/r\u00e9po"), "/w/repo/bin/x", `/w/other/f-${count - 1}`]);
    expect([once.pids[1], once.hows[1], once.hows[2], once.hows.at(-1)]).toEqual([1, "cwd", "text", "open"]);
    expect(processesUnder(snapshot, "/w/repo").map((use) => [use.pid, use.how])).toEqual([[1, ["cwd"]], [2, ["text"]]]);
    // Later rows fold their own path and nothing of the snapshot's.
    const normalize = vi.spyOn(String.prototype, "normalize");
    try {
      for (const root of ["/w/REPO", "/w/other/f-69999", "/w/R\u00c9PO"]) processesUnder(snapshot, root);
      expect(normalize.mock.calls.length).toBeLessThanOrEqual(3 * 2);
    } finally {
      normalize.mockRestore();
    }
    expect(processesUnder(snapshot, "/W/OTHER/F-69999").map((use) => use.pid)).toEqual([3]);
    expect(processesUnder(snapshot, "/w/R\u00c9PO").map((use) => use.pid)).toEqual([1]);
  });

  test("compares folded, on every platform and volume: another case or Unicode form of the path still holds it", () => {
    const snapshot: ProcessSnapshot = {
      takenAtMs: 0,
      processes: [],
      cwd: new Map([
        [7, "/W/Repo/sub"],
        [8, "/w/REPO-other"],
      ]),
      text: new Map([[9, ["/w/caf\u00e9/bin/x"]]]),
      open: new Map([[10, ["/W/REPO/"]]]),
    };
    expect(processesUnder(snapshot, "/w/repo").map((use) => [use.pid, use.how])).toEqual([
      [7, ["cwd"]],
      [10, ["open"]],
    ]);
    expect(processesUnder(snapshot, "/W/CAFE\u0301").map((use) => use.pid)).toEqual([9]);
    // A prefix that is not a parent is still not inside, in any case.
    expect(processesUnder(snapshot, "/w/rep")).toEqual([]);
  });

  test("isWithin stays exact: labels and attribution compare names as stored", () => {
    expect(isWithin("/w/Repo/x", "/w/repo")).toBe(false);
    expect(isWithin("/w/repo/x", "/w/repo")).toBe(true);
  });
});

describe("runCapture", () => {
  test("passes argv as given and a minimal environment, never the caller's", async () => {
    process.env.SEORAK_RESOURCES_TEST_SECRET = "leak";
    try {
      const result = await runCapture("/bin/sh", ["-c", 'printf "%s|%s|%s|%s" "$1" "$LC_ALL" "$PATH" "${SEORAK_RESOURCES_TEST_SECRET:-none}"', "sh", "a b;c"], {
        timeoutMs: 5_000,
      });
      expect(result?.status).toBe(0);
      const [arg, locale, path, secret] = result!.stdout.split("|");
      expect(arg).toBe("a b;c");
      expect(locale).toBe("C");
      expect(path).toBe("/usr/bin:/bin:/usr/sbin:/sbin");
      expect(secret).toBe("none");
    } finally {
      delete process.env.SEORAK_RESOURCES_TEST_SECRET;
    }
  });

  test("adds only the variables a caller names, which can never replace PATH or HOME", async () => {
    const result = await runCapture("/bin/sh", ["-c", 'printf "%s|%s|%s" "$GIT_OPTIONAL_LOCKS" "$PATH" "$HOME"'], {
      timeoutMs: 5_000,
      env: { GIT_OPTIONAL_LOCKS: "0", PATH: "/evil", HOME: "/evil" },
    });
    const [locks, path, home] = result!.stdout.split("|");
    expect(locks).toBe("0");
    expect(path).toBe("/usr/bin:/bin:/usr/sbin:/sbin");
    expect(home).not.toBe("/evil");
  });

  test("takes an answer that was there before the limit, also when this thread was busy past it", async () => {
    const asked = runCapture("/bin/sh", ["-c", "echo in time"], { timeoutMs: 150 });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    expect(await asked).toEqual({ status: 0, stdout: "in time\n" });
  });

  test("takes the whole of an answer that was too long to be handed over while this thread was busy", async () => {
    const asked = runCapture("/bin/sh", ["-c", "head -c 2000000 /dev/zero"], { timeoutMs: 150 });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    expect((await asked)?.stdout.length).toBe(2_000_000);
  });

  test("gives up soon after the limit on a tool that never stops printing", async () => {
    const begun = performance.now();
    const asked = runCapture("/bin/sh", ["-c", "while :; do echo more; sleep 0.002; done"], { timeoutMs: 150 });
    expect(await asked).toBeNull();
    expect(performance.now() - begun).toBeLessThan(2_000);
    expect(liveToolGroupCount()).toBe(0);
  });

  test("says that the limit was why there is no answer, and only then", async () => {
    let limits = 0;
    const ask = (script: string, timeoutMs: number) =>
      runCapture("/bin/sh", ["-c", script], { timeoutMs, onLimit: () => { limits += 1; } });
    expect(await ask("kill -9 $$", 5_000)).toBeNull();
    expect(limits).toBe(0);
    expect(await ask("exec sleep 30", 100)).toBeNull();
    expect(limits).toBe(1);
  });

  test("says what the tool said of a failure only when asked, and no more than 4 KB of it", async () => {
    const script = "echo out; i=0; while [ $i -lt 300 ]; do echo 'why it failed, in words' >&2; i=$((i+1)); done; exit 44";
    const asked = await runCapture("/bin/sh", ["-c", script], { timeoutMs: 5_000, withStderr: true });
    expect(asked).toMatchObject({ status: 44, stdout: "out\n" });
    expect(asked!.stderr).toMatch(/^why it failed, in words\n/);
    expect(asked!.stderr).toHaveLength(4_096);
    expect(await runCapture("/bin/sh", ["-c", script], { timeoutMs: 5_000 })).toEqual({ status: 44, stdout: "out\n" });
  });

  test("feeds stdin and reports a non-zero exit as a status", async () => {
    const result = await runCapture("/bin/sh", ["-c", "cat; exit 3"], { timeoutMs: 5_000, input: "hi" });
    expect(result).toEqual({ status: 3, stdout: "hi" });
  });

  test("a timeout, an output over the cap, or a missing tool is null", async () => {
    expect(await runCapture("/bin/sleep", ["5"], { timeoutMs: 100 })).toBeNull();
    expect(liveToolGroupCount()).toBe(0);
    expect(await runCapture("/usr/bin/yes", [], { timeoutMs: 5_000, maxBytes: 1_000 })).toBeNull();
    expect(liveToolGroupCount()).toBe(0);
    expect(await runCapture("/nonexistent/tool", [], { timeoutMs: 1_000 })).toBeNull();
    expect(liveToolGroupCount()).toBe(0);
  });

  test("an abort kills the tool that is running and keeps the next one from starting", async () => {
    const stop = new AbortController();
    const signals = vi.spyOn(process, "kill");
    const finished = await runCapture("/bin/sh", ["-c", "printf ok"], { timeoutMs: 5_000, signal: stop.signal });
    expect(finished).toEqual({ status: 0, stdout: "ok" });
    expect(getEventListeners(stop.signal, "abort")).toHaveLength(0);

    const running = runCapture("/bin/sleep", ["5"], { timeoutMs: 5_000, signal: stop.signal });
    expect(liveToolGroupCount()).toBe(1);
    stop.abort();
    expect(liveToolGroupCount()).toBe(0);
    expect(signals.mock.calls).toEqual([[expect.any(Number), "SIGKILL"]]);
    expect(await running).toBeNull();

    spawnHook.next = () => {
      throw new Error("started a tool after the abort");
    };
    expect(await runCapture("/bin/sh", ["-c", "printf ok"], { timeoutMs: 5_000, signal: stop.signal })).toBeNull();
    expect(spawnHook.next).not.toBeNull();
    // Not aborted, and it cannot start: null as well, not an error.
    expect(await runCapture("/bin/sh", [], { timeoutMs: 5_000, signal: new AbortController().signal })).toBeNull();
    expect(spawnHook.next).toBeNull();
    signals.mockRestore();
  });

  test("tracks live tool groups cleanly, clears liveGroups in killLiveToolGroups, and guards abandon against repeat or post-settle kills (N8)", async () => {
    // 1. Normal exit leaves zero live groups.
    const ok = await runCapture("/bin/sh", ["-c", "printf ok"], { timeoutMs: 5_000 });
    expect(ok).toEqual({ status: 0, stdout: "ok" });
    expect(liveToolGroupCount()).toBe(0);

    // 2. Real detached child: killLiveToolGroups kills it once, clears liveGroups, and a second call sends no signal.
    const realKill = process.kill.bind(process);
    const killSpy = vi.spyOn(process, "kill").mockImplementation((pid: number, signal?: string | number) => {
      return realKill(pid, signal);
    });
    const pending = runCapture("/bin/sleep", ["5"], { timeoutMs: 5_000 });
    expect(liveToolGroupCount()).toBe(1);
    killLiveToolGroups();
    expect(liveToolGroupCount()).toBe(0);
    expect(killSpy).toHaveBeenCalledTimes(1);
    const firstKilledPid = killSpy.mock.calls[0]![0];
    expect(firstKilledPid).toBeLessThan(0);
    killLiveToolGroups();
    expect(killSpy).toHaveBeenCalledTimes(1);
    expect(await pending).toBeNull();
    expect(liveToolGroupCount()).toBe(0);
    killSpy.mockRestore();

    // Helper for deterministic synthetic child processes (never spawns a real process or signals a real OS PGID).
    const makeFakeChild = (pid: number) => {
      const child = new EventEmitter() as EventEmitter & {
        pid: number;
        stdout: EventEmitter & { destroyed: boolean; destroy: () => void };
        stdin: EventEmitter & { end: () => void };
      };
      child.pid = pid;
      const stdout = new EventEmitter() as EventEmitter & { destroyed: boolean; destroy: () => void };
      stdout.destroyed = false;
      stdout.destroy = () => {
        stdout.destroyed = true;
      };
      const stdin = new EventEmitter() as EventEmitter & { end: () => void };
      stdin.end = () => undefined;
      child.stdout = stdout;
      child.stdin = stdin;
      return child;
    };

    const syntheticKills: Array<[number, string | number | undefined]> = [];
    vi.spyOn(process, "kill").mockImplementation((pid: number, signal?: string | number) => {
      syntheticKills.push([pid, signal]);
      return true;
    });

    // 3. When killLiveToolGroups already removed the group while unsettled, abandon does not signal that group again.
    const childA = makeFakeChild(888_881);
    spawnHook.next = () => childA;
    const runA = runCapture("/bin/fake-a", [], { timeoutMs: 5_000 });
    expect(liveToolGroupCount()).toBe(1);
    killLiveToolGroups();
    expect(liveToolGroupCount()).toBe(0);
    expect(syntheticKills).toEqual([[-888_881, "SIGKILL"]]);
    // Late error invokes abandon() while settled === false and liveGroups.has(888_881) === false.
    childA.emit("error", new Error("late error"));
    expect(await runA).toBeNull();
    expect(syntheticKills).toEqual([[-888_881, "SIGKILL"]]);
    expect(childA.stdout.destroyed).toBe(true);

    // 4. After settled === true, a late abandon() returns immediately and never kills a recycled PGID in liveGroups.
    syntheticKills.length = 0;
    const childB1 = makeFakeChild(888_882);
    spawnHook.next = () => childB1;
    const runB1 = runCapture("/bin/fake-b1", [], { timeoutMs: 5_000 });
    childB1.emit("close", 0, null);
    expect(await runB1).toEqual({ status: 0, stdout: "" });
    expect(liveToolGroupCount()).toBe(0);

    // A new tool reuses the exact same PID (888_882) and is now live in liveGroups.
    const childB2 = makeFakeChild(888_882);
    spawnHook.next = () => childB2;
    const runB2 = runCapture("/bin/fake-b2", [], { timeoutMs: 5_000 });
    expect(liveToolGroupCount()).toBe(1);

    // Late error on already-settled childB1 must NOT signal childB2's live group or destroy childB1.stdout.
    childB1.emit("error", new Error("post-close error"));
    expect(syntheticKills).toEqual([]);
    expect(childB1.stdout.destroyed).toBe(false);
    expect(liveToolGroupCount()).toBe(1);

    // Cleanly settle childB2.
    childB2.emit("close", 0, null);
    expect(await runB2).toEqual({ status: 0, stdout: "" });
    expect(liveToolGroupCount()).toBe(0);
  });
});

describe("platformAdapter", () => {
  test("darwin and linux have adapters, anything else has none", () => {
    expect(platformAdapter("darwin")?.platform).toBe("darwin");
    expect(platformAdapter("darwin")?.bytesBasis).toBe("apfs_private");
    expect(platformAdapter("linux")?.platform).toBe("linux");
    expect(platformAdapter("linux")?.bytesBasis).toBe("allocated_unshared");
    expect(platformAdapter("win32")).toBeNull();
  });
});
