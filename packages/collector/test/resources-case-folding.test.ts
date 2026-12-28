/*
 * Whether a volume folds case (U6b3b): an lstat of one folder's name with its
 * ASCII case swapped, once a device a classify pass. Only the sites that take
 * two spellings for one place ask it. The fixture runs in a fresh temp dir
 * this file removes; every other case runs against a fake lstat.
 */
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createCaseLookup, foldsEverywhere, placeWithin, samePlace, swapAsciiCase, type CaseProbeStat } from "../src/resources/case-folding.ts";

let dir = "";

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "seorak-resources-case-")));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface FakeEntry {
  dev: number;
  ino: number;
  dir?: boolean;
  /** A symbolic link: lstat reads the link itself, on the device it sits on. */
  link?: boolean;
}

/**
 * A fake lstat over `entries`, recording every path it is asked. On a device
 * listed in `folding`, a spelling that differs only in ASCII case finds the
 * stored entry. A value of "throw" fails the call as EACCES would.
 */
function fakeLstat(entries: Record<string, FakeEntry | "throw">, folding: readonly number[] = []) {
  const asked: string[] = [];
  const lower = new Map(Object.entries(entries).map(([path, entry]) => [path.toLowerCase(), entry]));
  const lstat = (path: string): CaseProbeStat | undefined => {
    asked.push(path);
    let entry = entries[path];
    if (entry === undefined) {
      const twin = lower.get(path.toLowerCase());
      if (twin !== undefined && twin !== "throw" && folding.includes(twin.dev)) entry = twin;
    }
    if (entry === "throw") throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    if (entry === undefined) return undefined;
    const found = entry;
    return { dev: BigInt(found.dev), ino: BigInt(found.ino), isDirectory: () => found.dir === true, isSymbolicLink: () => found.link === true };
  };
  return { lstat, asked };
}

const open = () => false;

describe("the probe on the real temp volume", () => {
  test("answers what the volume does with a folder held in one spelling", () => {
    const folder = join(dir, "CaseProbe");
    mkdirSync(join(folder, "Inner"), { recursive: true });
    writeFileSync(join(folder, "Inner", "File.txt"), "x");
    // Held in one spelling only, the swapped one exists exactly when the volume folds case.
    const folds = existsSync(join(dir, "cASEpROBE"));
    const platform = process.platform === "linux" ? "linux" : "darwin";
    // On Linux a folding answer is unknown (re-check of 362068bc, S4).
    const expected = folds && platform === "linux" ? null : folds;
    const lookup = createCaseLookup({ platform, isPrivacyProtected: open });
    expect(lookup(folder)).toBe(expected);
    // A file, and a path not there yet, answer for the folder that holds them.
    expect(createCaseLookup({ platform, isPrivacyProtected: open })(join(folder, "Inner", "File.txt"))).toBe(expected);
    expect(createCaseLookup({ platform, isPrivacyProtected: open })(join(folder, "Inner", "not-yet", "there"))).toBe(expected);
  });
});

