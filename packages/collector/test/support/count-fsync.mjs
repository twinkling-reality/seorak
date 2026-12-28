/**
 * count-fsync.mjs: a `node --import` preload that records every fsync the
 * process asks for from JavaScript, split into files and directories.
 *
 * It appends one line per call to `SEORAK_FSYNC_LOG` instead of printing a total
 * at exit, because hooks release their lease from an `exit` handler and would
 * otherwise do it after the total was taken. Several processes may share one
 * log. SQLite's own syncs happen inside the native library and are not seen.
 */
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const log = process.env.SEORAK_FSYNC_LOG;
if (!log) throw new Error("count-fsync.mjs needs SEORAK_FSYNC_LOG");

const { appendFileSync, fstatSync } = fs;

function record(descriptor) {
  const kind = fstatSync(descriptor).isDirectory() ? "directory" : "file";
  appendFileSync(log, `${kind}\n`);
}

for (const name of ["fsyncSync", "fdatasyncSync", "fsync", "fdatasync"]) {
  const original = fs[name];
  fs[name] = function counted(descriptor, ...rest) {
    record(descriptor);
    return original.call(this, descriptor, ...rest);
  };
}
syncBuiltinESMExports();

// A FileHandle syncs through its own binding, never through the calls above.
const probe = await fs.promises.open(process.execPath, "r");
const handlePrototype = Object.getPrototypeOf(probe);
await probe.close();
for (const name of ["sync", "datasync"]) {
  const original = handlePrototype[name];
  handlePrototype[name] = function counted(...args) {
    record(this.fd);
    return original.apply(this, args);
  };
}
