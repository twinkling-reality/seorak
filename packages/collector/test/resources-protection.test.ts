/*
 * What is never offered, by path and by name (ADR 011 decision 4): Seorak's
 * own store, credential homes, app-managed data, source, and credential file
 * names. Names only: nothing is read. Pure, over fixture paths under an
 * invented home.
 */
import { describe, expect, test } from "vitest";
import {
  folded,
  foldedUnremembered,
  identityKey,
  matchKey,
  CREDENTIAL_NAME_PATTERNS,
  CREDENTIAL_NAME_SOURCES,
  isCredentialName,
  protectedPathReasons,
  type ProtectionContext,
} from "../src/resources/protection.ts";
import { segmentSource } from "../src/resources/catalog.ts";
import { nameTest } from "../src/resources/platform/walker.ts";
import { AUDIT_CREDENTIAL_NAMES } from "./fixtures/resources/audit-u6a.ts";
import { AUDIT_R5N2_CREDENTIAL_SPELLINGS, AUDIT_R5N2_OTHER_SPELLINGS } from "./fixtures/resources/audit-344c033c-r5n2.ts";
import { AUDIT_B1_LIGATURE_SPELLINGS } from "./fixtures/resources/audit-b1-22a1bd3b.ts";
import { AUDIT_344C033C_B3_PAIRS, AUDIT_U6B3B_FOLD_PAIRS } from "./fixtures/resources/audit-u6b3b-fold.ts";
import { isKept } from "../src/resources/keep.ts";
import { createPrivacyGuard } from "../src/resources/privacy.ts";
import { processesUnder } from "../src/resources/platform/types.ts";

const HOME = "/Users/dev";
const darwin: ProtectionContext = { platform: "darwin", home: HOME, seorakDir: `${HOME}/.seorak`, registeredCheckouts: [`${HOME}/code/alpha`] };
const linux: ProtectionContext = { ...darwin, platform: "linux", home: "/home/dev", seorakDir: "/home/dev/.seorak", registeredCheckouts: ["/home/dev/code/alpha"] };

describe("credential names", () => {
  test("match the credential catalog by name alone", () => {
    for (const name of [
      ".env",
      ".env.local",
      ".envrc",
      "server.pem",
      "SERVER.PEM",
      "tls.key",
      "cert.p12",
      "id_rsa",
      "id_ed25519",
      "auth.json",
      ".credentials.json",
      "credentials",
      "credentials.json",
      "github.token",
      "token.json",
      ".netrc",
      ".npmrc",
      ".git-credentials",
    ]) {
      expect(isCredentialName(name), name).toBe(true);
    }
  });

  test("match the names the U6a audit found missing, in any case", () => {
    for (const name of AUDIT_CREDENTIAL_NAMES) expect(isCredentialName(name), name).toBe(true);
    // Names compare folded, so a pattern spelled with capitals still matches.
    for (const pattern of CREDENTIAL_NAME_PATTERNS) expect(pattern, pattern).toBe(pattern.toLowerCase());
  });

  test("matches ADR 011's catalog: every name starting credentials, and keychains by either suffix", () => {
    for (const name of ["credentials", "credentials.json", "credentials.csv", "credentialsfoo", "credentials-prod.yaml", "login.keychain", "login.keychain-db", "Old.KEYCHAIN"]) {
      expect(isCredentialName(name), name).toBe(true);
    }
    for (const name of ["my-credentials", "keychain.ts", "keychain"]) expect(isCredentialName(name), name).toBe(false);
  });

  test("a hidden file is matched like any other: a leading dot hides nothing from the credential catalog", () => {
    for (const name of [".server.pem", ".deploy.key", ".signing.p8", ".github.token", ".prod.tfstate", ".old.kdbx"]) {
      expect(isCredentialName(name), name).toBe(true);
    }
  });

  test("the walk's name test is the catalog itself, as regex sources built from its patterns alone", () => {
    expect(CREDENTIAL_NAME_SOURCES).toEqual(CREDENTIAL_NAME_PATTERNS.map((pattern) => segmentSource(pattern)));
    const walk = nameTest(CREDENTIAL_NAME_SOURCES);
    for (const name of [...AUDIT_CREDENTIAL_NAMES, ".env.local", "SERVER.PEM", "index.js", "keychain.ts", ".hidden", "credentials.json"]) {
      expect(walk(name), name).toBe(isCredentialName(name));
    }
  });

  test("leave ordinary files alone", () => {
    for (const name of [
      "index.js",
      "identity.ts",
      "envelope.txt",
      "keyboard.js",
      "tokenizer.js",
      "README.md",
      "package.json",
      "monkey.keynote",
      "client.json",
      "tfstate.md",
      "keychain.ts",
      "gpg-agent.conf.example",
      "ascii.txt",
    ]) {
      expect(isCredentialName(name), name).toBe(false);
    }
  });
});

