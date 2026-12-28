/**
 * What is never offered, by path and by name (ADR 011 decision 4). Data, not
 * code, like the rule catalog: the credential catalog's file names, the
 * credential homes, and the app-managed folders whose app couples them to a
 * database or keeps them as its own memory.
 *
 * Names only. Nothing here opens a file: credential detection is by name
 * (ADR 011 "Refused": reading file contents to classify), and the runner
 * leaves every file whose name matches in place when it trashes a folder.
 *
 * Paths compare after Unicode NFC and case folding (`folded`), on every
 * platform and volume, the same rule the privacy guard uses: APFS treats
 * `~/.SSH` as `~/.ssh`, and where a volume keeps case, protecting a case
 * twin too only leaves it alone. A path spelled through `.`, `..`, or doubled
 * slashes is checked both as written and as it resolves, so neither spelling
 * slips past.
 */
import { normalize, sep } from "node:path";
import type { ResourceProtectedReason } from "@seorak/types";
import { segmentMatcher, segmentSource } from "./catalog.ts";
import { nameTest } from "./platform/walker.ts";

/**
 * File names in the credential catalog. `*` is any run of characters; names
 * compare case-insensitively, so `SERVER.PEM` is `server.pem`, and every
 * pattern is spelled in lower case.
 */
export const CREDENTIAL_NAME_PATTERNS: readonly string[] = [
  ".env*",
  "*.pem",
  "*.key",
  // App Store Connect and other PKCS#8 keys (`AuthKey_<id>.p8`).
  "*.p8",
  "*.p12",
  "*.pfx",
  "*.jks",
  "*.keystore",
  "*.keychain",
  "*.keychain-db",
  "*.ppk",
  "*.kdbx",
  "*.asc",
  "*.gpg",
  "*.token",
  "id_*",
  "auth.json",
  ".credentials.json",
  "client_secret*.json",
  "credentials*",
  "token",
  "token.json",
  "tokens.json",
  // Terraform state holds every secret the plan touched, in plain text.
  "*.tfstate",
  "*.tfstate.backup",
  ".vault-token",
  "kubeconfig",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".pgpass",
  ".git-credentials",
  // Nested SSH and pass directories (for example copied dotfiles or temp homes) can hold custom-named private keys.
  ".ssh",
  ".password-store",
];

/** Home-relative folders and files that hold credentials; a folder holding one is protected too. */
export const CREDENTIAL_HOMES: readonly string[] = [
  ".ssh",
  ".gnupg",
  ".aws",
  ".azure",
  ".kube",
  ".password-store",
  ".docker/config.json",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".git-credentials",
  ".config/gh",
  ".config/gcloud",
  ".local/share/keyrings",
  "Library/Keychains",
  ".claude/.credentials.json",
  ".codex/auth.json",
  ".gemini/oauth_creds.json",
];

/**
 * Home-relative app-managed data: remove it in the app. Protected inside and
 * exactly; a folder that merely holds one (a Claude Code project folder
 * holding `memory/`) is not, and the runner leaves the protected part in place.
 */
export const APP_MANAGED: readonly string[] = [
  ".gemini/antigravity/conversations",
  ".gemini/antigravity/brain",
  "Library/Application Support/Cursor/User/globalStorage/state.vscdb",
  "Library/Application Support/Cursor/User/workspaceStorage/*/state.vscdb",
  ".config/Cursor/User/globalStorage/state.vscdb",
  ".config/Cursor/User/workspaceStorage/*/state.vscdb",
  ".claude/projects/*/memory",
];

/**
 * The credential catalog as regular expressions, built from its patterns and
 * nothing else: the walk receives exactly these, so a measure counts the same
 * names on every platform.
 */
export const CREDENTIAL_NAME_SOURCES: readonly string[] = CREDENTIAL_NAME_PATTERNS.map((pattern) => segmentSource(pattern));

const credentialName = nameTest(CREDENTIAL_NAME_SOURCES);

/**
 * Whether a name is in the credential catalog. The name alone decides, in any
 * case, and a leading dot hides nothing: `.server.pem` is a `*.pem`.
 */
export function isCredentialName(name: string): boolean {
  return credentialName(name);
}

export interface ProtectionContext {
  platform: "darwin" | "linux";
  home: string;
  /** Seorak's own folder (`~/.seorak` unless SEORAK_DIR moves it). */
  seorakDir: string;
  /** Toplevels of every registered repository's main checkout. */
  registeredCheckouts: readonly string[];
  /**
   * Where home, Seorak's folder and the registered checkouts resolve, when the
   * caller looked (the scanner does, once a classify step): each spelling
   * protects as the written one does, since both name one folder. A null or
   * absent spelling adds nothing.
   */
  resolved?: { home: string | null; seorakDir: string | null; registeredCheckouts: readonly string[] };
}

const ORDER: readonly ResourceProtectedReason[] = ["source", "seorak_store", "credential_home", "app_managed"];

/** Folded spellings remembered before the memo starts over: paths and rows asked again within a pass. */
const FOLDED_REMEMBERED = 65_536;
const foldedMemo = new Map<string, string>();

