import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { cmdRecoveryDownload } from "../src/cli/connect.ts";
import { downloadRecoveryBundle } from "../src/recovery-download.ts";

const directories: string[] = [];

function scratch(): string {
  const path = mkdtempSync(join(tmpdir(), "seorak-recovery-"));
  directories.push(path);
  return join(path, "bundle");
}

afterEach(() => {
  while (directories.length > 0) {
    rmSync(directories.pop()!, { recursive: true, force: true });
  }
});

const ARCHIVE_ONE = new TextEncoder().encode("ciphertext-one");
const ARCHIVE_TWO = new TextEncoder().encode("ciphertext-two");

function digestOf(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function pointer(id: string, bytes: Uint8Array): Record<string, unknown> {
  return {
    archiveId: id,
    objectPath: `/recovery/v1/archives/${id}`,
    ciphertextDigest: digestOf(bytes),
    ciphertextBytes: bytes.byteLength,
    algorithm: "aes-256-gcm",
    compression: "gzip",
  };
}

/**
 * A cell that answers the five recovery endpoints.
 *
 * Overrides let one test change exactly one answer, so a failure case differs
 * from the passing case by the thing being asserted and nothing else.
 */
function cell(
  overrides: {
    manifestCounts?: { sessions: number; hours: number; archives: number };
    sessions?: unknown[];
    hours?: unknown[];
    archives?: Record<string, unknown>[];
    objects?: Record<string, Uint8Array>;
    status?: (path: string) => number | null;
  } = {},
): typeof fetch {
  const sessions = overrides.sessions ?? [{ streamId: "s-1" }];
  const hours = overrides.hours ?? [{ hour: "2026-08-03T17" }];
  const archives = overrides.archives ?? [
    pointer("a-1", ARCHIVE_ONE),
    pointer("a-2", ARCHIVE_TWO),
  ];
  const objects = overrides.objects ?? {
    "a-1": ARCHIVE_ONE,
    "a-2": ARCHIVE_TWO,
  };
  const counts = overrides.manifestCounts ?? {
    sessions: sessions.length,
    hours: hours.length,
    archives: archives.length,
  };
  return (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const forced = overrides.status?.(url.pathname);
    if (forced !== null && forced !== undefined) {
      return new Response(JSON.stringify({ error: "refused" }), {
        status: forced,
      });
    }
    if (url.pathname === "/recovery/v1/manifest") {
      return Response.json({
        schemaVersion: 1,
        ownerId: "owner-test",
        counts: { ...counts, receipts: 0 },
        encryption: {
          archives: "aes-256-gcm",
          serviceCanDecryptArchives: false,
          archiveKeyHolder: "customer-machine",
        },
        completeness: { authoritativeCopy: "local-history" },
      });
    }
    if (url.pathname === "/recovery/v1/sessions") {
      return Response.json({ items: sessions, nextCursor: null });
    }
    if (url.pathname === "/recovery/v1/hours") {
      return Response.json({ items: hours, nextCursor: null });
    }
    if (url.pathname === "/recovery/v1/archives") {
      return Response.json({ items: archives, nextCursor: null });
    }
    const archiveId = /^\/recovery\/v1\/archives\/(.+)$/.exec(url.pathname)?.[1];
    const object = archiveId ? objects[archiveId] : undefined;
    if (!object) return new Response(null, { status: 404 });
    return new Response(object, { status: 200 });
  }) as typeof fetch;
}

