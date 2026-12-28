import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/** Never spawn a real browser during tests; record every default openBrowser spawn instead. */
const spawnedBrowsers = vi.hoisted(
  () => [] as Array<{ command: string; args: readonly string[]; options: unknown; unreffed: boolean }>,
);
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: (command: string, args: readonly string[] = [], options?: unknown) => {
      const entry = { command, args: [...args], options, unreffed: false };
      spawnedBrowsers.push(entry);
      return {
        on: () => undefined,
        unref: () => {
          entry.unreffed = true;
        },
      } as unknown as ReturnType<typeof actual.spawn>;
    },
  };
});
import {
  listSavedConnections,
  loadSavedConnection,
  parseSavedConnection,
  saveConnection,
  selectSavedConnection,
  type SavedConnection,
} from "../src/connection.ts";
import {
  DEFAULT_CONTROL_PLANE_URL,
  loginWithDeviceCode,
  openBrowserCommand,
  safeBrowserUrl,
} from "../src/device-login.ts";

const CONNECTION: SavedConnection = {
  schemaVersion: 1,
  workerUrl: "https://cell.example/",
  ingestToken: `srki_${"1".repeat(32)}_${"2".repeat(64)}`,
  readToken: `srkr_${"3".repeat(32)}_${"4".repeat(64)}`,
};

const roots: string[] = [];

function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

