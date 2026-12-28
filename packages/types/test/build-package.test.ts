import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";

import {
  BACKUP_PREFIX,
  STAGING_PREFIX,
  buildTypesPackage,
} from "../scripts/build-package.mjs";
import {
  STAMP_FILE,
  computeBuildStamp,
  readBuildStamp,
} from "../scripts/build-stamp.mjs";

const roots: string[] = [];

after(() => {
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true });
  }
});

function writeText(root: string, relativePath: string, content: string): void {
  const target = join(root, relativePath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content, "utf8");
}

function makeFixture(overrides: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "seorak-types-build-"));
  roots.push(root);
  const files: Record<string, string> = {
    "package.json": `${JSON.stringify(
      {
        name: "@seorak/types-fixture",
        type: "module",
        dependencies: { zod: "4.6.7" },
        devDependencies: { esbuild: "0.28.1", typescript: "5.9.3" },
      },
      null,
      2,
    )}\n`,
    "tsconfig.json": `${JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          lib: ["ES2022"],
          strict: true,
          noUncheckedIndexedAccess: true,
          exactOptionalPropertyTypes: true,
          esModuleInterop: true,
          skipLibCheck: true,
          isolatedModules: true,
          allowImportingTsExtensions: true,
          noEmit: true,
        },
        include: ["src/**/*.ts"],
      },
      null,
      2,
    )}\n`,
    "tsconfig.publish.json": `${JSON.stringify(
      {
        extends: "./tsconfig.json",
        compilerOptions: {
          noEmit: false,
          emitDeclarationOnly: true,
          declaration: true,
          declarationMap: false,
          rootDir: "./src",
          outDir: "./dist",
          rewriteRelativeImportExtensions: true,
        },
      },
      null,
      2,
    )}\n`,
    "scripts/build-package.mjs": "// fixture build script input\n",
    "src/helper.ts": "export interface Widget { id: string; }\nexport function makeWidget(id: string): Widget { return { id }; }\n",
    "src/index.ts": 'import { makeWidget, type Widget } from "./helper.ts";\nexport type { Widget };\nexport const defaultWidget: Widget = makeWidget("a");\n',
    ...overrides,
  };
  for (const [relativePath, content] of Object.entries(files)) {
    writeText(root, relativePath, content);
  }
  return root;
}

function listFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true })
    .filter((entry): entry is string => typeof entry === "string")
    .filter((entry) => lstatSync(join(dir, entry)).isFile())
    .sort();
}

function readTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const file of listFiles(dir)) {
    out[file] = readFileSync(join(dir, file), "utf8");
  }
  return out;
}

function stagingOrBackupEntries(root: string): string[] {
  return readdirSync(root).filter(
    (name) => name.startsWith(STAGING_PREFIX) || name.startsWith(BACKUP_PREFIX),
  );
}

function seedExistingDist(root: string): Record<string, string> {
  const seeded: Record<string, string> = {
    "index.js": 'export const previous = "kept";\n',
    "stale.js": 'export const stale = true;\n',
    [STAMP_FILE]: `${JSON.stringify({ version: 1, sources: 1, hash: "0".repeat(64) }, null, 2)}\n`,
  };
  for (const [name, content] of Object.entries(seeded)) {
    writeText(root, join("dist", name), content);
  }
  return seeded;
}