describe("protected paths", () => {
  const reasons = (path: string, context = darwin) => protectedPathReasons(path, context);

  test("Seorak's own store, inside or holding it", () => {
    expect(reasons(`${HOME}/.seorak`)).toEqual(["seorak_store"]);
    expect(reasons(`${HOME}/.seorak/actions/inbox`)).toEqual(["seorak_store"]);
  });

  test("credential homes, inside, exact, or holding one", () => {
    expect(reasons(`${HOME}/.ssh`)).toEqual(["credential_home"]);
    expect(reasons(`${HOME}/.ssh/config`)).toEqual(["credential_home"]);
    expect(reasons(`${HOME}/Library/Keychains/login.keychain-db`)).toEqual(["credential_home"]);
    expect(reasons(`${HOME}/.codex`)).toEqual(["credential_home"]);
    expect(reasons(`${HOME}/.codex/cache`)).toEqual([]);
  });

  test("app-managed data, inside or exact, but not a folder that merely holds it", () => {
    expect(reasons(`${HOME}/.gemini/antigravity/conversations`)).toEqual(["app_managed"]);
    expect(reasons(`${HOME}/.gemini/antigravity/brain/b1`)).toEqual(["app_managed"]);
    expect(reasons(`${HOME}/Library/Application Support/Cursor/User/globalStorage/state.vscdb`)).toEqual(["app_managed"]);
    expect(reasons(`${HOME}/Library/Application Support/Cursor/User/workspaceStorage/w1/state.vscdb`)).toEqual(["app_managed"]);
    expect(reasons(`${HOME}/.claude/projects/-Users-dev-code-gone/memory`)).toEqual(["app_managed"]);
    expect(reasons(`${HOME}/.claude/projects/-Users-dev-code-gone/memory/notes.md`)).toEqual(["app_managed"]);
    expect(reasons(`${HOME}/.claude/projects/-Users-dev-code-gone`)).toEqual([]);
  });

  test("source: a registered checkout, any .git, and any folder holding a checkout", () => {
    expect(reasons(`${HOME}/code/alpha`)).toEqual(["source"]);
    expect(reasons(`${HOME}/code/alpha/.git`)).toEqual(["source"]);
    expect(reasons(`${HOME}/code/other/.git/objects`)).toEqual(["source"]);
    expect(reasons(`${HOME}/code`)).toEqual(["source"]);
    expect(reasons(`${HOME}/code/alpha/node_modules`)).toEqual([]);
    expect(reasons(`${HOME}/code/alphabet`)).toEqual([]);
  });

  test("a home spelled with a trailing slash protects the same paths", () => {
    const slashed = { ...darwin, home: `${HOME}/` };
    expect(reasons(`${HOME}/.ssh`, slashed)).toEqual(["credential_home"]);
    expect(reasons(`${HOME}/.gemini/antigravity/brain/b1`, slashed)).toEqual(["app_managed"]);
    expect(reasons(`${HOME}/.codex`, slashed)).toEqual(["credential_home"]);
  });

  test("a path spelled through . or .. is checked as written and as it resolves", () => {
    expect(reasons(`${HOME}/Library/Caches/../../.ssh`)).toEqual(["credential_home"]);
    expect(reasons(`${HOME}/./.ssh/config`)).toEqual(["credential_home"]);
    expect(reasons(`${HOME}//.ssh`)).toEqual(["credential_home"]);
    expect(reasons(`${HOME}/code/alpha/../alpha`)).toEqual(["source"]);
    expect(reasons(`${HOME}/Library/Caches/x/../y`)).toEqual([]);
    // Written through a protected place, it stays protected wherever it resolves: `..` after a symlink goes elsewhere.
    expect(reasons(`${HOME}/.ssh/../x`)).toEqual(["credential_home"]);
    expect(reasons(`${HOME}/code/other/.git/../x`)).toEqual(["source"]);
  });

  test("a folder holding several protected things names each", () => {
    expect(reasons(HOME)).toEqual(["source", "seorak_store", "credential_home"]);
  });

  test("every platform compares case-folded and in NFC, whatever the volume does: folding only protects more", () => {
    expect(reasons("/users/DEV/.SSH/config")).toEqual(["credential_home"]);
    // A volume that keeps case may hold `.SSH` beside `.ssh`; both are left alone.
    expect(reasons("/home/dev/.SSH/config", linux)).toEqual(["credential_home"]);
    expect(reasons("/home/dev/.ssh/config", linux)).toEqual(["credential_home"]);
    expect(reasons("/HOME/DEV/CODE/ALPHA", linux)).toEqual(["source"]);
    expect(reasons("/home/dev/.SEORAK/resources.sqlite", linux)).toEqual(["seorak_store"]);
    expect(reasons("/home/dev/project/.GIT/config", linux)).toEqual(["source"]);
    const nfcHome = "/Users/René";
    for (const platform of ["darwin", "linux"] as const) {
      const nfd = { ...darwin, platform, home: nfcHome, seorakDir: `${nfcHome}/.seorak`, registeredCheckouts: [] };
      expect(protectedPathReasons("/Users/René/.ssh", nfd), platform).toEqual(["credential_home"]);
    }
  });

  test("U6b3a N1: where Seorak's folder, a registered checkout or home resolves protects as its written spelling does", () => {
    const written = { platform: "darwin" as const, home: "/tmp/x/home", seorakDir: "/tmp/x/live-g/.seorak", registeredCheckouts: ["/tmp/x/live-e/repo"] };
    const resolved = { home: "/private/tmp/x/live-f/home", seorakDir: "/private/tmp/x/live-g/.seorak", registeredCheckouts: ["/private/tmp/x/live-e/repo"] };
    // A folder holding each, spelled as it resolves.
    for (const [path, reason] of [
      ["/private/tmp/x/live-g", "seorak_store"],
      ["/private/tmp/x/live-e", "source"],
      ["/private/tmp/x/live-f", "credential_home"],
    ] as const) {
      expect(protectedPathReasons(path, written), path).toEqual([]);
      expect(protectedPathReasons(path, { ...written, resolved }), path).toEqual([reason]);
      expect(protectedPathReasons(path.toUpperCase(), { ...written, resolved }), path).toEqual([reason]);
    }
    // Inside each, too, and the written spellings still count.
    expect(protectedPathReasons("/private/tmp/x/live-g/.seorak/a", { ...written, resolved })).toEqual(["seorak_store"]);
    expect(protectedPathReasons("/tmp/x/live-g/.seorak/a", { ...written, resolved })).toEqual(["seorak_store"]);
    expect(protectedPathReasons("/private/tmp/x/live-e/repo", { ...written, resolved })).toEqual(["source"]);
    expect(protectedPathReasons("/private/tmp/x/live-f/home/.ssh/k", { ...written, resolved })).toEqual(["credential_home"]);
    // A spelling that could not be resolved adds nothing.
    expect(protectedPathReasons("/private/tmp/x/live-g", { ...written, resolved: { home: null, seorakDir: null, registeredCheckouts: [] } })).toEqual([]);
  });

  test("re-check of 362068bc, N1: one fold, NFC then upper case then lower case then a sharp s as ss then NFC, takes each of the audit's twelve pairs as one name", () => {
    for (const [a, b] of AUDIT_U6B3B_FOLD_PAIRS) {
      expect(folded(`/p/${a}/x`), `${a} ~ ${b}`).toBe(folded(`/p/${b}/x`));
      expect(matchKey(`/p/${a}`), `${a} ~ ${b}`).toBe(matchKey(`/p/${b}/`));
    }
    // Exactly that fold, and still without a trailing slash.
    for (const sample of ["/Users/Stra\u00dfe/", "/Users/STRA\u1e9eE", "/\u039f\u0394\u039f\u03a3", "/\u0130x/\ufb01le", "/"]) {
      const expected = sample.normalize("NFC").toUpperCase().toLowerCase().replaceAll("\u00df", "ss").normalize("NFC");
      expect(folded(sample)).toBe(expected.length > 1 && expected.endsWith("/") ? expected.slice(0, -1) : expected);
    }
  });

  test("re-check of 362068bc, N1: at each matching site, a spelling the volume takes for the same folder matches", () => {
    const projekte = "/d/Projekte";
    // The keep list: an entry spelled STRASSE keeps what lies in Stra\u00dfe.
    expect(isKept({ paths: [matchKey(`${projekte}/STRASSE`)] }, [`${projekte}/Stra\u00dfe/node_modules`], "darwin")).toBe(true);
    expect(isKept({ paths: [matchKey(`${projekte}/STRASSE`)] }, [`${projekte}/Stra\u00dfe/node_modules`], "linux")).toBe(true);
    // A process inside: a working directory spelled ss is inside the folder spelled \u00df.
    const snapshot = { takenAtMs: 0, processes: [], cwd: new Map([[9, `${projekte}/strasse/node_modules`]]), text: new Map(), open: new Map() };
    expect(processesUnder(snapshot, `${projekte}/Stra\u00dfe/node_modules`).map((use) => use.pid)).toEqual([9]);
    // Protection: Seorak's folder spelled with a long s protects the folder spelled s.
    expect(protectedPathReasons("/d/seorak/x", { platform: "linux", home: "/d/home", seorakDir: "/d/\u017feorak", registeredCheckouts: [] })).toEqual(["seorak_store"]);
    // The privacy guard: ~/Document\u017f and ~/Library/Me\u00dfages name ~/Documents and ~/Library/Messages.
    const guard = createPrivacyGuard({ platform: "darwin", home: "/d/home", lstat: () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); } });
    expect(guard.isProtected("/d/home/Document\u017f/x")).toBe(true);
    expect(guard.isProtected("/d/home/Library/Me\u00dfages")).toBe(true);
    expect(guard.isProtected("/d/home/Library/Me\u00dfage")).toBe(false);
  });

  test("re-check of 344c033c, B3: the capital sharp s, which lowers to a sharp s, folds to ss as the sharp s does", () => {
    for (const [a, b] of AUDIT_344C033C_B3_PAIRS) {
      expect(folded(`/p/${a}/x`), `${a} ~ ${b}`).toBe(folded(`/p/${b}/x`));
      expect(matchKey(`/p/${a}`), `${a} ~ ${b}`).toBe(matchKey(`/p/${b}/`));
    }
    expect(folded("/p/\u1e9e")).toBe("/p/ss");
    expect(folded("/p/\u00df")).toBe("/p/ss");
    // No sharp s is left in the fold of any code point.
    const left: string[] = [];
    for (let cp = 0; cp <= 0x10ffff; cp += 1) if (foldedUnremembered(String.fromCodePoint(cp)).includes("\u00df")) left.push(`U+${cp.toString(16)}`);
    expect(left).toEqual([]);
  });

  test("re-check of 344c033c, B3: at each matching site, a spelling with the capital sharp s matches the folder spelled with a sharp s", () => {
    const home = "/d/home";
    const src = `${home}/src`;
    const projekte = `${home}/p`;
    // Protection: a registered checkout ~/src/Stra\u00dfe, asked in either spelling of the capital.
    const context = { platform: "darwin" as const, home, seorakDir: `${home}/.seorak`, registeredCheckouts: [`${src}/Stra\u00dfe`] };
    for (const asked of [`${src}/STRA\u1e9eE`, `${src}/Stra\u1e9ee`, `${src}/strasse`]) {
      expect(protectedPathReasons(asked, context), asked).toEqual(["source"]);
      expect(protectedPathReasons(asked, { ...context, platform: "linux" }), asked).toEqual(["source"]);
    }
    // And a folder spelled with a sharp s holds a checkout registered with the capital.
    expect(protectedPathReasons(`${src}/Stra\u00dfe`, { ...context, registeredCheckouts: [`${src}/STRA\u1e9eE/app`] })).toEqual(["source"]);
    // The keep list: an entry ~/p/Stra\u00dfe keeps ~/p/STRA\u1e9eE/node_modules.
    expect(isKept({ paths: [matchKey(`${projekte}/Stra\u00dfe`)] }, [`${projekte}/STRA\u1e9eE/node_modules`], "darwin")).toBe(true);
    expect(isKept({ paths: [matchKey(`${projekte}/STRA\u1e9eE`)] }, [`${projekte}/Stra\u00dfe/node_modules`], "darwin")).toBe(true);
    // A process inside: a working directory spelled STRA\u1e9eE is inside ~/p/Stra\u00dfe/node_modules.
    const snapshot = { takenAtMs: 0, processes: [], cwd: new Map([[9, `${projekte}/STRA\u1e9eE/node_modules`]]), text: new Map(), open: new Map() };
    expect(processesUnder(snapshot, `${projekte}/Stra\u00dfe/node_modules`).map((use) => use.pid)).toEqual([9]);
    // The privacy guard: ~/Library/Messages in every spelling the fold joins.
    const guard = createPrivacyGuard({ platform: "darwin", home, lstat: () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); } });
    for (const name of ["ME\u1e9eAGES", "Me\u1e9eages", "Me\u00dfages", "Me\u017f\u017fages", "MESSAGES"]) {
      expect(guard.isProtected(`${home}/Library/${name}/x`), name).toBe(true);
    }
    expect(guard.isProtected(`${home}/Library/Me\u1e9eage/x`)).toBe(false);
  });

  test("a matching site's key folds case and Unicode form; an identity site's folds ASCII case only, and only when told", () => {
    expect(folded("/Users/René/Work/")).toBe("/users/rené/work");
    expect(folded("/")).toBe("/");
    expect(matchKey("/Users/./Dev//Work/")).toBe("/users/dev/work");
    // Exact: resolved and without a trailing slash, nothing folded, not even the Unicode form.
    expect(identityKey("/Users/./Dev//Work/", false)).toBe("/Users/Dev/Work");
    expect(identityKey("/Users/René", false)).toBe("/Users/René");
    // Folding: ASCII letters only, which is all the probe establishes.
    expect(identityKey("/Users/RENÉ/Work", true)).toBe("/users/renÉ/work");
    expect(identityKey("/Users/René", true)).toBe("/users/rené");
    expect(identityKey("/", true)).toBe("/");
  });
});

describe("re-check of 344c033c, R5-N2: the credential catalog takes \u00df and \u1e9e as ss", () => {
  test("isCredentialName, which the runner asks, takes each spelling of a catalog name, and the ss spelling decides every other", () => {
    for (const [name, ss] of AUDIT_R5N2_CREDENTIAL_SPELLINGS) {
      expect(isCredentialName(name), name).toBe(true);
      expect(isCredentialName(ss), ss).toBe(true);
    }
    for (const [name, ss] of AUDIT_R5N2_OTHER_SPELLINGS) expect(isCredentialName(name), name).toBe(isCredentialName(ss));
  });
});

describe("audit of B1 (22a1bd3b), S1: the credential catalog takes each ligature a volume folds to ASCII as its letters", () => {
  test("isCredentialName, which the runner asks, takes each ligature spelling of a catalog name", () => {
    for (const [name, spelled] of AUDIT_B1_LIGATURE_SPELLINGS) {
      expect(isCredentialName(name), name).toBe(true);
      expect(isCredentialName(spelled), spelled).toBe(true);
    }
  });
});
