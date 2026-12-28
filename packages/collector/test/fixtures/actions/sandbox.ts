/**
 * One confined world for a runner test (ADR 011 U5, lead requirement e).
 *
 * A single `mkdtemp` folder under the real temp folder holds `home/`, `tmp/`,
 * and `seorak/`. For the test, `HOME`, `TMPDIR`, and `SEORAK_DIR` point at
 * them, and the runner is also handed them as explicit options. Every path is
 * checked against the real home (from the password database, not `$HOME`) and
 * the real `~/.seorak`: none may resolve inside either. `restore` puts the
 * environment back and removes the folder, making anything a test locked
 * writable first.
 */
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join, sep } from "node:path";

export interface Sandbox {
  root: string;
  home: string;
  tmp: string;
  seorak: string;
  /** Put the environment back and remove the sandbox. */
  restore(): void;
}

const REAL_HOME = realpathSync(userInfo().homedir);
const REAL_SEORAK = join(REAL_HOME, ".seorak");

const inside = (path: string, root: string) => path === root || path.startsWith(root + sep);

/** Throws unless `path` resolves outside the real home and the real `~/.seorak`. */
export function assertConfined(path: string, label = path): void {
  let real = path;
  try {
    real = realpathSync(path);
  } catch {
    // A path not made yet is judged as written.
  }
  for (const spelling of new Set([path, real])) {
    if (inside(spelling, REAL_HOME) || inside(spelling, REAL_SEORAK)) {
      throw new Error(`${label} resolves into the real home: ${spelling}`);
    }
  }
}

function unlock(path: string): void {
  let stats;
  try {
    stats = lstatSync(path);
  } catch {
    return;
  }
  if (!stats.isDirectory()) return;
  chmodSync(path, 0o700);
  for (const name of readdirSync(path)) unlock(join(path, name));
}

export function sandbox(): Sandbox {
  const root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), "seorak-runner-")));
  const home = join(root, "home");
  const tmp = join(root, "tmp");
  const seorak = join(root, "seorak");
  for (const folder of [home, tmp, seorak]) mkdirSync(folder, { mode: 0o700 });
  for (const [label, path] of Object.entries({ root, home, tmp, seorak })) assertConfined(path, label);

  const saved = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, SEORAK_DIR: process.env.SEORAK_DIR };
  process.env.HOME = home;
  process.env.TMPDIR = tmp;
  process.env.SEORAK_DIR = seorak;

  return {
    root,
    home,
    tmp,
    seorak,
    restore() {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      unlock(root);
      rmSync(root, { recursive: true, force: true });
    },
  };
}
