/**
 * `src/local-readings/` answers from local history for two callers: the terminal
 * commands, and the local plane that `src/daemon.ts` runs. That holds while it sits
 * below both. A plane file that imports a command makes the daemon load the CLI, and a
 * reading that imports the private queries brings their grants into the terminal. And a
 * rule with a second copy is how the two came to answer one history differently.
 */
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const SRC = new URL("../src/", import.meta.url);
const CLI = /^(?:cli\.ts$|cli-agent-tools\.ts$|cli\/|cli-tools\/)/;
const PRIVATE_QUERIES = /^local-private-queries(?:\.ts$|\/)/;

/** Every file under src/ by its path there, so a new one is checked without being listed. */
const sources = new Map(
  readdirSync(SRC, { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(".ts"))
    .map((path) => [path, readFileSync(new URL(path, SRC), "utf8")]),
);

/** What a file names in an import, a re-export or an `import()`, for a type alone too. */
function importsOf(path: string): string[] {
  const specifiers = (sources.get(path) ?? "").matchAll(
    /\b(?:from|import)\s*\(?\s*["'](\.[^"'\s]+)["']/g,
  );
  return Array.from(specifiers, ([, specifier]) =>
    new URL(specifier!, new URL(path, SRC)).pathname.slice(SRC.pathname.length));
}

/** Every import of a `barred` file by `starts`, or by a file they reach. */
function importsInto(barred: RegExp, starts: string[]): string[] {
  const reached = new Set(starts);
  const found: string[] = [];
  for (const path of reached) {
    for (const target of importsOf(path)) {
      if (barred.test(target)) found.push(`${path} -> ${target}`);
      else reached.add(target);
    }
  }
  return found;
}

function filesWith(pattern: RegExp, layer = /^/): string[] {
  return [...sources]
    .filter(([path, source]) => layer.test(path) && pattern.test(source))
    .map(([path]) => path);
}

describe("local readings layer", () => {
  it("still has the modules and the import style that these checks look for", () => {
    expect(importsOf("cli.ts")).toEqual(
      expect.arrayContaining(["cli-tools/verify.ts", "cli/args.ts", "cli-tools/chat.ts"]),
    );
    expect(importsOf("daemon.ts")).toContain("local-plane.ts");
    expect(importsOf("local-chat/types.ts")).toContain("local-readings/cli-verify.ts");
    expect(importsOf("local-private-queries.ts")).toContain("local-private-queries/preflight.ts");
    expect(importsOf("local-private-queries/preflight.ts")).toContain(
      "local-readings/preflight-parts.ts",
    );
  });

  it("lets no CLI module into the daemon or a local-* file, however deep the import", () => {
    const below = [...sources.keys()].filter((path) => /^(?:daemon\.ts$|local-)/.test(path));
    expect(importsInto(CLI, below)).toEqual([]);
  });

  it("imports neither the CLI nor the private queries", () => {
    const readings = [...sources.keys()].filter((path) => path.startsWith("local-readings/"));
    expect(importsInto(CLI, readings)).toEqual([]);
    expect(importsInto(PRIVATE_QUERIES, readings)).toEqual([]);
  });

  // The shape finds a copy under another name. It is asked only of the files that answer a
  // reading: other layers, such as local-projection/accumulators.ts, still order rows on
  // their own.
  it.each([
    {
      rule: "scoreboard fold",
      home: "local-readings/scoreboard.ts",
      name: "foldScoreboard",
      shape: /\bevaluatedRunCount\s*\+=/,
    },
    {
      rule: "row ordering",
      home: "local-readings/row-order.ts",
      name: "isNewerByAtAndId",
      shape: /\beventId\s*[<>]/,
    },
    {
      rule: "tree-root walk",
      home: "local-readings/row-order.ts",
      name: "resolveTreeRootId",
      shape: /\breturn \w+\.rootSessionId\b/,
    },
  ])("defines the $rule once", ({ home, name, shape }) => {
    expect(filesWith(new RegExp(`\\b(?:function|const|let|var)\\s+${name}\\b`))).toEqual([home]);
    expect(filesWith(shape, /^(?:cli|local-(?:chat|plane|private|readings))/)).toEqual([home]);
  });
});
