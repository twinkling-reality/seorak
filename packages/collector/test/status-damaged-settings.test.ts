/**
 * `seorak status` with a settings file that the collector cannot use. The dashboard's save
 * fails then and does not say why, so this is where a person reads which file it is.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { useCliHome } from "./support/cli-home.ts";

vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  platform: () => "linux",
}));

vi.mock("../src/launchd.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/launchd.ts")>()),
  inspectLaunchdService: () => ({ state: "absent" }),
  launchdServiceLoaded: () => false,
}));

const { at, seorak } = useCliHome();

it.each([
  { file: "settings.json", means: "the dashboard cannot save settings" },
  { file: "capture.json", means: "hooks run with every capture switch off, and the dashboard cannot save settings" },
  { file: "chat-config.json", means: "Ask answers without your model, and the dashboard cannot save its settings" },
])("fails while $file is of no use, and names it and what to do", async ({ file, means }) => {
  await seorak("setup", "--no-service");
  const path = at(`.seorak/${file}`);
  writeFileSync(path, "{}");
  expect((await seorak("status")).out).not.toContain(file);

  writeFileSync(path, "");
  const damaged = await seorak("status");
  expect(damaged.code).toBe(1);
  expect(damaged.out).toContain(
    `✘ settings: ${path} is damaged, so ${means}. Repair it, or delete it and choose your settings again`,
  );

  // Fails to be read like a file of another user, also for a test that runs as root.
  rmSync(path);
  mkdirSync(path);
  const unreadable = await seorak("status");
  expect(unreadable.code).toBe(1);
  expect(unreadable.out).toContain(
    `✘ settings: ${path} cannot be read, so ${means}. Check its owner and permissions`,
  );

  rmSync(path, { recursive: true });
  expect((await seorak("status")).code).toBe(0);
});