afterEach(() => {
  spawnedBrowsers.length = 0;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("saved hosted connection", () => {
  it("writes a validated mode-0600 file and reads its canonical URL", async () => {
    const root = tempRoot("seorak-connection-");
    const path = join(root, "state", "connection.json");
    await saveConnection(CONNECTION, path);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(loadSavedConnection(path)).toEqual({
      ...CONNECTION,
      workerUrl: "https://cell.example",
    });
    expect(readFileSync(path, "utf8")).not.toContain("undefined");
  });

  it("rejects plaintext, credentialed, or malformed targets", () => {
    expect(
      parseSavedConnection({ ...CONNECTION, workerUrl: "http://cell.example" }),
    ).toBeNull();
    expect(
      parseSavedConnection({
        ...CONNECTION,
        workerUrl: "https://token@cell.example",
      }),
    ).toBeNull();
    expect(
      parseSavedConnection({ ...CONNECTION, ingestToken: "" }),
    ).toBeNull();
  });

  it("keeps Personal and Shared credentials isolated and switches explicitly", async () => {
    const root = tempRoot("seorak-homes-");
    const path = join(root, "connection.json");
    const personal: SavedConnection = {
      ...CONNECTION,
      home: { id: "person-1", kind: "personal", name: "Personal" },
    };
    const shared: SavedConnection = {
      ...CONNECTION,
      workerUrl: "https://workspace.example",
      ingestToken: `srki_${"5".repeat(32)}_${"6".repeat(64)}`,
      readToken: `srkr_${"7".repeat(32)}_${"8".repeat(64)}`,
      home: {
        id: "ws_123",
        kind: "workspace",
        name: "Cedar",
        memberId: "member_123",
      },
    };
    await saveConnection(personal, path);
    await saveConnection(shared, path);
    expect(loadSavedConnection(path)).toEqual(shared);
    const canonicalPersonal = {
      ...personal,
      workerUrl: "https://cell.example",
    };
    expect(listSavedConnections(path)).toEqual([canonicalPersonal, shared]);

    expect(await selectSavedConnection("Personal", path)).toEqual(canonicalPersonal);
    expect(loadSavedConnection(path)).toEqual(canonicalPersonal);
    expect(readFileSync(path, "utf8")).toContain('"schemaVersion": 2');
  });

  it("preserves an existing Personal login when the first Shared home is added", async () => {
    const root = tempRoot("seorak-legacy-home-");
    const path = join(root, "connection.json");
    const shared: SavedConnection = {
      ...CONNECTION,
      workerUrl: "https://workspace.example",
      ingestToken: `srki_${"5".repeat(32)}_${"6".repeat(64)}`,
      readToken: `srkr_${"7".repeat(32)}_${"8".repeat(64)}`,
      home: {
        id: "ws_123",
        kind: "workspace",
        name: "Cedar",
        memberId: "member_123",
      },
    };

    await saveConnection(CONNECTION, path);
    await saveConnection(shared, path);

    expect(listSavedConnections(path).map((connection) => connection.home)).toEqual([
      { id: "personal", kind: "personal", name: "Personal" },
      shared.home,
    ]);
    expect(await selectSavedConnection("Personal", path)).toMatchObject({
      workerUrl: "https://cell.example",
      ingestToken: CONNECTION.ingestToken,
      readToken: CONNECTION.readToken,
    });
  });
});

describe("collector device login", () => {
  it("uses PKCE, tolerates pending, and saves credentials only after approval", async () => {
    const saved = vi.fn();
    const prompted: string[] = [];
    const responses = [
      new Response(
        JSON.stringify({
          clientKind: "collector",
          deviceCode: "d".repeat(64),
          userCode: "ABCD-EFGH",
          verificationUri: "https://control.example/device",
          verificationUriComplete:
            "https://control.example/device?user_code=ABCD-EFGH",
          expiresIn: 600,
          interval: 2,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
      new Response(JSON.stringify({ error: "authorization_pending" }), {
        status: 428,
        headers: { "content-type": "application/json" },
      }),
      new Response(
        JSON.stringify({
          clientKind: "collector",
          workerUrl: "https://cell.example",
          ingestToken: CONNECTION.ingestToken,
          readToken: CONNECTION.readToken,
          home: {
            id: "ws_123",
            kind: "workspace",
            name: "Cedar",
            memberId: "member_123",
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    ];
    const fetchImpl = vi.fn<typeof fetch>(async () => responses.shift()!);
    vi.useFakeTimers({ toFake: ["Date"] });
    await loginWithDeviceCode({
      noBrowser: true,
      fetchImpl,
      onPrompt: (line) => prompted.push(line),
      save: saved,
      // A clock that is set while the person approves does not end the code.
      wait: async () => void vi.setSystemTime(Date.now() + 86_400_000),
    }).finally(() => vi.useRealTimers());
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    const startBody = JSON.parse(
      String(fetchImpl.mock.calls[0]?.[1]?.body),
    ) as { codeChallenge: string; clientKind: string };
    expect(startBody.codeChallenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(startBody.clientKind).toBe("collector");
    const pollBody = JSON.parse(
      String(fetchImpl.mock.calls[1]?.[1]?.body),
    ) as { codeVerifier: string };
    expect(pollBody.codeVerifier.length).toBeGreaterThanOrEqual(43);
    // Against the default control plane, named through the constant rather
    // than spelled out again: one copy of that origin is the whole reason the
    // identifier register has an entry for it.
    expect(String(fetchImpl.mock.calls[0]?.[0])).toBe(
      `${DEFAULT_CONTROL_PLANE_URL}/device/code`,
    );
    expect(String(fetchImpl.mock.calls[3]?.[0])).toBe(
      `${DEFAULT_CONTROL_PLANE_URL}/device/token/ack`,
    );
    expect(saved).toHaveBeenCalledWith({
      schemaVersion: 1,
      workerUrl: "https://cell.example",
      ingestToken: CONNECTION.ingestToken,
      readToken: CONNECTION.readToken,
      home: {
        id: "ws_123",
        kind: "workspace",
        name: "Cedar",
        memberId: "member_123",
      },
    });
    expect(prompted.join("\n")).toContain("ABCD-EFGH");
    expect(prompted.join("\n")).not.toContain(CONNECTION.ingestToken);
    expect(prompted.join("\n")).not.toContain(CONNECTION.readToken);
  });

  it("validates browser launch URLs strictly by https, exact origin, no credentials, and no control chars", () => {
    const allowed = "https://control.example";
    expect(
      safeBrowserUrl(`${allowed}/device?user_code=ABCD-EFGH#verify`, allowed),
    ).toBe(`${allowed}/device?user_code=ABCD-EFGH#verify`);
    expect(safeBrowserUrl(`${allowed}/device?q=a b`, allowed)).toBe(
      `${allowed}/device?q=a%20b`,
    );

    // Empty, malformed, non-https, mismatched origin, subdomain spoofing, credentials, and control chars are refused.
    for (const bad of [
      "",
      "not a url",
      "http://control.example/device",
      "http://localhost:8787/device",
      "https://evil.example/device",
      "https://control.example.evil.example/device",
      "https://sub.control.example/device",
      "https://control.example:8443/device",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "ms-msdt:/id%20PCWDiagnostic",
      "https://user:pass@control.example/device",
      "https://user@control.example/device",
      "https://:pass@control.example/device",
      "https://control.example/device\r\n&calc",
      "https://control.example/device\nfoo",
      "https://control.example/device\x00",
      "https://control.example/device\x1f",
      "https://control.example/device\x7f",
      "https://control.example/device\tfoo",
    ]) {
      expect(safeBrowserUrl(bad, allowed), bad).toBeNull();
    }

    // Even when the control plane itself is local http://localhost, safeBrowserUrl refuses http://.
    expect(
      safeBrowserUrl("http://localhost:8787/device?user_code=ABCD", "http://localhost:8787"),
    ).toBeNull();
  });

  it("builds direct non-shell browser commands on darwin, win32, and linux", () => {
    const url = `${DEFAULT_CONTROL_PLANE_URL}/device?user_code=ABCD-EFGH`;
    expect(openBrowserCommand(url, "darwin")).toEqual({
      command: "open",
      args: [url],
    });
    expect(openBrowserCommand(url, "win32")).toEqual({
      command: "rundll32.exe",
      args: ["url.dll,FileProtocolHandler", url],
    });
    expect(openBrowserCommand(url, "win32").command).not.toBe("cmd");
    expect(openBrowserCommand(url, "linux")).toEqual({
      command: "xdg-open",
      args: [url],
    });
  });

  it("opens only a validated same-origin https URL and falls back to printed prompt on unsafe URLs", async () => {
    const runLogin = async (opts: {
      controlPlaneUrl?: string;
      verificationUri: string;
      verificationUriComplete: string;
      noBrowser?: boolean;
    }) => {
      const saved = vi.fn();
      const prompted: string[] = [];
      const opener = vi.fn();
      const responses = [
        new Response(
          JSON.stringify({
            clientKind: "collector",
            deviceCode: "d".repeat(64),
            userCode: "ABCD-EFGH",
            verificationUri: opts.verificationUri,
            verificationUriComplete: opts.verificationUriComplete,
            expiresIn: 600,
            interval: 1,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
        new Response(
          JSON.stringify({
            clientKind: "collector",
            workerUrl: "https://cell.example",
            ingestToken: CONNECTION.ingestToken,
            readToken: CONNECTION.readToken,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ];
      await loginWithDeviceCode({
        ...(opts.controlPlaneUrl === undefined ? {} : { controlPlaneUrl: opts.controlPlaneUrl }),
        ...(opts.noBrowser === undefined ? {} : { noBrowser: opts.noBrowser }),
        fetchImpl: vi.fn(async () => responses.shift()!),
        onPrompt: (line) => prompted.push(line),
        save: saved,
        wait: async () => undefined,
        openBrowser: opener,
      });
      return { opener, prompted };
    };

    // Valid same-origin https URL calls opener with canonicalized URL.
    const good = await runLogin({
      verificationUri: `${DEFAULT_CONTROL_PLANE_URL}/device`,
      verificationUriComplete: `${DEFAULT_CONTROL_PLANE_URL}/device?user_code=ABCD EFGH`,
    });
    expect(good.opener).toHaveBeenCalledTimes(1);
    expect(good.opener).toHaveBeenCalledWith(
      `${DEFAULT_CONTROL_PLANE_URL}/device?user_code=ABCD%20EFGH`,
    );

    // Unsafe URLs (foreign origin, http:// loopback, javascript:, control char) never call opener; prompt still prints.
    const defaultHost = new URL(DEFAULT_CONTROL_PLANE_URL).host;
    for (const [controlPlaneUrl, badUrl] of [
      [undefined, `https://${defaultHost}.evil.example/device?user_code=ABCD-EFGH`],
      ["http://localhost:8787", "http://localhost:8787/device?user_code=ABCD-EFGH"],
      [undefined, "javascript:alert(1)"],
      [undefined, `${DEFAULT_CONTROL_PLANE_URL}/device\r\n&calc`],
    ] as const) {
      const refused = await runLogin({
        ...(controlPlaneUrl === undefined ? {} : { controlPlaneUrl }),
        verificationUri: `${controlPlaneUrl ?? DEFAULT_CONTROL_PLANE_URL}/device`,
        verificationUriComplete: badUrl,
      });
      expect(refused.opener, badUrl).not.toHaveBeenCalled();
      expect(refused.prompted.join("\n")).toContain("Open ");
      expect(refused.prompted.join("\n")).toContain("Enter code ABCD-EFGH");
    }

    // noBrowser suppresses opener even for a valid URL.
    const suppressed = await runLogin({
      verificationUri: `${DEFAULT_CONTROL_PLANE_URL}/device`,
      verificationUriComplete: `${DEFAULT_CONTROL_PLANE_URL}/device?user_code=ABCD-EFGH`,
      noBrowser: true,
    });
    expect(suppressed.opener).not.toHaveBeenCalled();

    // Default openBrowser spawns the direct platform opener (detached, stdio ignore, unreffed) for a valid URL and nothing for an unsafe URL.
    spawnedBrowsers.length = 0;
    const defaultResponses = [
      new Response(
        JSON.stringify({
          clientKind: "collector",
          deviceCode: "d".repeat(64),
          userCode: "ABCD-EFGH",
          verificationUri: `${DEFAULT_CONTROL_PLANE_URL}/device`,
          verificationUriComplete: `${DEFAULT_CONTROL_PLANE_URL}/device?user_code=ABCD-EFGH`,
          expiresIn: 600,
          interval: 1,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
      new Response(
        JSON.stringify({
          clientKind: "collector",
          workerUrl: "https://cell.example",
          ingestToken: CONNECTION.ingestToken,
          readToken: CONNECTION.readToken,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    ];
    await loginWithDeviceCode({
      fetchImpl: vi.fn(async () => defaultResponses.shift()!),
      onPrompt: () => undefined,
      save: vi.fn(),
      wait: async () => undefined,
    });
    const expectedCmd = openBrowserCommand(`${DEFAULT_CONTROL_PLANE_URL}/device?user_code=ABCD-EFGH`);
    expect(spawnedBrowsers).toEqual([
      {
        command: expectedCmd.command,
        args: expectedCmd.args,
        options: { detached: true, stdio: "ignore" },
        unreffed: true,
      },
    ]);
  });
});
