/**
 * chat-config-damaged.test.ts: a chat-config.json that is there and does not tell what it
 * holds. It keeps the person's API key, so no save may put the defaults in its place, and
 * a power cut right after a save must not leave such a file.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readLocalChatConfig } from "../src/local-chat-config.ts";
import { createLocalPlaneServer } from "../src/local-plane.ts";

/** The files that a power cut empties: no flush has taken their content to the disk. */
const unflushed = vi.hoisted(() => new Set<string>());

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    writeFileSync: (path: string, text: string, options?: { flush?: boolean }) => {
      actual.writeFileSync(path, text, options as object);
      if (options?.flush !== true) unflushed.add(path);
    },
    renameSync: (from: string, to: string) => {
      actual.renameSync(from, to);
      if (unflushed.delete(from)) unflushed.add(to);
    },
  };
});

let directory: string;
let path: string;
let server: Server;

beforeEach(async () => {
  unflushed.clear();
  directory = mkdtempSync(join(tmpdir(), "seorak-chat-config-"));
  path = join(directory, "chat-config.json");
  server = createLocalPlaneServer({ directory, assetsDirectory: null });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

const put = (body: unknown) =>
  fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/chat/config`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

it("saves nothing over a damaged file, and says which one", async () => {
  const cut = '{"provider":"openai","apiKey":"sk-kept';
  writeFileSync(path, cut);
  const answer = await put({ model: "gpt-4o" });
  expect(answer.status).toBe(503);
  expect(await answer.json()).toEqual({
    error:
      "chat-config.json is damaged, so nothing was saved. Repair it, or delete it to start again with the defaults",
  });
  expect(readFileSync(path, "utf8")).toBe(cut);
});

it("saves nothing over a file that cannot be read", async () => {
  // Fails to be read like a file of another user, also for a test that runs as root.
  mkdirSync(path);
  const answer = await put({ model: "gpt-4o" });
  expect(answer.status).toBe(503);
  expect(await answer.json()).toEqual({
    error: "chat-config.json cannot be read right now, so nothing was saved",
  });
});

it("still answers 400 for a choice that is not allowed", async () => {
  expect((await put({ provider: "ollama", endpoint: "http://example.com" })).status).toBe(400);
});

it("keeps the key through a power cut right after a save, for this user only", async () => {
  expect((await put({ provider: "openai", apiKey: "sk-kept" })).status).toBe(200);
  chmodSync(path, 0o644);
  expect((await put({ model: "gpt-4o" })).status).toBe(200);
  for (const file of unflushed) truncateSync(file);
  expect(readLocalChatConfig(directory)).toMatchObject({ apiKey: "sk-kept", model: "gpt-4o" });
  expect(statSync(path).mode & 0o777).toBe(0o600);
});

it("saves nothing in a folder that a purge took away", async () => {
  rmSync(directory, { recursive: true });
  expect((await put({ model: "gpt-4o" })).status).toBe(500);
  expect(existsSync(directory)).toBe(false);
});
