/**
 * sqlite.ts: `node:sqlite` without the two lines that Node 22 and early 24
 * print about it to the terminal of every command and hook.
 *
 * Node warns at the moment it loads the module, and a static import is loaded
 * before any line of the program runs. So it is loaded here, by this import, and
 * all values of it come from here. Only this one warning is left out.
 */
const emitWarning = process.emitWarning;
process.emitWarning = ((warning: string | Error, ...rest: never[]) => {
  if (String(warning).startsWith("SQLite is an experimental feature")) return;
  emitWarning(warning, ...rest);
}) as typeof process.emitWarning;

const sqlite = await import("node:sqlite").finally(() => {
  process.emitWarning = emitWarning;
});

export const DatabaseSync = sqlite.DatabaseSync;
export type DatabaseSync = InstanceType<typeof sqlite.DatabaseSync>;
