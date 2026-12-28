import { existsSync } from "node:fs";
import {
  acquireCollectorLifecycleLock,
  assertCollectorCanInitialize,
  claimCollectorState,
  resolveCollectorLifecyclePaths,
} from "../collector-lifecycle.ts";
import {
  listSavedConnections,
  loadSavedConnection,
  selectSavedConnection,
  type SavedConnection,
} from "../connection.ts";
import {
  DEFAULT_CONTROL_PLANE_URL,
  loginWithDeviceCode,
  openDashboardUrl,
} from "../device-login.ts";
import { currentCollectorInvocation } from "../invocation.ts";
import { collectorDir, selfHostedCredentialPath } from "../paths.ts";
import { mintSelfHostedCredential } from "../plane-binding.ts";
import { downloadRecoveryBundle } from "../recovery-download.ts";
import { pidReuseReader } from "../session-pid.ts";
import {
  type CommandFlagSpec,
  OPEN_FLAGS,
  resolveDashboardLink,
  validateCommandFlags,
} from "./args.ts";

const LOGIN_FLAGS: CommandFlagSpec = {
  boolean: new Set(["no-browser"]),
  value: new Set(["control-plane"]),
};
const RECOVERY_DOWNLOAD_FLAGS: CommandFlagSpec = { value: new Set(["cell", "output"]) };

export async function cmdLogin(
  flags: Record<string, string | boolean>,
): Promise<number> {
  const flagError = validateCommandFlags(flags, LOGIN_FLAGS, "login");
  if (flagError) {
    console.error(`✘ ${flagError}`);
    return 1;
  }
  const controlPlane =
    typeof flags["control-plane"] === "string"
      ? flags["control-plane"]
      : process.env.SEORAK_CONTROL_PLANE_URL ?? DEFAULT_CONTROL_PLANE_URL;
  let release: (() => void) | null = null;
  console.log(`${currentCollectorInvocation()} login\n`);
  try {
    const lifecyclePaths = resolveCollectorLifecyclePaths(collectorDir());
    release = acquireCollectorLifecycleLock(lifecyclePaths, { pidWasReused: pidReuseReader() });
    assertCollectorCanInitialize(lifecyclePaths, currentCollectorInvocation());
    claimCollectorState(lifecyclePaths);
    const connection = await loginWithDeviceCode({
      controlPlaneUrl: controlPlane,
      noBrowser: flags["no-browser"] === true,
    });
    console.log(
      connection.home
        ? `✓ signed in to ${connection.home.name} (${connection.home.kind === "workspace" ? "Shared workspace" : "Personal"})`
        : "✓ signed in",
    );
    console.log(`  run \`${currentCollectorInvocation()} setup\` to install capture`);
    await tellOfAnotherHome(connection);
    return 0;
  } catch (error) {
    console.error(`✘ login failed: ${(error as Error).message}`);
    return 1;
  } finally {
    release?.();
  }
}

async function tellOfAnotherHome(connection: SavedConnection): Promise<void> {
  try {
    const { signedInToAnotherHome } = await import("../compact-sync.ts");
    const elsewhere = await signedInToAnotherHome({
      workerUrl: connection.workerUrl.replace(/\/+$/, ""),
      ingestKey: connection.ingestToken,
      readKey: connection.readToken,
      fetchImpl: fetch,
    });
    if (!elsewhere) return;
  } catch {
    return; // The sign-in stands without this answer, and `status` gives it later.
  }
  console.log(
    "• this computer already syncs with another home. This one gets nothing from it: its history stays on this machine and at that home.",
  );
}

export async function cmdHome(
  positionals: string[],
  flags: Record<string, string | boolean>,
): Promise<number> {
  const unknownFlag = Object.keys(flags)[0];
  if (unknownFlag) {
    console.error(`✘ unknown home flag: --${unknownFlag}`);
    return 1;
  }
  if (positionals.length > 1) {
    console.error(`✘ unexpected home argument: ${positionals[1]}`);
    return 1;
  }
  const selector = positionals[0];
  if (selector) {
    let selected: SavedConnection | null;
    try {
      selected = await selectSavedConnection(selector);
    } catch (error) {
      console.error(`✘ the active home was not changed: ${(error as Error).message}`);
      return 1;
    }
    if (!selected?.home) {
      console.error(
        `✘ no single saved home matches "${selector}". Run \`${currentCollectorInvocation()} home\` to list choices.`,
      );
      return 1;
    }
    console.log(
      `✓ active home: ${selected.home.name} (${selected.home.kind === "workspace" ? "Shared workspace" : "Personal"})`,
    );
    console.log(`  run \`${currentCollectorInvocation()} setup\` to point capture at this home`);
    await tellOfAnotherHome(selected);
    return 0;
  }

  const active = loadSavedConnection();
  const connections = listSavedConnections();
  const homes = connections.filter((connection) => connection.home !== undefined);
  console.log(`${currentCollectorInvocation()} homes\n`);
  if (homes.length === 0) {
    if (active) {
      console.log("● Personal (legacy connection)");
      console.log("  Sign in again to name this home and enable switching.");
      return 0;
    }
    console.log(`No saved homes. Run \`${currentCollectorInvocation()} login\`.`);
    return 0;
  }
  for (const connection of homes) {
    const home = connection.home!;
    const marker = active?.home?.id === home.id ? "●" : "○";
    const label = home.kind === "workspace" ? "Shared workspace" : "Personal";
    console.log(`${marker} ${home.name} (${label}, ${home.id})`);
  }
  console.log(`\nSwitch with \`${currentCollectorInvocation()} home <name-or-id>\`.`);
  return 0;
}