describe("the probe's answers", () => {
  test("the swapped spelling finding the same folder folds; finding nothing or another entry does not", () => {
    const folding = fakeLstat({ "/v": { dev: 1, ino: 1, dir: true }, "/v/Work": { dev: 1, ino: 2, dir: true } }, [1]);
    expect(createCaseLookup({ platform: "darwin", lstat: folding.lstat, isPrivacyProtected: open })("/v/Work")).toBe(true);
    expect(folding.asked).toContain("/v/wORK");

    const missing = fakeLstat({ "/v": { dev: 1, ino: 1, dir: true }, "/v/Work": { dev: 1, ino: 2, dir: true } });
    expect(createCaseLookup({ platform: "darwin", lstat: missing.lstat, isPrivacyProtected: open })("/v/Work")).toBe(false);

    const twins = fakeLstat({ "/v": { dev: 1, ino: 1, dir: true }, "/v/Work": { dev: 1, ino: 2, dir: true }, "/v/wORK": { dev: 1, ino: 3, dir: true } });
    expect(createCaseLookup({ platform: "darwin", lstat: twins.lstat, isPrivacyProtected: open })("/v/Work")).toBe(false);
  });

  test("a file is never probed: two spellings of a file can be hard links to one inode on a volume that keeps case", () => {
    // Read as folding if the file were probed; the folder that holds it keeps case.
    const linked = fakeLstat({
      "/v": { dev: 1, ino: 1, dir: true },
      "/v/Work": { dev: 1, ino: 2, dir: true },
      "/v/Work/Notes": { dev: 1, ino: 9 },
      "/v/Work/nOTES": { dev: 1, ino: 9 },
    });
    expect(createCaseLookup({ platform: "darwin", lstat: linked.lstat, isPrivacyProtected: open })("/v/Work/Notes")).toBe(false);
    expect(linked.asked).not.toContain("/v/Work/nOTES");
    expect(linked.asked).toContain("/v/wORK");
  });

  test("a name with no ASCII letter is passed for the nearest folder above that has one", () => {
    const fake = fakeLstat({ "/v": { dev: 1, ino: 1, dir: true }, "/v/Work": { dev: 1, ino: 2, dir: true }, "/v/Work/2024": { dev: 1, ino: 3, dir: true } }, [1]);
    expect(createCaseLookup({ platform: "darwin", lstat: fake.lstat, isPrivacyProtected: open })("/v/Work/2024")).toBe(true);
    expect(fake.asked).toContain("/v/wORK");
  });

  test("a path not there yet answers for its nearest folder that is", () => {
    const fake = fakeLstat({ "/v": { dev: 1, ino: 1, dir: true }, "/v/Work": { dev: 1, ino: 2, dir: true } }, [1]);
    expect(createCaseLookup({ platform: "darwin", lstat: fake.lstat, isPrivacyProtected: open })("/v/Work/gone/deeper")).toBe(true);
  });

  test("unknown when the walk leaves the device, reaches the root, or a call fails", () => {
    // A mount root's own name is looked up on the device above it: never probed for the mount.
    const mount = fakeLstat({ "/": { dev: 1, ino: 1, dir: true }, "/Mount": { dev: 2, ino: 1, dir: true }, "/Mount/123": { dev: 2, ino: 2, dir: true } }, [1]);
    expect(createCaseLookup({ platform: "darwin", lstat: mount.lstat, isPrivacyProtected: open })("/Mount/123")).toBeNull();
    expect(mount.asked).not.toContain("/mOUNT");

    const bare = fakeLstat({ "/": { dev: 1, ino: 1, dir: true }, "/123": { dev: 1, ino: 2, dir: true } }, [1]);
    expect(createCaseLookup({ platform: "darwin", lstat: bare.lstat, isPrivacyProtected: open })("/123")).toBeNull();

    const denied = fakeLstat({ "/v": { dev: 1, ino: 1, dir: true }, "/v/Work": { dev: 1, ino: 2, dir: true }, "/v/wORK": "throw" });
    expect(createCaseLookup({ platform: "darwin", lstat: denied.lstat, isPrivacyProtected: open })("/v/Work")).toBeNull();

    const unreadable = fakeLstat({ "/v": "throw" });
    expect(createCaseLookup({ platform: "darwin", lstat: unreadable.lstat, isPrivacyProtected: open })("/v/Work")).toBeNull();

    expect(createCaseLookup({ platform: "darwin", lstat: fakeLstat({}).lstat, isPrivacyProtected: open })("relative/path")).toBeNull();
  });

  test("a folder gone between the two calls is unknown, never read as keeping case", () => {
    let calls = 0;
    const lstat = (path: string): CaseProbeStat | undefined => {
      calls += 1;
      if (path === "/v") return { dev: 1n, ino: 1n, isDirectory: () => true, isSymbolicLink: () => false };
      // There for the first look, gone for the swapped one and after.
      if (path === "/v/Work" && calls <= 2) return { dev: 1n, ino: 2n, isDirectory: () => true, isSymbolicLink: () => false };
      return undefined;
    };
    expect(createCaseLookup({ platform: "darwin", lstat, isPrivacyProtected: open })("/v/Work")).toBeNull();
  });

  test("a folder replaced between the two calls is unknown too", () => {
    let looks = 0;
    const lstat = (path: string): CaseProbeStat | undefined => {
      if (path === "/v") return { dev: 1n, ino: 1n, isDirectory: () => true, isSymbolicLink: () => false };
      if (path === "/v/Work") {
        looks += 1;
        return { dev: 1n, ino: looks === 1 ? 2n : 7n, isDirectory: () => true, isSymbolicLink: () => false };
      }
      return undefined;
    };
    expect(createCaseLookup({ platform: "darwin", lstat, isPrivacyProtected: open })("/v/Work")).toBeNull();
  });

  test("nothing the privacy guard protects is probed, nor anything inside it", () => {
    const fake = fakeLstat({ "/home": { dev: 1, ino: 1, dir: true }, "/home/Documents": { dev: 1, ino: 2, dir: true }, "/home/Documents/Thesis": { dev: 1, ino: 3, dir: true } }, [1]);
    const guarded = (path: string) => path === "/home/Documents" || path.startsWith("/home/Documents/");
    expect(createCaseLookup({ platform: "darwin", lstat: fake.lstat, isPrivacyProtected: guarded })("/home/Documents/Thesis")).toBeNull();
    expect(fake.asked.some((path) => path.toLowerCase().startsWith("/home/documents"))).toBe(false);
  });
});

