/*
 * Loopback-only `/project-icons*` route contract & hardening tests (Phase 3 Tier 1).
 *
 * Verifies:
 *   - Real SVG/PNG icons discovered from registered repos are served with strict headers.
 *   - SVG responses include `Content-Security-Policy: default-src 'none'; sandbox`.
 *   - Symlink escape outside repoRoot is refused (`204`).
 *   - Files exceeding 128 KB or containing `<script>` are refused.
 *   - Path traversal / malformed `repoId` is refused (`400`).
 *   - Inventory (`GET /project-icons`) never leaks local filesystem paths.
 *   - Custom local overrides (`PUT` / `DELETE`) enforce Origin + CSRF, byte limit,
 *     and magic-byte validation, take precedence over repo icons, and reset cleanly.
 *   - Non-loopback (self-hosted) bindings refuse `/project-icons*` cleanly.
 */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  constants,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { request, type IncomingHttpHeaders, type Server } from "node:http";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seorakRoutes } from "@seorak/types";
import { afterEach, describe, expect, it } from "vitest";
import {
  createLocalPlaneServer,
  startSelfHostedPlane,
  type StartedLocalPlane,
} from "../src/local-plane.ts";
import { MAX_PROJECT_ICON_BYTES } from "../src/local-project-icons.ts";
import { reposRegistryPath, selfHostedCredentialPath } from "../src/paths.ts";
import { mintSelfHostedCredential, resolveSelfHostedBinding } from "../src/plane-binding.ts";
import { freePort } from "./support/free-port.ts";

// Valid 1x1 transparent PNG
const VALID_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const VALID_SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" rx="4" fill="#0ea5e9"/></svg>',
  "utf8",
);
const OVERRIDE_SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6" fill="#10b981"/></svg>',
  "utf8",
);

const tempDirs: string[] = [];
const servers: Server[] = [];
const startedPlanes: StartedLocalPlane[] = [];