export async function cmdRecoveryDownload(
  flags: Record<string, string | boolean>,
): Promise<number> {
  const usage =
    "usage: SEORAK_RECOVERY_TOKEN=... seorak recovery download --cell URL --output /absolute/dir";
  const flagError = validateCommandFlags(flags, RECOVERY_DOWNLOAD_FLAGS, "recovery download");
  if (flagError) console.error(`✘ ${flagError}`);
  const { cell, output } = flags;
  if (flagError || typeof cell !== "string" || typeof output !== "string") {
    console.error(usage);
    return 1;
  }
  const token = process.env.SEORAK_RECOVERY_TOKEN?.trim();
  if (!token) {
    console.error(
      "✘ set SEORAK_RECOVERY_TOKEN to the grant from your billing page; it is not accepted as a flag",
    );
    return 1;
  }
  const result = await downloadRecoveryBundle({
    cellUrl: cell,
    token,
    outputDir: output,
    wait: (ms) => {
      if (ms >= 5_000) console.log(`  The cell asks to wait ${Math.ceil(ms / 1000)} s. The download goes on by itself.`);
      return new Promise((resolve) => setTimeout(resolve, ms));
    },
  });
  if (!result.ok) {
    console.error(`✘ recovery download failed: ${result.detail}`);
    for (const { archiveId, why } of result.missingArchives ?? []) {
      console.error(`  missing archive ${archiveId}: ${why}`);
    }
    if (result.reason === "copy-deleted") {
      console.error(
        `  The complete history is on this computer. Read it with \`${currentCollectorInvocation()} local export\`.`,
      );
    }
    if (result.partialPath) {
      console.error(
        `  The incomplete attempt is at ${result.partialPath}. It has no bundle.json, so it is not a bundle.`,
      );
    }
    return 1;
  }
  console.log(
    `✓ recovery bundle at ${result.bundlePath}: ${result.counts.sessions} session(s), ${result.counts.hours} hour(s), ${result.counts.archives} archive(s), ${result.archiveCiphertextBytes} ciphertext byte(s)`,
  );
  console.log(
    "  Each archive opens only with the key of the computer that sent it. Seorak holds no key and cannot read them.",
  );
  console.log(
    `  Your complete plaintext history is local. \`${currentCollectorInvocation()} local export\` reads it with no account and no network.`,
  );
  return 0;
}

export function cmdRemoteCredential(
  flags: Record<string, string | boolean>,
): number {
  const usage = "usage: seorak remote credential [--rotate]";
  const unknown = Object.keys(flags).find((flag) => flag !== "rotate");
  if (unknown !== undefined) {
    console.error(`✘ unknown remote credential flag: --${unknown}`);
    console.error(usage);
    return 1;
  }
  const rotateFlag = flags["rotate"];
  if (rotateFlag !== undefined && rotateFlag !== true) {
    console.error("✘ --rotate does not take a value");
    console.error(usage);
    return 1;
  }
  const rotate = rotateFlag === true;
  let path: string;
  try {
    path = selfHostedCredentialPath(collectorDir());
  } catch (error) {
    console.error(`✘ collector state path invalid: ${(error as Error).message}`);
    return 1;
  }
  if (existsSync(path) && !rotate) {
    console.log(`Seorak self-hosted plane credential already exists at ${path}`);
    console.log("It is not printed again. `--rotate` replaces it with a new one.");
    return 0;
  }
  let credential: string;
  try {
    credential = mintSelfHostedCredential(path);
  } catch (error) {
    console.error(`✘ could not write the credential: ${(error as Error).message}`);
    return 1;
  }
  console.log(`${rotate ? "✓ rotated" : "✓ minted"} the self-hosted plane credential at ${path}`);
  console.log("");
  console.log(`  ${credential}`);
  console.log("");
  console.log("Shown once. Send it as `Authorization: Bearer <credential>`.");
  if (rotate) {
    console.log("Every client holding the previous one is refused from the next daemon start.");
  }
  console.log(
    "Remote access also needs SEORAK_SELF_HOSTED_ORIGIN, _BIND, _TLS_CERT, and _TLS_KEY; the plane refuses to bind without all four.",
  );
  return 0;
}

export function cmdOpen(
  extraPositionals: string[],
  flags: Record<string, string | boolean>,
): number {
  if (extraPositionals.length > 0) {
    console.error(`✘ unexpected open argument: ${extraPositionals[0]}`);
    return 1;
  }
  const flagError = validateCommandFlags(flags, OPEN_FLAGS, "open");
  if (flagError) {
    console.error(`✘ ${flagError}`);
    return 1;
  }
  const url = resolveDashboardLink(flags);
  console.log(url);
  if (flags.print === true || flags["no-open"] === true) {
    return 0;
  }
  if (!openDashboardUrl(url)) {
    console.error(`• refused unsafe dashboard URL; open ${url} manually`);
    return 1;
  }
  return 0;
}