describe("re-check of 362068bc", () => {
  test("S2: a folder renamed to its case twin between the two lstats is unknown, and the device is not taken to fold", () => {
    // A volume that keeps case: Racer exists; when the probe asks for rACER, Racer has just been renamed to rACER.
    let renamed = false;
    const lstat = (path: string): CaseProbeStat | undefined => {
      if (path === "/race") return { dev: 1n, ino: 1n, isDirectory: () => true, isSymbolicLink: () => false };
      if (path === "/race/rACER") {
        renamed = true;
        return { dev: 1n, ino: 2n, isDirectory: () => true, isSymbolicLink: () => false };
      }
      if (path === "/race/Racer" && !renamed) return { dev: 1n, ino: 2n, isDirectory: () => true, isSymbolicLink: () => false };
      if (path === "/race/Twin") return { dev: 1n, ino: 3n, isDirectory: () => true, isSymbolicLink: () => false };
      if (path === "/race/tWIN") return { dev: 1n, ino: 4n, isDirectory: () => true, isSymbolicLink: () => false };
      return undefined;
    };
    for (const platform of ["darwin", "linux"] as const) {
      renamed = false;
      const lookup = createCaseLookup({ platform, lstat, isPrivacyProtected: open });
      expect(lookup("/race/Racer"), platform).toBeNull();
      expect(lookup("/race/Twin"), platform).toBe(false);
      expect(samePlace(lookup, "/race/Twin/x", "/race/tWIN/x"), platform).toBe(false);
    }
  });

  test("S4: on Linux a folding answer is unknown, since casefold works per folder; keeping case is still known", () => {
    const folding = fakeLstat({ "/v": { dev: 1, ino: 1, dir: true }, "/v/Work": { dev: 1, ino: 2, dir: true } }, [1]);
    expect(createCaseLookup({ platform: "darwin", lstat: folding.lstat, isPrivacyProtected: open })("/v/Work")).toBe(true);
    expect(createCaseLookup({ platform: "linux", lstat: folding.lstat, isPrivacyProtected: open })("/v/Work")).toBeNull();
    const keeping = fakeLstat({ "/v": { dev: 1, ino: 1, dir: true }, "/v/Work": { dev: 1, ino: 2, dir: true } });
    expect(createCaseLookup({ platform: "linux", lstat: keeping.lstat, isPrivacyProtected: open })("/v/Work")).toBe(false);
    // h8's device: ~/games casefold, ~/work not. Asked first, games makes nothing on the device fold.
    const lookup = createCaseLookup({ platform: "linux", lstat: folding.lstat, isPrivacyProtected: open });
    expect(lookup("/v/Work")).toBeNull();
    expect(samePlace(lookup, "/v/Work/Twin", "/v/Work/tWIN")).toBe(false);
    expect(placeWithin(lookup, "/v/Work/tWIN/x", "/v/Work/Twin")).toBe(false);
  });

  test("N5: a path through a link into another device is unknown for that path only, not for the device it reaches", () => {
    const entries = {
      "/img": { dev: 2, ino: 1, dir: true },
      "/img/link": { dev: 2, ino: 2 },
      // Through the link, on the first device.
      "/img/link/Work": { dev: 1, ino: 7, dir: true },
      "/v": { dev: 1, ino: 1, dir: true },
      "/v/Work": { dev: 1, ino: 7, dir: true },
    };
    const fake = fakeLstat(entries, [1]);
    const lookup = createCaseLookup({ platform: "darwin", lstat: fake.lstat, isPrivacyProtected: open });
    expect(lookup("/img/link/Work")).toBeNull();
    expect(lookup("/v/Work")).toBe(true);
    expect(lookup("/img/link/Work")).toBeNull();
  });

  test("N2: two spellings are one place only where each folder they differ in is named on a device that folds", () => {
    // h8's mount shape: /cs keeps case, a folding volume is mounted at /cs/Dir/mnt, and /cs/dir links to /cs/Dir.
    const folds = (path: string) => /^\/cs\/[Dd]ir\/mnt(\/|$)/.test(path);
    const lookup = (path: string) => (folds(path) ? true : path === "/cs" || path === "/" ? false : null);
    expect(samePlace(lookup, "/cs/Dir/mnt/Build/x", "/cs/dir/mnt/Build/x")).toBe(false);
    expect(placeWithin(lookup, "/cs/dir/mnt/Build/x", "/cs/Dir/mnt/Build")).toBe(false);
    // Differing only inside the folding volume: one place.
    expect(samePlace(lookup, "/cs/Dir/mnt/Build/x", "/cs/Dir/mnt/build/X")).toBe(true);
    expect(placeWithin(lookup, "/cs/Dir/mnt/build/X", "/cs/Dir/mnt/Build")).toBe(true);
    // Each spelling's folder is asked: the path's and the root's (CF-PW-ONE), the first's and the second's.
    const yes = (...paths: string[]) => (path: string) => paths.includes(path);
    expect(samePlace(yes("/A"), "/A/Sub", "/A/sub")).toBe(true);
    expect(samePlace(yes("/A", "/a"), "/A/Sub", "/a/sub")).toBe(false);
    expect(samePlace(yes("/", "/A"), "/A/Sub", "/a/sub")).toBe(false);
    expect(samePlace(yes("/", "/a"), "/A/Sub", "/a/sub")).toBe(false);
    expect(samePlace(yes("/", "/A", "/a"), "/A/Sub", "/a/sub")).toBe(true);
    expect(placeWithin((path) => path === "/" || path === "/Root", "/Root/Sub/x", "/root/sub")).toBe(false);
    expect(placeWithin((path) => path === "/" || path === "/root", "/Root/Sub/x", "/root/sub")).toBe(false);
    expect(placeWithin((path) => path === "/" || path === "/root" || path === "/Root", "/Root/Sub/x", "/root/sub")).toBe(true);
  });
});

