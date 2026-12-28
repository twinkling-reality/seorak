/** `openDashboardUrl` on a machine without a program that opens a browser, such as a server. */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("says that no browser could be opened, and does not end the command", () => {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", "--input-type=module", "-e", `
      import { openDashboardUrl } from ${JSON.stringify(fileURLToPath(new URL("../src/device-login.ts", import.meta.url)))};
      openDashboardUrl("http://127.0.0.1:4317/dashboard");
      setTimeout(() => console.log("goes on"), 300);
    `],
    { encoding: "utf8", env: { ...process.env, PATH: "" } },
  );
  expect(stderr).toBe("• no browser could be opened (ENOENT). Open the address above yourself.\n");
  expect(stdout).toBe("goes on\n");
  expect(status).toBe(0);
});