/**
 * A path or name as every matching site compares it (protection, the keep
 * list, a group's set-aside and in-use members, processes inside a path, git
 * processes that may hold a lock, the privacy guard and its deny list, sync
 * folders): Unicode NFC, then upper case, then lower case, then a sharp s as
 * ss, then NFC, without a trailing slash. Upper case first takes a long s as
 * s, a sharp s as ss, a ligature as its letters and a final sigma as sigma, as
 * a folding volume does. The capital sharp s (U+1E9E) is already upper case
 * and lowers to a sharp s, so a sharp s left after lower case is taken to ss,
 * which the volume takes for the same name (re-check of 344c033c, B3). On
 * every platform and every volume, whatever the volume does: folding
 * there only protects, keeps, or holds back more, and Linux casefold works per
 * folder, which no device's answer can see. The darwin walk's deny list folds
 * the same way in JavaScriptCore (platform/darwin.ts).
 */
export function folded(path: string): string {
  let key = foldedMemo.get(path);
  if (key === undefined) {
    key = foldedUnremembered(path);
    if (foldedMemo.size >= FOLDED_REMEMBERED) foldedMemo.clear();
    foldedMemo.set(path, key);
  }
  return key;
}

/**
 * `folded` without its memo, for names folded once each and kept by the
 * caller (a process snapshot's), so they never push out what is asked again.
 */
export function foldedUnremembered(path: string): string {
  const cased = path.normalize("NFC").toUpperCase().toLowerCase().replaceAll("\u00df", "ss").normalize("NFC");
  return cased.length > 1 && cased.endsWith(sep) ? cased.slice(0, -1) : cased;
}

/**
 * The key a matching site compares spellings of a path by: resolved through
 * `.`, `..`, and doubled slashes as written (no symlink is followed), then
 * folded.
 */
export function matchKey(path: string): string {
  return folded(normalize(path));
}

/**
 * The key an identity site compares by, where two spellings are taken for one
 * place (a row's real path and where it was found, a real path and its root's,
 * a launcher's folder and a version's): resolved as `matchKey` resolves and
 * without a trailing slash, with ASCII letters in lower case only when
 * `foldCase`, which is when every volume involved is known to fold case
 * (case-folding.ts). Nothing else is folded or normalized: the probe
 * establishes ASCII case and nothing more, and exact is the stricter side.
 */
export function identityKey(path: string, foldCase: boolean): string {
  const resolved = normalize(path);
  const cased = foldCase ? resolved.replace(/[A-Z]/g, (letter) => letter.toLowerCase()) : resolved;
  return cased.length > 1 && cased.endsWith(sep) ? cased.slice(0, -1) : cased;
}

const inside = (path: string, root: string) => path === root || path.startsWith(root + sep);
const holds = (path: string, target: string) => target.startsWith(path === sep ? sep : path + sep);

/** Whether `path` is a pattern's match or inside one; pattern segments may hold `*`. */
function insidePattern(path: string, base: string, pattern: string): boolean {
  if (!inside(path, base)) return false;
  const rest = path.slice(base.length).split(sep).filter((part) => part !== "");
  const want = pattern.split("/");
  if (rest.length < want.length) return false;
  return want.every((segment, i) => segmentMatcher(segment)(rest[i]!));
}

/**
 * The protected reasons a path's spelling alone proves: Seorak's store, a
 * credential home, app-managed data, or source (a registered checkout, any
 * `.git`, or a folder holding a checkout). In reason order. Ownership,
 * placement, and the keep list are the classifier's.
 */
export function protectedPathReasons(path: string, context: ProtectionContext): ResourceProtectedReason[] {
  const key = matchKey;
  const { resolved } = context;
  const spellings = (written: string, real: string | null | undefined) => [...new Set([written, ...(real ? [real] : [])].map(key))];
  const homes = spellings(context.home, resolved?.home);
  const checkouts = [...new Set([...context.registeredCheckouts, ...(resolved?.registeredCheckouts ?? [])].map(key))];
  const stores = spellings(context.seorakDir, resolved?.seorakDir);
  const credentialHomes = homes.flatMap((home) => CREDENTIAL_HOMES.map((relative) => key(`${home}/${relative}`)));
  const appManaged = APP_MANAGED.map((relative) => folded(relative));
  const found = new Set<ResourceProtectedReason>();

  // As written and as it resolves: each spelling's protections count.
  for (const target of new Set([folded(path), key(path)])) {
    if (checkouts.some((checkout) => target === checkout || holds(target, checkout)) || target.split(sep).includes(".git")) {
      found.add("source");
    }
    if (stores.some((store) => inside(target, store) || holds(target, store))) found.add("seorak_store");
    if (credentialHomes.some((credentialHome) => inside(target, credentialHome) || holds(target, credentialHome))) {
      found.add("credential_home");
    }
    if (homes.some((home) => appManaged.some((pattern) => insidePattern(target, home, pattern)))) found.add("app_managed");
  }

  return ORDER.filter((reason) => found.has(reason));
}