describe("re-check of 344c033c, B2: a folder that is itself a link decides nothing", () => {
  test("a link to a folder answers null, even into the same volume, so two spellings through it compare exactly", () => {
    mkdirSync(join(dir, "real", "Inner"), { recursive: true });
    symlinkSync(join(dir, "real"), join(dir, "link"));
    const platform = process.platform === "linux" ? "linux" : "darwin";
    const lookup = createCaseLookup({ platform, isPrivacyProtected: open });
    expect(lookup(join(dir, "link"))).toBeNull();
    // A path not there below the link climbs to the link, and answers null too.
    expect(createCaseLookup({ platform, isPrivacyProtected: open })(join(dir, "link", "not-yet"))).toBeNull();
    expect(samePlace(createCaseLookup({ platform, isPrivacyProtected: open }), join(dir, "link", "Inner"), join(dir, "link", "INNER"))).toBe(false);
  });

  test("shape B: a link on a folding volume into one that keeps case gives no answer, so two versions folders are never one place", () => {
    // ~/.local/share is a link on the folding system volume (dev 1) to a folder on a case-sensitive image (dev 2), which holds
    // Claude/versions (the launcher's target) and claude/versions (the row): two folders.
    const fake = fakeLstat(
      {
        "/h": { dev: 1, ino: 1, dir: true },
        "/h/.local": { dev: 1, ino: 2, dir: true },
        "/h/.local/share": { dev: 1, ino: 3, link: true },
        "/h/.local/share/Claude": { dev: 2, ino: 10, dir: true },
        "/h/.local/share/Claude/versions": { dev: 2, ino: 51, dir: true },
        "/h/.local/share/claude": { dev: 2, ino: 11, dir: true },
        "/h/.local/share/claude/versions": { dev: 2, ino: 49, dir: true },
      },
      [1],
    );
    const lookup = createCaseLookup({ platform: "darwin", lstat: fake.lstat, isPrivacyProtected: open });
    // The link's device answered first, on the same lookup, as a classify step asks (re-check of 344c033c, round 5, R5-N1).
    expect(lookup("/h/.local")).toBe(true);
    expect(lookup("/h/.local/share")).toBeNull();
    expect(samePlace(lookup, "/h/.local/share/Claude/versions", "/h/.local/share/claude/versions")).toBe(false);
    // The control: the launcher spelled as the versions are.
    expect(samePlace(lookup, "/h/.local/share/claude/versions", "/h/.local/share/claude/versions")).toBe(true);
    // The folder above the link still answers for its own device.
    expect(createCaseLookup({ platform: "darwin", lstat: fake.lstat, isPrivacyProtected: open })("/h/.local")).toBe(true);
  });
});