afterEach(async () => {
  for (const plane of startedPlanes.splice(0)) {
    await plane.close();
  }
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startLoopback(directory: string): Promise<{ port: number; origin: string }> {
  const server = createLocalPlaneServer({ directory });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address !== "object") throw new Error("expected bound port");
  return { port: address.port, origin: `http://127.0.0.1:${address.port}` };
}

function httpCall(
  port: number,
  method: string,
  path: string,
  options: {
    headers?: Record<string, string>;
    body?: Buffer;
  } = {},
): Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: "127.0.0.1",
        port,
        method,
        path,
        headers: {
          host: `127.0.0.1:${port}`,
          ...(options.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

async function fetchCsrf(port: number): Promise<string> {
  const res = await httpCall(port, "GET", seorakRoutes.authCheck());
  expect(res.status).toBe(200);
  const parsed = JSON.parse(res.body.toString("utf8")) as { csrfToken?: string };
  expect(typeof parsed.csrfToken).toBe("string");
  return parsed.csrfToken!;
}

describe("loopback /project-icons routes", () => {
  it("serves real repo SVG and PNG icons with strict security headers and honest 204 fallback", async () => {
    const stateDir = makeTempDir("seorak-icons-state-");
    const repoSvg = makeTempDir("seorak-repo-svg-");
    const repoPng = makeTempDir("seorak-repo-png-");
    const repoEmpty = makeTempDir("seorak-repo-empty-");

    mkdirSync(join(repoSvg, "app"), { recursive: true });
    writeFileSync(join(repoSvg, "app", "icon.svg"), VALID_SVG);

    mkdirSync(join(repoPng, "public"), { recursive: true });
    writeFileSync(join(repoPng, "public", "favicon.png"), VALID_PNG);

    writeFileSync(
      reposRegistryPath(stateDir),
      JSON.stringify({
        repo_svg_001: { toplevel: repoSvg, repoLabel: "svg-app", lastSeenAt: "2026-12-20T00:00:00Z" },
        repo_png_002: { toplevel: repoPng, repoLabel: "png-app", lastSeenAt: "2026-12-20T00:00:00Z" },
        repo_empty_3: { toplevel: repoEmpty, repoLabel: "empty-app", lastSeenAt: "2026-12-20T00:00:00Z" },
      }),
      "utf8",
    );

    const { port } = await startLoopback(stateDir);

    // Inventory never leaks local paths
    const inv = await httpCall(port, "GET", seorakRoutes.projectIcons());
    expect(inv.status).toBe(200);
    const invText = inv.body.toString("utf8");
    expect(invText).not.toContain(repoSvg);
    expect(invText).not.toContain(repoPng);
    expect(invText).not.toContain(repoEmpty);
    expect(JSON.parse(invText)).toEqual({
      available: {
        repo_svg_001: "repo",
        repo_png_002: "repo",
      },
      overrides: [],
    });

    // SVG carries nosniff, no-store, and strict sandbox CSP
    const svgRes = await httpCall(port, "GET", seorakRoutes.projectIcon("repo_svg_001"));
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers["content-type"]).toBe("image/svg+xml");
    expect(svgRes.headers["x-content-type-options"]).toBe("nosniff");
    expect(svgRes.headers["cache-control"]).toBe("no-store");
    expect(svgRes.headers["content-security-policy"]).toBe("default-src 'none'; sandbox");
    expect(svgRes.body.equals(VALID_SVG)).toBe(true);

    // PNG carries nosniff and no-store
    const pngRes = await httpCall(port, "GET", seorakRoutes.projectIcon("repo_png_002"));
    expect(pngRes.status).toBe(200);
    expect(pngRes.headers["content-type"]).toBe("image/png");
    expect(pngRes.headers["x-content-type-options"]).toBe("nosniff");
    expect(pngRes.body.equals(VALID_PNG)).toBe(true);

    // Repo without icon returns honest 204
    const emptyRes = await httpCall(port, "GET", seorakRoutes.projectIcon("repo_empty_3"));
    expect(emptyRes.status).toBe(204);
    expect(emptyRes.body.length).toBe(0);

    // Invalid / traversal repoIds are rejected with 400
    const badRes = await httpCall(port, "GET", "/project-icons/..%2Fsecret");
    expect(badRes.status).toBe(400);
  });

  it("does not look for an icon in a folder that does not answer", async () => {
    const stateDir = makeTempDir("seorak-icons-state-");
    const [away, there] = [makeTempDir("seorak-repo-away-"), makeTempDir("seorak-repo-there-")];
    for (const folder of [away, there]) writeFileSync(join(folder, "favicon.svg"), VALID_SVG);
    // Whoever reads `.git` of this one waits until the end of the test.
    const pipe = join(away, ".git");
    execFileSync("mkfifo", [pipe]);
    writeFileSync(
      reposRegistryPath(stateDir),
      JSON.stringify({
        repo_away: { toplevel: away, repoLabel: "away", lastSeenAt: "2026-12-20T00:00:00Z" },
        repo_there: { toplevel: there, repoLabel: "there", lastSeenAt: "2026-12-20T00:00:00Z" },
      }),
    );
    try {
      const { port, origin } = await startLoopback(stateDir);
      const headers = { origin, "x-seorak-csrf": await fetchCsrf(port), "content-type": "image/svg+xml" };
      const icon = seorakRoutes.projectIcon("repo_away");
      const inventory = await httpCall(port, "GET", seorakRoutes.projectIcons());
      expect(JSON.parse(inventory.body.toString("utf8"))).toEqual({ available: { repo_there: "repo" }, overrides: [] });
      expect((await httpCall(port, "GET", icon)).status).toBe(204);
      expect((await httpCall(port, "GET", seorakRoutes.projectIcon("repo_there"))).body.equals(VALID_SVG)).toBe(true);

      // An icon of the developer's own does not lie there.
      expect((await httpCall(port, "PUT", icon, { headers, body: OVERRIDE_SVG })).status).toBe(200);
      expect((await httpCall(port, "GET", icon)).body.equals(OVERRIDE_SVG)).toBe(true);
      const reset = await httpCall(port, "DELETE", icon, { headers });
      expect(JSON.parse(reset.body.toString("utf8"))).toMatchObject({ ok: true, source: null });
    } finally {
      closeSync(openSync(pipe, constants.O_RDWR | constants.O_NONBLOCK));
    }
  });

  it("refuses symlink escape outside repoRoot, oversized icons, and script-bearing SVGs", async () => {
    const stateDir = makeTempDir("seorak-icons-sec-");
    const outsideDir = makeTempDir("seorak-outside-");
    const repoSymlink = makeTempDir("seorak-repo-symlink-");
    const repoBig = makeTempDir("seorak-repo-big-");
    const repoScript = makeTempDir("seorak-repo-script-");

    const outsideSvg = join(outsideDir, "secret.svg");
    writeFileSync(outsideSvg, VALID_SVG);
    mkdirSync(join(repoSymlink, "public"), { recursive: true });
    symlinkSync(outsideSvg, join(repoSymlink, "public", "favicon.svg"));

    mkdirSync(join(repoBig, "public"), { recursive: true });
    const oversizedPng = Buffer.concat([VALID_PNG, Buffer.alloc(MAX_PROJECT_ICON_BYTES + 16, 0x41)]);
    writeFileSync(join(repoBig, "public", "favicon.png"), oversizedPng);

    mkdirSync(join(repoScript, "public"), { recursive: true });
    writeFileSync(
      join(repoScript, "public", "favicon.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      "utf8",
    );

    writeFileSync(
      reposRegistryPath(stateDir),
      JSON.stringify({
        repo_sym_001: { toplevel: repoSymlink, repoLabel: "sym", lastSeenAt: "2026-12-20T00:00:00Z" },
        repo_big_002: { toplevel: repoBig, repoLabel: "big", lastSeenAt: "2026-12-20T00:00:00Z" },
        repo_xss_003: { toplevel: repoScript, repoLabel: "xss", lastSeenAt: "2026-12-20T00:00:00Z" },
      }),
      "utf8",
    );

    const { port } = await startLoopback(stateDir);

    expect((await httpCall(port, "GET", seorakRoutes.projectIcon("repo_sym_001"))).status).toBe(204);
    expect((await httpCall(port, "GET", seorakRoutes.projectIcon("repo_big_002"))).status).toBe(204);
    expect((await httpCall(port, "GET", seorakRoutes.projectIcon("repo_xss_003"))).status).toBe(204);
  });

  it("supports CSRF-protected custom icon upload and reset with precedence over disk icons", async () => {
    const stateDir = makeTempDir("seorak-icons-override-");
    const repoDir = makeTempDir("seorak-repo-ov-");
    mkdirSync(join(repoDir, "public"), { recursive: true });
    writeFileSync(join(repoDir, "public", "favicon.png"), VALID_PNG);

    writeFileSync(
      reposRegistryPath(stateDir),
      JSON.stringify({
        repo_ov_0001: { toplevel: repoDir, repoLabel: "ov-app", lastSeenAt: "2026-12-20T00:00:00Z" },
      }),
      "utf8",
    );

    const { port, origin } = await startLoopback(stateDir);
    const csrf = await fetchCsrf(port);

    // Missing CSRF is rejected
    const noCsrf = await httpCall(port, "PUT", seorakRoutes.projectIcon("repo_ov_0001"), {
      headers: { origin, "content-type": "image/svg+xml" },
      body: OVERRIDE_SVG,
    });
    expect(noCsrf.status).toBe(403);

    // Wrong media type rejected
    const badMime = await httpCall(port, "PUT", seorakRoutes.projectIcon("repo_ov_0001"), {
      headers: { origin, "x-seorak-csrf": csrf, "content-type": "text/html" },
      body: Buffer.from("<html></html>"),
    });
    expect(badMime.status).toBe(415);

    // Magic-byte mismatch rejected
    const badBytes = await httpCall(port, "PUT", seorakRoutes.projectIcon("repo_ov_0001"), {
      headers: { origin, "x-seorak-csrf": csrf, "content-type": "image/png" },
      body: Buffer.from("not a png"),
    });
    expect(badBytes.status).toBe(400);

    // Oversized upload rejected
    const tooLarge = await httpCall(port, "PUT", seorakRoutes.projectIcon("repo_ov_0001"), {
      headers: { origin, "x-seorak-csrf": csrf, "content-type": "image/png" },
      body: Buffer.concat([VALID_PNG, Buffer.alloc(MAX_PROJECT_ICON_BYTES + 1, 0)]),
    });
    expect(tooLarge.status).toBe(413);

    // Valid SVG override succeeds and overrides disk PNG
    const putOk = await httpCall(port, "PUT", seorakRoutes.projectIcon("repo_ov_0001"), {
      headers: { origin, "x-seorak-csrf": csrf, "content-type": "image/svg+xml" },
      body: OVERRIDE_SVG,
    });
    expect(putOk.status).toBe(200);
    expect(JSON.parse(putOk.body.toString("utf8"))).toEqual({
      ok: true,
      repoId: "repo_ov_0001",
      source: "custom",
    });

    const servedCustom = await httpCall(port, "GET", seorakRoutes.projectIcon("repo_ov_0001"));
    expect(servedCustom.status).toBe(200);
    expect(servedCustom.headers["content-type"]).toBe("image/svg+xml");
    expect(servedCustom.headers["x-seorak-icon-source"]).toBe("custom");
    expect(servedCustom.body.equals(OVERRIDE_SVG)).toBe(true);

    const invAfterPut = await httpCall(port, "GET", seorakRoutes.projectIcons());
    expect(JSON.parse(invAfterPut.body.toString("utf8"))).toEqual({
      available: { repo_ov_0001: "custom" },
      overrides: ["repo_ov_0001"],
    });

    // Reset removes custom override and falls back to repo disk PNG
    const delOk = await httpCall(port, "DELETE", seorakRoutes.projectIcon("repo_ov_0001"), {
      headers: { origin, "x-seorak-csrf": csrf },
    });
    expect(delOk.status).toBe(200);
    expect(JSON.parse(delOk.body.toString("utf8"))).toEqual({
      ok: true,
      repoId: "repo_ov_0001",
      source: "repo",
    });

    const servedFallback = await httpCall(port, "GET", seorakRoutes.projectIcon("repo_ov_0001"));
    expect(servedFallback.status).toBe(200);
    expect(servedFallback.headers["content-type"]).toBe("image/png");
    expect(servedFallback.headers["x-seorak-icon-source"]).toBe("repo");
    expect(servedFallback.body.equals(VALID_PNG)).toBe(true);
  });

  it("never exposes /project-icons on the self-hosted non-loopback binding", async () => {
    const stateDir = makeTempDir("seorak-icons-sh-");
    const repoDir = makeTempDir("seorak-repo-sh-");
    mkdirSync(join(repoDir, "public"), { recursive: true });
    writeFileSync(join(repoDir, "public", "favicon.png"), VALID_PNG);
    writeFileSync(
      reposRegistryPath(stateDir),
      JSON.stringify({
        repo_sh_0001: { toplevel: repoDir, repoLabel: "sh-app", lastSeenAt: "2026-12-20T00:00:00Z" },
      }),
      "utf8",
    );

    const certPath = join(stateDir, "cert.pem");
    const keyPath = join(stateDir, "key.pem");
    execFileSync("openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
    ], { stdio: "ignore" });
    chmodSync(keyPath, 0o600);

    const credPath = selfHostedCredentialPath(stateDir);
    const token = mintSelfHostedCredential(credPath);
    const port = await freePort();
    const binding = resolveSelfHostedBinding(
      {
        SEORAK_SELF_HOSTED_ORIGIN: `https://seorak.example.test:${port}`,
        SEORAK_SELF_HOSTED_BIND: "127.0.0.1",
        SEORAK_SELF_HOSTED_TLS_CERT: certPath,
        SEORAK_SELF_HOSTED_TLS_KEY: keyPath,
      },
      { credentialPath: credPath, loopbackPort: 4317 },
    );
    expect(binding).not.toBeNull();
    const plane = await startSelfHostedPlane(binding!, { directory: stateDir });
    startedPlanes.push(plane);
    const addr = plane.server.address();
    if (!addr || typeof addr !== "object") throw new Error("expected TLS port");

    const status = await new Promise<number>((resolve, reject) => {
      const req = httpsRequest(
        {
          hostname: "127.0.0.1",
          port: addr.port,
          path: seorakRoutes.projectIcon("repo_sh_0001"),
          method: "GET",
          rejectUnauthorized: false,
          headers: {
            host: `seorak.example.test:${port}`,
            authorization: `Bearer ${token}`,
          },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(status).toBe(404);
  });
});