describe("packages/types atomic build", () => {
  it("builds a fresh package into dist via staging, rewrites .d.ts specifiers, writes the stamp, and leaves zero staging dirs", async () => {
    const root = makeFixture();
    await buildTypesPackage({ packageRoot: root, entries: ["index", "helper"] });

    const distDir = join(root, "dist");
    assert.equal(existsSync(distDir), true);
    assert.deepEqual(stagingOrBackupEntries(root), []);

    if (process.platform !== "win32") {
      assert.equal(lstatSync(distDir).mode & 0o777, 0o755);
    }

    const tree = readTree(distDir);
    assert.ok(tree["index.js"]);
    assert.ok(tree["helper.js"]);
    assert.ok(tree["index.d.ts"]);
    assert.ok(tree["helper.d.ts"]);
    assert.match(tree["index.d.ts"], /from "\.\/helper\.js"/);
    assert.doesNotMatch(tree["index.d.ts"], /\.ts["']/);

    for (const [name, content] of Object.entries(tree)) {
      assert.equal(
        content.includes(STAGING_PREFIX),
        false,
        `emitted ${name} must not leak staging path`,
      );
    }

    assert.deepEqual(readBuildStamp(root), computeBuildStamp(root));
  });

  it("emits byte-for-byte identical JS and .d.ts files as building directly into ./dist", async () => {
    const stagedRoot = makeFixture();
    const directRoot = makeFixture();
    const entries = ["index", "helper"];

    await buildTypesPackage({ packageRoot: stagedRoot, entries });

    const directOut = join(directRoot, "dist");
    await esbuild({
      absWorkingDir: directRoot,
      entryPoints: Object.fromEntries(entries.map((entry) => [entry, `src/${entry}.ts`])),
      outdir: directOut,
      bundle: true,
      splitting: true,
      format: "esm",
      platform: "neutral",
      target: "es2022",
      packages: "external",
      sourcemap: false,
    });
    execFileSync(
      process.execPath,
      [
        fileURLToPath(import.meta.resolve("typescript/bin/tsc")),
        "--project",
        join(directRoot, "tsconfig.publish.json"),
      ],
      { cwd: directRoot, stdio: "pipe" },
    );
    for (const entry of readdirSync(directOut, { recursive: true })) {
      if (typeof entry !== "string" || !entry.endsWith(".d.ts")) continue;
      const path = join(directOut, entry);
      const declaration = readFileSync(path, "utf8");
      const rewritten = declaration.replace(
        /(["'])(\.\.?\/[^"']+)\.ts\1/g,
        (_match, quote, specifier) => `${quote}${specifier}.js${quote}`,
      );
      if (rewritten !== declaration) writeFileSync(path, rewritten, "utf8");
    }

    const stagedTree = readTree(join(stagedRoot, "dist"));
    delete stagedTree[STAMP_FILE];
    const directTree = readTree(directOut);
    assert.deepEqual(stagedTree, directTree);
  });

  it("replaces an existing dist cleanly, dropping stale files and leaving zero backup or staging dirs", async () => {
    const root = makeFixture();
    seedExistingDist(root);

    await buildTypesPackage({ packageRoot: root, entries: ["index", "helper"] });

    assert.equal(existsSync(join(root, "dist", "stale.js")), false);
    assert.equal(existsSync(join(root, "dist", "index.d.ts")), true);
    assert.deepEqual(readBuildStamp(root), computeBuildStamp(root));
    assert.deepEqual(stagingOrBackupEntries(root), []);
  });

  it("writes the build stamp and rewrites .d.ts inside staging BEFORE swapping into dist", async () => {
    const root = makeFixture();
    const before = seedExistingDist(root);
    const outdir = join(root, "dist");
    const expectedStamp = computeBuildStamp(root);
    const calls: Array<{ from: string; to: string }> = [];

    await buildTypesPackage({
      packageRoot: root,
      entries: ["index", "helper"],
      renameSync(from: string, to: string) {
        calls.push({ from, to });
        if (from === outdir) {
          // Existing dist is still untouched right before moving it aside.
          assert.deepEqual(readTree(outdir), before);
        }
        if (to === outdir) {
          // Staging already holds rewritten .d.ts and matching .build-stamp.json before swap.
          assert.ok(from.startsWith(join(root, STAGING_PREFIX)));
          const stagedStamp = JSON.parse(readFileSync(join(from, STAMP_FILE), "utf8"));
          assert.deepEqual(stagedStamp, expectedStamp);
          const stagedDts = readFileSync(join(from, "index.d.ts"), "utf8");
          assert.match(stagedDts, /from "\.\/helper\.js"/);
        }
        renameSync(from, to);
      },
    });

    assert.equal(calls.length, 2);
    assert.equal(calls[0]!.from, outdir);
    assert.ok(calls[0]!.to.startsWith(join(root, BACKUP_PREFIX)));
    assert.ok(calls[1]!.from.startsWith(join(root, STAGING_PREFIX)));
    assert.equal(calls[1]!.to, outdir);
    assert.deepEqual(stagingOrBackupEntries(root), []);
  });

  it("keeps existing dist intact and cleans staging when esbuild fails", async () => {
    const root = makeFixture();
    const before = seedExistingDist(root);

    await assert.rejects(
      () =>
        buildTypesPackage({
          packageRoot: root,
          entries: ["index"],
          runEsbuild: async () => {
            throw new Error("simulated esbuild failure");
          },
        }),
      /simulated esbuild failure/,
    );

    assert.deepEqual(readTree(join(root, "dist")), before);
    assert.deepEqual(stagingOrBackupEntries(root), []);
  });

  it("keeps existing dist intact and cleans staging when real tsc fails on a type error", async () => {
    const root = makeFixture({
      "src/index.ts": "export const broken: number = \"not a number\";\n",
    });
    const before = seedExistingDist(root);

    await assert.rejects(() =>
      buildTypesPackage({
        packageRoot: root,
        entries: ["index"],
        tscStdio: "pipe",
      }),
    );

    assert.deepEqual(readTree(join(root, "dist")), before);
    assert.deepEqual(stagingOrBackupEntries(root), []);
  });

  it("keeps existing dist intact and cleans staging when writing the build stamp fails", async () => {
    const root = makeFixture();
    const before = seedExistingDist(root);

    await assert.rejects(
      () =>
        buildTypesPackage({
          packageRoot: root,
          entries: ["index", "helper"],
          writeStamp: () => {
            throw new Error("simulated stamp failure");
          },
        }),
      /simulated stamp failure/,
    );

    assert.deepEqual(readTree(join(root, "dist")), before);
    assert.deepEqual(stagingOrBackupEntries(root), []);
  });

  it("rolls back backup into dist when the second rename fails, cleaning staging and rethrowing", async () => {
    const root = makeFixture();
    const before = seedExistingDist(root);
    const outdir = join(root, "dist");
    let failedSwap = false;

    await assert.rejects(
      () =>
        buildTypesPackage({
          packageRoot: root,
          entries: ["index", "helper"],
          renameSync(from: string, to: string) {
            if (!failedSwap && to === outdir && from.startsWith(join(root, STAGING_PREFIX))) {
              failedSwap = true;
              throw Object.assign(new Error("EIO: swap failed"), { code: "EIO" });
            }
            renameSync(from, to);
          },
        }),
      /EIO: swap failed/,
    );

    assert.equal(failedSwap, true);
    assert.deepEqual(readTree(outdir), before);
    assert.deepEqual(stagingOrBackupEntries(root), []);
  });

  it("preserves backupDir if both the swap rename and rollback rename fail", async () => {
    const root = makeFixture();
    const before = seedExistingDist(root);
    const outdir = join(root, "dist");
    let capturedBackup = "";

    await assert.rejects(
      () =>
        buildTypesPackage({
          packageRoot: root,
          entries: ["index", "helper"],
          renameSync(from: string, to: string) {
            if (from === outdir) {
              capturedBackup = to;
              renameSync(from, to);
              return;
            }
            if (to === outdir && from.startsWith(join(root, STAGING_PREFIX))) {
              throw Object.assign(new Error("EIO: swap failed"), { code: "EIO" });
            }
            if (from === capturedBackup && to === outdir) {
              throw Object.assign(new Error("EPERM: rollback failed"), { code: "EPERM" });
            }
            renameSync(from, to);
          },
        }),
      /EIO: swap failed/,
    );

    assert.ok(capturedBackup.startsWith(join(root, BACKUP_PREFIX)));
    assert.equal(existsSync(capturedBackup), true);
    assert.deepEqual(readTree(capturedBackup), before);
    // Staging must be cleaned up; only backupDir remains.
    assert.deepEqual(
      readdirSync(root).filter((name) => name.startsWith(STAGING_PREFIX)),
      [],
    );
  });

  it("propagates non-ENOENT error on moving existing dist aside without touching dist", async () => {
    const root = makeFixture();
    const before = seedExistingDist(root);
    const outdir = join(root, "dist");

    await assert.rejects(
      () =>
        buildTypesPackage({
          packageRoot: root,
          entries: ["index", "helper"],
          renameSync(from: string, to: string) {
            if (from === outdir) {
              throw Object.assign(new Error("EACCES: cannot move dist"), { code: "EACCES" });
            }
            renameSync(from, to);
          },
        }),
      /EACCES: cannot move dist/,
    );

    assert.deepEqual(readTree(outdir), before);
    assert.deepEqual(stagingOrBackupEntries(root), []);
  });
});