describe("what it costs", () => {
  test("one probe a device for the lookup's life, and each path's device looked up once", () => {
    const fake = fakeLstat(
      { "/v": { dev: 1, ino: 1, dir: true }, "/v/Work": { dev: 1, ino: 2, dir: true }, "/v/Work/Other": { dev: 1, ino: 3, dir: true } },
      [1],
    );
    const lookup = createCaseLookup({ platform: "darwin", lstat: fake.lstat, isPrivacyProtected: open });
    expect(lookup("/v/Work")).toBe(true);
    const afterFirst = fake.asked.length;
    // Another path on the same device costs one lstat for its device, and no probe.
    expect(lookup("/v/Work/Other")).toBe(true);
    expect(fake.asked.length).toBe(afterFirst + 1);
    // The same path again costs nothing.
    expect(lookup("/v/Work/Other")).toBe(true);
    expect(fake.asked.length).toBe(afterFirst + 1);
  });

  test("a new lookup probes again, so a later pass sees a device number reused by another volume", () => {
    const first = fakeLstat({ "/v": { dev: 1, ino: 1, dir: true }, "/v/Work": { dev: 1, ino: 2, dir: true } }, [1]);
    expect(createCaseLookup({ platform: "darwin", lstat: first.lstat, isPrivacyProtected: open })("/v/Work")).toBe(true);
    const second = fakeLstat({ "/v": { dev: 1, ino: 1, dir: true }, "/v/Work": { dev: 1, ino: 2, dir: true } });
    expect(createCaseLookup({ platform: "darwin", lstat: second.lstat, isPrivacyProtected: open })("/v/Work")).toBe(false);
  });
});

describe("helpers", () => {
  test("swaps ASCII letters only", () => {
    expect(swapAsciiCase("Work-2024_ÄbC")).toBe("wORK-2024_ÄBc");
  });

  test("two spellings fold together only when every device involved is known to fold", () => {
    const answers: Record<string, boolean | null> = { "/a": true, "/b": true, "/c": false, "/d": null };
    const lookup = (path: string) => answers[path] ?? null;
    expect(foldsEverywhere(lookup, ["/a", "/b"])).toBe(true);
    expect(foldsEverywhere(lookup, ["/a", "/c"])).toBe(false);
    expect(foldsEverywhere(lookup, ["/a", "/d"])).toBe(false);
    expect(foldsEverywhere(lookup, [])).toBe(false);
  });

  test("an identity site takes two spellings for one place in another ASCII case only when every volume involved folds", () => {
    const answers = (a: boolean | null, b: boolean | null) => (path: string) => (path.startsWith("/A") || path.startsWith("/a") ? a : b);
    // Spelled alike: one place whatever the volume does.
    for (const answer of [true, false, null]) expect(samePlace(() => answer, "/a/./b/", "/a/b")).toBe(true);
    // Another case: one place only when both volumes are known to fold.
    expect(samePlace(() => true, "/Work/Build", "/work/build")).toBe(true);
    expect(samePlace(() => false, "/Work/Build", "/work/build")).toBe(false);
    expect(samePlace(() => null, "/Work/Build", "/work/build")).toBe(false);
    expect(samePlace(answers(true, null), "/A/x", "/b/x")).toBe(false);
    // Folding is ASCII only: another Unicode form or a non-ASCII case stays another place.
    expect(samePlace(() => true, "/caf\u00e9", "/cafe\u0301")).toBe(false);
    expect(samePlace(() => true, "/CAF\u00c9", "/caf\u00e9")).toBe(false);

    expect(placeWithin(() => true, "/Root/Sub/x", "/root/sub")).toBe(true);
    expect(placeWithin(() => false, "/Root/Sub/x", "/root/sub")).toBe(false);
    expect(placeWithin(() => null, "/Root/Sub/x", "/root/sub")).toBe(false);
    for (const answer of [true, false, null]) {
      expect(placeWithin(() => answer, "/root/sub/x", "/root/sub")).toBe(true);
      expect(placeWithin(() => answer, "/root/sub", "/root/sub/")).toBe(true);
      expect(placeWithin(() => answer, "/root/subway", "/root/sub")).toBe(false);
      expect(placeWithin(() => answer, "/anything", "/")).toBe(true);
    }
  });
});