describe("customer recovery download", () => {
  it("writes the manifest, every listing, and every named ciphertext object", async () => {
    const outputDir = scratch();

    const result = await downloadRecoveryBundle({
      cellUrl: "http://127.0.0.1:8787/",
      token: "grant-token",
      outputDir,
      fetchImpl: cell(),
      nowIso: () => "2026-08-03T19:00:00.000Z",
    });

    expect(result).toMatchObject({
      ok: true,
      counts: { sessions: 1, hours: 1, archives: 2 },
      archiveCiphertextBytes: ARCHIVE_ONE.byteLength + ARCHIVE_TWO.byteLength,
    });
    expect(existsSync(join(outputDir, "manifest.json"))).toBe(true);
    expect(existsSync(join(outputDir, "sessions.json"))).toBe(true);
    expect(existsSync(join(outputDir, "hours.json"))).toBe(true);
    expect(readFileSync(join(outputDir, "archives", "a-1.bin"))).toEqual(
      Buffer.from(ARCHIVE_ONE),
    );
    // The receipt is the completeness claim, and it says what the customer
    // still needs in order to read what they just downloaded.
    const receipt = JSON.parse(
      readFileSync(join(outputDir, "bundle.json"), "utf8"),
    );
    expect(receipt).toMatchObject({
      counts: { archives: 2 },
      archivesRequireLocalKey: true,
      authoritativeCopy: "local-history",
    });
  });

  it("fails rather than writing a bundle that lacks an object the manifest names", async () => {
    // The runbook is explicit: a manifest naming an object the bundle lacks is a
    // failed export, not a partial one.
    const outputDir = scratch();

    const result = await downloadRecoveryBundle({
      cellUrl: "http://127.0.0.1:8787",
      token: "grant-token",
      outputDir,
      fetchImpl: cell({ objects: { "a-1": ARCHIVE_ONE } }),
    });

    expect(result).toMatchObject({ ok: false, partialPath: outputDir });
    expect(existsSync(join(outputDir, "bundle.json"))).toBe(false);
  });

  it("goes on after an object that is gone or altered, and names each one at the end", async () => {
    const outputDir = scratch();
    const ids = ["a-1", "a-2", "a-3", "a-4"];

    const result = await downloadRecoveryBundle({
      cellUrl: "http://127.0.0.1:8787",
      token: "grant-token",
      outputDir,
      fetchImpl: cell({
        archives: ids.map((id) => pointer(id, ARCHIVE_ONE)),
        objects: { "a-2": ARCHIVE_ONE, "a-3": ARCHIVE_TWO, "a-4": ARCHIVE_ONE },
      }),
    });

    expect(result).toMatchObject({
      ok: false,
      reason: "incomplete",
      partialPath: outputDir,
      missingArchives: [
        { archiveId: "a-1", why: "the cell no longer holds it" },
        { archiveId: "a-3", why: "it did not match the digest the listing named" },
      ],
    });
    expect(result.ok === false && result.detail).toContain("2 of 4 archives");
    expect(readdirSync(join(outputDir, "archives"))).toEqual(["a-2.bin", "a-4.bin"]);
    expect(existsSync(join(outputDir, "bundle.json"))).toBe(false);
  });

  it("names what was missing so far when a later archive stops the download", async () => {
    const result = await downloadRecoveryBundle({
      cellUrl: "http://127.0.0.1:8787",
      token: "grant-token",
      outputDir: scratch(),
      fetchImpl: cell({ objects: {}, status: (path) => (path.endsWith("/a-2") ? 503 : null) }),
    });
    expect(result).toMatchObject({
      ok: false,
      reason: "archive-unavailable",
      missingArchives: [{ archiveId: "a-1" }],
    });
  });

  it("waits as long as the cell asks when it answers 429, and goes on", async () => {
    // Sixty requests a minute from one address, as the worker allows.
    let left = 60;
    const waits: number[] = [];
    const ids = Array.from({ length: 150 }, (_, index) => `a-${index}`);
    const served = cell({
      archives: ids.map((id) => pointer(id, ARCHIVE_ONE)),
      objects: Object.fromEntries(ids.map((id) => [id, ARCHIVE_ONE])),
    });
    const result = await downloadRecoveryBundle({
      cellUrl: "http://127.0.0.1:8787",
      token: "grant-token",
      outputDir: scratch(),
      fetchImpl: async (...request) => {
        if (left === 0) return new Response(null, { status: 429, headers: { "Retry-After": "60" } });
        left -= 1;
        return served(...request);
      },
      wait: async (ms) => {
        waits.push(ms);
        left = 60;
      },
    });
    expect(result).toMatchObject({ ok: true, counts: { archives: 150 } });
    expect(waits).toEqual([60_000, 60_000]);
  });

  it.each([
    ["a 429 that never ends", () => new Response(null, { status: 429, headers: { "Retry-After": "5" } }), [5_000, 5_000, 5_000]],
    ["a 429 that asks for a day", () => new Response(null, { status: 429, headers: { "Retry-After": "86400" } }), []],
    ["a server error", () => new Response(null, { status: 500 }), [500, 2_000]],
    ["a body that breaks off", () => new Response(new ReadableStream({ start: (stream) => stream.error(new Error("reset")) })), [500, 2_000]],
  ])("gives up after a few tries at %s", async (_name, answer, expected) => {
    const waits: number[] = [];
    const result = await downloadRecoveryBundle({
      cellUrl: "http://127.0.0.1:8787",
      token: "grant-token",
      outputDir: scratch(),
      fetchImpl: async () => answer(),
      wait: async (ms) => void waits.push(ms),
    });
    expect(result).toMatchObject({ ok: false, reason: "cell-unreachable" });
    expect(waits).toEqual(expected);
  });

  it("asks again after one server error and one broken connection", async () => {
    let failures = 2;
    const served = cell();
    const result = await downloadRecoveryBundle({
      cellUrl: "http://127.0.0.1:8787",
      token: "grant-token",
      outputDir: scratch(),
      fetchImpl: async (...request) => {
        if (String(request[0]).endsWith("/a-1") && failures > 0) {
          failures -= 1;
          if (failures === 1) throw new Error("reset");
          return new Response(null, { status: 503 });
        }
        return served(...request);
      },
      wait: async () => {},
    });
    expect(result).toMatchObject({ ok: true });
  });

  it("says an archive could not be reached when its bytes break off", async () => {
    const answers = cell();
    const result = await downloadRecoveryBundle({
      cellUrl: "http://127.0.0.1:8787",
      token: "grant-token",
      outputDir: scratch(),
      fetchImpl: (async (input: string | URL | Request) => {
        if (!String(input).endsWith("/a-1")) return answers(input);
        const body = new ReadableStream({ start: (controller) => controller.error(new TypeError("terminated")) });
        return new Response(body, { status: 200 });
      }) as typeof fetch,
    });
    expect(result).toMatchObject({ ok: false, reason: "archive-unavailable" });
  });

  it("refuses ciphertext that does not match the digest the listing named", async () => {
    const outputDir = scratch();

    const result = await downloadRecoveryBundle({
      cellUrl: "http://127.0.0.1:8787",
      token: "grant-token",
      outputDir,
      fetchImpl: cell({
        objects: {
          "a-1": new TextEncoder().encode("not-what-was-promised"),
          "a-2": ARCHIVE_TWO,
        },
      }),
    });

    expect(result).toMatchObject({
      ok: false,
      reason: "incomplete",
      missingArchives: [{ archiveId: "a-1", why: expect.stringContaining("digest") }],
    });
    expect(existsSync(join(outputDir, "bundle.json"))).toBe(false);
  });

  it("fails when a listing returns fewer rows than the manifest counts", async () => {
    const outputDir = scratch();

    const result = await downloadRecoveryBundle({
      cellUrl: "http://127.0.0.1:8787",
      token: "grant-token",
      outputDir,
      fetchImpl: cell({ manifestCounts: { sessions: 9, hours: 1, archives: 2 } }),
    });

    expect(result).toMatchObject({ ok: false, reason: "incomplete" });
    expect(result.ok === false && result.detail).toContain("9 sessions");
    expect(existsSync(join(outputDir, "bundle.json"))).toBe(false);
  });

  it("tells a refused grant apart from a deleted copy", async () => {
    const refused = await downloadRecoveryBundle({
      cellUrl: "http://127.0.0.1:8787",
      token: "grant-token",
      outputDir: scratch(),
      fetchImpl: cell({ status: (path) => (path.endsWith("manifest") ? 401 : null) }),
    });
    expect(refused).toMatchObject({ ok: false, reason: "grant-invalid" });

    const deleted = await downloadRecoveryBundle({
      cellUrl: "http://127.0.0.1:8787",
      token: "grant-token",
      outputDir: scratch(),
      fetchImpl: cell({ status: (path) => (path.endsWith("manifest") ? 410 : null) }),
    });
    expect(deleted).toMatchObject({ ok: false, reason: "copy-deleted" });
    expect(deleted.ok === false && deleted.detail).toContain("deleted");
  });

  it("says an unreachable archive store is unavailable, never that the archive is gone", async () => {
    const result = await downloadRecoveryBundle({
      cellUrl: "http://127.0.0.1:8787",
      token: "grant-token",
      outputDir: scratch(),
      fetchImpl: cell({
        status: (path) => (path.startsWith("/recovery/v1/archives/") ? 503 : null),
      }),
    });

    expect(result).toMatchObject({ ok: false, reason: "archive-unavailable" });
    expect(result.ok === false && result.detail).toContain("unavailable");
  });

  it("writes nothing outside of its folder when a listing names an archive that way", async () => {
    const outputDir = scratch();
    const result = await downloadRecoveryBundle({
      cellUrl: "http://127.0.0.1:8787",
      token: "grant-token",
      outputDir,
      fetchImpl: cell({ archives: [{ ...pointer("a-1", ARCHIVE_ONE), archiveId: "../../outside" }] }),
    });
    expect(result).toMatchObject({ ok: false, reason: "incomplete" });
    expect(readdirSync(join(outputDir, ".."))).toEqual(["bundle"]);
  });

  it.each([
    ["is a file", (file: string) => file],
    ["is below a file", (file: string) => join(file, "bundle")],
  ])("says so when the output %s", async (_name, target) => {
    const file = scratch();
    writeFileSync(file, "taken");
    const result = await downloadRecoveryBundle({
      cellUrl: "http://127.0.0.1:8787",
      token: "grant-token",
      outputDir: target(file),
      fetchImpl: cell(),
    });
    expect(result).toMatchObject({ ok: false, reason: "output-unusable", partialPath: null });
    expect(readFileSync(file, "utf8")).toBe("taken");
  });

  it("says so when the output folder disappears on the way", async () => {
    const outputDir = scratch();
    const served = cell();
    const result = await downloadRecoveryBundle({
      cellUrl: "http://127.0.0.1:8787",
      token: "grant-token",
      outputDir,
      fetchImpl: async (...request) => {
        if (String(request[0]).endsWith("/a-1")) rmSync(outputDir, { recursive: true });
        return served(...request);
      },
    });
    expect(result).toMatchObject({ ok: false, reason: "output-unusable" });
  });

  it("refuses to assemble into a directory that already holds files", async () => {
    // Overwriting in place could leave one download's objects beside another's
    // manifest, and the receipt would describe neither.
    const outputDir = scratch();
    mkdirSync(outputDir, { recursive: true });
    writeFileSync(join(outputDir, "manifest.json"), "{}");

    const result = await downloadRecoveryBundle({
      cellUrl: "http://127.0.0.1:8787",
      token: "grant-token",
      outputDir,
      fetchImpl: cell(),
    });

    expect(result).toMatchObject({ ok: false, reason: "output-not-empty" });
  });

  it("prints the missing archives and does not end as a success", async () => {
    vi.stubEnv("SEORAK_RECOVERY_TOKEN", "grant-token");
    vi.stubGlobal("fetch", cell({ objects: { "a-1": ARCHIVE_ONE } }));
    const lines: string[] = [];
    const print = vi.spyOn(console, "error").mockImplementation((line) => void lines.push(String(line)));
    try {
      expect(await cmdRecoveryDownload({ cell: "http://127.0.0.1:8787", output: scratch() })).toBe(1);
      expect(lines).toContain("  missing archive a-2: the cell no longer holds it");
    } finally {
      print.mockRestore();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });
});
