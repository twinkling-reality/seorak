/*
 * What a row or a leak finding may be offered (resources/offers.ts, U7w and
 * U7w2). The classifier, `actions/kinds.ts`, `actions/runner.ts` and
 * `actions/request.ts` all read offers.ts, so a change there moves every side
 * at once and no comparison between them can see it. The answers are
 * therefore written out here, table by table.
 *
 * Two guards remain: kinds.ts's plans must refuse exactly what offers.ts
 * refuses (a refusal kinds.ts adds of its own fails here), and the plane must
 * refuse every Prevent action offers.ts does not count as built.
 * `test/action-offers-parity.test.ts` holds the runner's own order of checks
 * to the same answers.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LEAK_STATUSES,
  RESOURCE_KINDS,
  RESOURCE_FIX_ACTIONS,
  RESOURCE_NEEDS_REVIEW_REASONS,
  RESOURCE_OWNER_STATES,
  RESOURCE_PREVENT_ACTIONS,
  type ResourceKind,
  type ResourceNeedsReviewReason,
  type ResourceOwnerState,
} from "@seorak/types";
import { afterAll, describe, expect, test } from "vitest";
import { agentDataPatterns, agentDataSessions as kindsAgentDataSessions, pathPlan, trashPlan, worktreePlan } from "../src/actions/kinds.ts";
import { queueResourceActionRequest, ResourceActionRefused } from "../src/actions/request.ts";
import { SEED_CATALOG, type CatalogEntry, type CatalogPrecondition } from "../src/resources/catalog.ts";
import { LIFECYCLE_QUIET_MS as CLASSIFIER_QUIET_MS } from "../src/resources/classifier.ts";
import { RESOURCE_LOCATION_TYPES, type ResourceLocation } from "../src/resources/model.ts";
import {
  BUILT_PREVENT_ACTIONS,
  FIX_PLATFORMS,
  FIX_REFUSED_REASONS,
  LIFECYCLE_QUIET_MS,
  agentDataSessions,
  cleanOffered,
  cleanRefusal,
  clearLockOffered,
  prunesThroughTool,
  clearLockRefusal,
  leakPrevent,
  ownerHoldsFixes,
  refusedOver,
  removeWorktreeOffered,
  removeWorktreeRefusal,
  trashOffered,
  trashRefusal,
  trashSessions,
} from "../src/resources/offers.ts";

type LocationType = ResourceLocation["type"] | (typeof RESOURCE_LOCATION_TYPES)[number];

/** The shapes of each location type; the type makes the list whole, and a listed type with no shape fails below. */
const SHAPES: { [T in LocationType]: ReadonlyArray<Extract<ResourceLocation, { type: T }>> } = {
  path: [{ type: "path", path: "/fixture/item" }],
  group: [
    { type: "group", root: "/fixture/tmp", pattern: "vitest-*" },
    { type: "group", root: "/fixture/tmp", pattern: null },
  ],
  process: [{ type: "process", pid: 4_321, startedAtMs: 1 }],
  port: [{ type: "port", port: 5_173, pid: 4_321, startedAtMs: 1 }],
};

const LOCATIONS: readonly ResourceLocation[] = RESOURCE_LOCATION_TYPES.flatMap((type): ResourceLocation[] => [...SHAPES[type]]);
const PATH = SHAPES.path[0]!;

/** One of each precondition check; the type makes the list whole. */
const ONE_OF_EACH: { [K in CatalogPrecondition["check"]]: Extract<CatalogPrecondition, { check: K }> } = {
  lifecycle: { check: "lifecycle" },
  not_socket: { check: "not_socket" },
  name_not: { check: "name_not", patterns: ["keep-*"] },
  no_process_inside: { check: "no_process_inside" },
  app_not_running: { check: "app_not_running", processes: ["app"] },
  ignored_by_git: { check: "ignored_by_git" },
  sibling_exists: { check: "sibling_exists", names: ["Cargo.toml"] },
  files_older_than: { check: "files_older_than", ms: 60_000 },
  not_active_version: { check: "not_active_version", active: null },
  app_restarted_since_staged: { check: "app_restarted_since_staged", apps: { "com.example.app": ["app"] } },
  tool_prune_only: { check: "tool_prune_only" },
};

const synthetic = (preconditions: CatalogPrecondition[]): CatalogEntry => ({
  tool: "unknown",
  platforms: ["darwin", "linux"],
  roots: ["~/fixture"],
  safeReasons: ["refetches_from_registry"],
  preconditions,
});

/** A null entry, every seed entry on every platform, one entry per check, and one entry with every built check. */
const ENTRIES: ReadonlyArray<CatalogEntry | null> = [
  null,
  ...SEED_CATALOG.flatMap((rule) => rule.entries),
  ...Object.values(ONE_OF_EACH).map((precondition) => synthetic([precondition])),
  synthetic([]),
  synthetic([ONE_OF_EACH.lifecycle, ONE_OF_EACH.not_socket, ONE_OF_EACH.no_process_inside, ONE_OF_EACH.ignored_by_git, ONE_OF_EACH.sibling_exists]),
];

/** A row as offers.ts reads it; its owner is `unknown`, the state that holds nothing, unless a test names another. */
const row = (kind: ResourceKind, location: ResourceLocation, pattern: string | null = null, owner: ResourceOwnerState = "unknown") => ({
  kind,
  location,
  pattern,
  owner: { state: owner },
});

/** What each kind gets on a path row, written out; every other location gets `not_built` from every fix. */
const ON_A_PATH: { [K in ResourceKind]: { clean: "not_built" | "not_offered" | null; trash: "not_built" | null; worktree: "not_built" | null } } = {
  worktree: { clean: "not_built", trash: null, worktree: null },
  dependencies: { clean: null, trash: null, worktree: "not_built" },
  build_output: { clean: null, trash: null, worktree: "not_built" },
  cache: { clean: "not_offered", trash: null, worktree: "not_built" },
  agent_data: { clean: "not_built", trash: null, worktree: "not_built" },
  temp_dir: { clean: "not_built", trash: "not_built", worktree: "not_built" },
  process: { clean: "not_built", trash: "not_built", worktree: "not_built" },
  mcp_server: { clean: "not_built", trash: "not_built", worktree: "not_built" },
  port: { clean: "not_built", trash: "not_built", worktree: "not_built" },
};

describe("what each fix is built for, written out", () => {
  test("the kind table names every kind", () => {
    expect(Object.keys(ON_A_PATH).sort()).toEqual([...RESOURCE_KINDS].sort());
  });

  test("every location type the model lists is swept, each in at least one shape", () => {
    expect(RESOURCE_LOCATION_TYPES.filter((type) => !LOCATIONS.some((location) => location.type === type))).toEqual([]);
  });

  test("clean, trash, remove_worktree and clear_lock by kind and location, with no catalog entry", () => {
    for (const kind of RESOURCE_KINDS) {
      for (const location of LOCATIONS) {
        const onPath = location.type === "path";
        const want = ON_A_PATH[kind];
        const name = `${kind} ${location.type}`;
        expect(cleanRefusal(row(kind, location), null), name).toBe(onPath ? want.clean : "not_built");
        expect(trashRefusal(row(kind, location), null), name).toBe(onPath ? want.trash : "not_built");
        expect(removeWorktreeRefusal(row(kind, location)), name).toBe(onPath ? want.worktree : "not_built");
        expect(clearLockRefusal(row(kind, location)), name).toBe(onPath ? want.worktree : "not_built");
      }
    }
  });

  test("clean under each precondition check: only the checks the runner makes, lifecycle only with a window, git only inside a checkout", () => {
    const built = ["ignored_by_git", "lifecycle", "no_process_inside", "not_socket", "sibling_exists"];
    for (const [check, precondition] of Object.entries(ONE_OF_EACH)) {
      expect(cleanRefusal(row("dependencies", PATH), synthetic([precondition])), check).toBe(built.includes(check) ? null : "not_built");
    }
    // A cache has no lifecycle window and sits in no checkout.
    expect(cleanRefusal(row("cache", PATH), synthetic([ONE_OF_EACH.lifecycle]))).toBe("not_built");
    expect(cleanRefusal(row("cache", PATH), synthetic([ONE_OF_EACH.ignored_by_git]))).toBe("not_built");
    expect(cleanRefusal(row("cache", PATH), synthetic([ONE_OF_EACH.no_process_inside]))).toBeNull();
    expect(cleanRefusal(row("cache", PATH), synthetic([]))).toBeNull();
  });

  test("clean through the tool's own prune: a cache whose entry declares how, asking nothing a prune does not check (A2)", () => {
    const declared = { binaries: ["~/.local/bin/fixture"], args: ["prune", "{root}"] };
    const pruning = (preconditions: CatalogPrecondition[], prune: CatalogEntry["prune"] | null = declared): CatalogEntry => ({ ...synthetic(preconditions), ...(prune === null ? {} : { prune }) });
    expect(cleanRefusal(row("cache", PATH), pruning([ONE_OF_EACH.no_process_inside, ONE_OF_EACH.tool_prune_only]))).toBeNull();
    expect(cleanRefusal(row("cache", PATH), pruning([ONE_OF_EACH.tool_prune_only]))).toBeNull();
    // Not declared how: nothing to run.
    expect(cleanRefusal(row("cache", PATH), pruning([ONE_OF_EACH.tool_prune_only], null))).toBe("not_built");
    // A prune walks nothing and asks no git and no sibling: a window, a socket inside, git and a sibling are not checked.
    for (const check of ["lifecycle", "not_socket", "ignored_by_git", "sibling_exists"] as const) {
      expect(cleanRefusal(row("cache", PATH), pruning([ONE_OF_EACH.tool_prune_only, ONE_OF_EACH[check]])), check).toBe("not_built");
    }
    // Only a catalog cache is pruned.
    expect(cleanRefusal(row("dependencies", PATH), pruning([ONE_OF_EACH.tool_prune_only]))).toBe("not_built");
    expect(cleanRefusal(row("build_output", PATH), pruning([ONE_OF_EACH.tool_prune_only]))).toBe("not_built");
    // The precondition decides how: a declaration alone changes nothing.
    expect(prunesThroughTool(pruning([ONE_OF_EACH.no_process_inside]))).toBe(false);
    expect(prunesThroughTool(pruning([ONE_OF_EACH.tool_prune_only]))).toBe(true);
    expect(prunesThroughTool(null)).toBe(false);
    expect(pathPlan(row("cache", PATH), pruning([ONE_OF_EACH.no_process_inside, ONE_OF_EACH.tool_prune_only]))).toEqual({
      ok: true,
      quietMs: null,
      credentialNames: "skip",
      prune: declared,
    });
    expect(pathPlan(row("cache", PATH), pruning([ONE_OF_EACH.no_process_inside]))).toEqual({ ok: true, quietMs: null, credentialNames: "skip" });
  });

  test("clean under each seed catalog entry, written out", () => {
    const built = new Set(["S3 cargo", "S5 swiftpm", "S5 nextjs", "S5 cocoapods", "S6 cargo", "S6 uv", "S6 maven", "S6 nuget"]);
    const seen = new Set<string>();
    for (const rule of SEED_CATALOG) {
      for (const entry of rule.entries) {
        const name = `${rule.id} ${entry.tool}`;
        seen.add(name);
        expect(cleanRefusal(row(rule.kind, PATH), entry), name).toBe(built.has(name) ? null : "not_built");
      }
    }
    expect([...built].filter((name) => !seen.has(name))).toEqual([]);
  });

  test("each fix's platforms and the reasons it is never carried out over", () => {
    const platforms = Object.fromEntries(Object.entries(FIX_PLATFORMS).map(([fix, set]) => [fix, [...set].sort()]));
    expect(platforms).toEqual({ clean: ["darwin", "linux"], trash: ["darwin"], clear_lock: ["darwin"], remove_worktree: ["darwin"] });
    const refused = Object.fromEntries(Object.entries(FIX_REFUSED_REASONS).map(([fix, reasons]) => [fix, [...reasons].sort()]));
    // Only the fixes both sides ask `refusedOver` about: clean and clear_lock are refused over no reason.
    expect(refused).toEqual({ trash: ["holds_credentials", "synced"], remove_worktree: ["synced"] });
    for (const reason of RESOURCE_NEEDS_REVIEW_REASONS) {
      expect(refusedOver("trash", ["unverified", reason]), reason).toBe(reason === "synced" || reason === "holds_credentials");
      expect(refusedOver("remove_worktree", ["unverified", reason]), reason).toBe(reason === "synced");
    }
  });

  test("the agents whose data trash serves, and how their sessions are found, for every pattern an adapter names", () => {
    // Cursor and Gemini CLI are not served yet; Antigravity's data is app-managed.
    const table: Record<string, ReturnType<typeof agentDataSessions>> = {
      "~/.claude/projects/*": { by: "transcripts" },
      "~/.codex/sessions": { by: "agent", agent: "codex" },
      "~/.codex/archived_sessions": { by: "agent", agent: "codex" },
      "~/.local/share/opencode/storage": { by: "agent", agent: "opencode" },
      "~/.cursor/projects/*": null,
      "~/.gemini/tmp/*": null,
      "~/.gemini/antigravity/brain/*": null,
      "~/.gemini/antigravity/conversations": null,
    };
    // A pattern a new adapter names has no answer here until one is written out.
    const named = [...new Set([...agentDataPatterns("darwin"), ...agentDataPatterns("linux")])].sort();
    expect(Object.keys(table).sort()).toEqual(named);
    for (const [pattern, sessions] of Object.entries(table)) expect(agentDataSessions(pattern), pattern).toEqual(sessions);
    expect(agentDataSessions("~/.unknown/*")).toBeNull();
    expect(agentDataSessions(null)).toBeNull();
  });

  test("the sessions trash asks about: none off agent data, the agent's for agent data it serves, not built for the rest", () => {
    expect(trashSessions(row("dependencies", PATH))).toEqual({ ok: true, sessions: null });
    expect(trashSessions(row("worktree", PATH))).toEqual({ ok: true, sessions: null });
    expect(trashSessions(row("agent_data", PATH, "~/.claude/projects/*"))).toEqual({ ok: true, sessions: { by: "transcripts" } });
    expect(trashSessions(row("agent_data", PATH, "~/.codex/sessions"))).toEqual({ ok: true, sessions: { by: "agent", agent: "codex" } });
    expect(trashSessions(row("agent_data", PATH, "~/.cursor/projects/*"))).toEqual({ ok: false, reason: "not_built" });
    expect(trashSessions(row("agent_data", PATH, null))).toEqual({ ok: false, reason: "not_built" });
  });

  test("the lifecycle quiet windows, written out, are the classifier's and the ones the runner's plans check with", () => {
    const DAY = 24 * 60 * 60_000;
    expect(LIFECYCLE_QUIET_MS).toEqual({ temp_dir: 2 * DAY, build_output: DAY, worktree: 3 * DAY, dependencies: 3 * DAY, agent_data: 7 * DAY });
    expect(CLASSIFIER_QUIET_MS).toBe(LIFECYCLE_QUIET_MS);
    const quiet = (plan: ReturnType<typeof pathPlan>) => (plan.ok ? plan.quietMs : plan.reason);
    expect(quiet(pathPlan(row("dependencies", PATH), null))).toBe(3 * DAY);
    expect(quiet(pathPlan(row("build_output", PATH), null))).toBe(DAY);
    expect(quiet(trashPlan(row("worktree", PATH), null))).toBe(3 * DAY);
    expect(quiet(trashPlan(row("agent_data", PATH), null))).toBe(7 * DAY);
    expect(quiet(trashPlan(row("dependencies", PATH), null))).toBe(3 * DAY);
    expect(quiet(trashPlan(row("build_output", PATH), null))).toBe(DAY);
    // A kind with no window of its own is held to the classifier's default day.
    expect(quiet(trashPlan(row("cache", PATH), null))).toBe(DAY);
    expect(quiet(worktreePlan(row("worktree", PATH)))).toBe(3 * DAY);
  });
});

describe("what a row is offered", () => {
  const dependencies = row("dependencies", PATH);
  const worktree = row("worktree", PATH);

  test("clean on either platform where it is built", () => {
    expect(cleanOffered(dependencies, null, "darwin")).toBe(true);
    expect(cleanOffered(dependencies, null, "linux")).toBe(true);
    expect(cleanOffered(row("cache", PATH), null, "darwin")).toBe(false);
    expect(cleanOffered(row("temp_dir", PATH), null, "darwin")).toBe(false);
  });

  test("clean through a tool's prune only while a binary Seorak trusts resolves, on either platform", () => {
    const uv = SEED_CATALOG.flatMap((rule) => rule.entries).find((entry) => entry.tool === "uv")!;
    const cache = row("cache", PATH, "~/.cache/uv");
    expect(cleanOffered(cache, uv, "darwin", true)).toBe(true);
    expect(cleanOffered(cache, uv, "linux", true)).toBe(true);
    expect(cleanOffered(cache, uv, "darwin", false)).toBe(false);
    expect(cleanOffered(cache, uv, "darwin")).toBe(false);
    // An entry that removes directly never asks.
    const cargo = SEED_CATALOG.flatMap((rule) => rule.entries).find((entry) => entry.tool === "cargo" && entry.roots.includes("~/.cargo/registry/src"))!;
    expect(cleanOffered(row("cache", PATH), cargo, "darwin", false)).toBe(true);
  });

  test("trash on darwin only, over no reason it refuses, and on agent data only for an agent it serves", () => {
    expect(trashOffered(dependencies, ["unverified"], "darwin", null)).toBe(true);
    expect(trashOffered(dependencies, ["unverified"], "linux", null)).toBe(false);
    for (const reason of RESOURCE_NEEDS_REVIEW_REASONS as readonly ResourceNeedsReviewReason[]) {
      expect(trashOffered(dependencies, ["unverified", reason], "darwin", null), reason).toBe(reason !== "synced" && reason !== "holds_credentials");
    }
    expect(trashOffered(row("agent_data", PATH, "~/.claude/projects/*"), ["only_copy"], "darwin", null)).toBe(true);
    expect(trashOffered(row("agent_data", PATH, "~/.cursor/projects/*"), ["only_copy"], "darwin", null)).toBe(false);
    expect(trashOffered(row("agent_data", PATH, null), ["only_copy"], "darwin", null)).toBe(false);
    expect(trashOffered(row("temp_dir", PATH), ["unverified"], "darwin", null)).toBe(false);
  });

  test("trash is never built or offered under an entry that prunes only through its tool, declared or not", () => {
    const entries = SEED_CATALOG.flatMap((rule) => rule.entries);
    for (const tool of ["uv", "pnpm"] as const) {
      const entry = entries.find((candidate) => candidate.tool === tool)!;
      expect(prunesThroughTool(entry), tool).toBe(true);
      expect(trashRefusal(row("cache", PATH), entry), tool).toBe("not_built");
      expect(trashPlan(row("cache", PATH), entry), tool).toEqual({ ok: false, reason: "not_built" });
      for (const reasons of [["in_use"], ["unverified"], ["recently_active"]] as const) {
        expect(trashOffered(row("cache", PATH), reasons, "darwin", entry), `${tool} ${reasons.join()}`).toBe(false);
      }
    }
    // Under an entry that removes directly, a busy cache still goes to the Trash.
    const cargo = entries.find((candidate) => candidate.tool === "cargo")!;
    expect(trashRefusal(row("cache", PATH), cargo)).toBeNull();
    expect(trashOffered(row("cache", PATH), ["in_use"], "darwin", cargo)).toBe(true);
  });

  test("remove_worktree on darwin only, on a worktree path row, never over a synced one", () => {
    expect(removeWorktreeOffered(worktree, [], "darwin")).toBe(true);
    expect(removeWorktreeOffered(worktree, [], "linux")).toBe(false);
    for (const reason of RESOURCE_NEEDS_REVIEW_REASONS as readonly ResourceNeedsReviewReason[]) {
      expect(removeWorktreeOffered(worktree, ["unverified", reason], "darwin"), reason).toBe(reason !== "synced");
    }
    expect(removeWorktreeOffered(dependencies, [], "darwin")).toBe(false);
    expect(removeWorktreeOffered(row("worktree", SHAPES.process[0]!), [], "darwin")).toBe(false);
  });

  test("nothing while the row's stored owner is live, the one state the runner refuses on; every other state holds nothing (U7w3)", () => {
    expect(Object.fromEntries(RESOURCE_OWNER_STATES.map((state) => [state, ownerHoldsFixes({ state })]))).toEqual({
      live: true,
      ended: false,
      archived: false,
      unknown: false,
    });
    for (const unexpected of ["unexpected", "toString", "__proto__"]) {
      expect(ownerHoldsFixes({ state: unexpected as ResourceOwnerState }), unexpected).toBe(true);
    }
    const uv = SEED_CATALOG.flatMap((rule) => rule.entries).find((entry) => entry.tool === "uv")!;
    for (const state of RESOURCE_OWNER_STATES) {
      const offered = state !== "live";
      for (const platform of ["darwin", "linux"] as const) {
        expect(cleanOffered(row("dependencies", PATH, null, state), null, platform), `${state} ${platform}`).toBe(offered);
        expect(cleanOffered(row("cache", PATH, "~/.cache/uv", state), uv, platform, true), `${state} ${platform}`).toBe(offered);
      }
      expect(trashOffered(row("dependencies", PATH, null, state), ["unverified"], "darwin", null), state).toBe(offered);
      expect(trashOffered(row("agent_data", PATH, "~/.claude/projects/*", state), ["only_copy"], "darwin", null), state).toBe(offered);
      expect(removeWorktreeOffered(row("worktree", PATH, null, state), ["unmerged"], "darwin"), state).toBe(offered);
      expect(clearLockOffered(row("worktree", PATH, null, state), "darwin"), state).toBe(offered);
    }
    // What a fix is built for does not move with the owner: the runner's plans read the refusals, and a live row is refused at its own owner check.
    const live = (kind: ResourceKind) => row(kind, PATH, null, "live");
    expect(cleanRefusal(live("dependencies"), null)).toBeNull();
    expect(trashRefusal(live("dependencies"), null)).toBeNull();
    expect(removeWorktreeRefusal(live("worktree"))).toBeNull();
    expect(clearLockRefusal(live("worktree"))).toBeNull();
  });

  test("no fix on a live row for any kind, location, catalog entry, platform or reason", () => {
    let offeredUnlessLive = 0;
    for (const kind of RESOURCE_KINDS) {
      for (const location of LOCATIONS) {
        for (const entry of ENTRIES) {
          for (const platform of ["darwin", "linux"] as const) {
            for (const reasons of [[], ["unverified"], ["stale_lock"], ["only_copy"]] as const) {
              const name = `${kind} ${location.type} ${entry?.tool ?? "no entry"} ${platform} ${reasons.join(",")}`;
              const offers = (state: ResourceOwnerState) => {
                const at = row(kind, location, entry?.roots[0] ?? null, state);
                return [
                  cleanOffered(at, entry, platform, true),
                  trashOffered(at, reasons, platform, entry),
                  removeWorktreeOffered(at, reasons, platform),
                  clearLockOffered(at, platform),
                ];
              };
              expect(offers("live"), name).toEqual([false, false, false, false]);
              if (offers("unknown").includes(true)) offeredUnlessLive += 1;
            }
          }
        }
      }
    }
    // The sweep reaches rows each fix is offered on once the owner is not live, so it cannot pass by offering nothing anywhere.
    expect(offeredUnlessLive).toBeGreaterThan(100);
  });

  test("clear_lock on darwin only, on a worktree path row, whatever its reasons", () => {
    expect(clearLockOffered(worktree, "darwin")).toBe(true);
    expect(clearLockOffered(worktree, "linux")).toBe(false);
    expect(clearLockOffered(dependencies, "darwin")).toBe(false);
    // A worktree row anywhere but a path has no locks the runner can reach.
    expect(clearLockOffered(row("worktree", SHAPES.process[0]!), "darwin")).toBe(false);
    expect(clearLockOffered(row("worktree", SHAPES.group[0]!), "darwin")).toBe(false);
  });
});

describe("what a leak finding is offered", () => {
  test("no Prevent today, whatever its status", () => {
    for (const status of LEAK_STATUSES) expect(leakPrevent(status), status).toBeNull();
  });

  test("once fix_at_source is built, only an open finding offers it", () => {
    const built = new Set(["fix_at_source"] as const);
    expect(Object.fromEntries(LEAK_STATUSES.map((status) => [status, leakPrevent(status, built)]))).toEqual({
      open: "fix_at_source",
      fix_pending: null,
      fixed: null,
    });
  });
});

describe("kinds.ts's plans refuse exactly what offers.ts refuses", () => {
  test("pathPlan, for every kind, location and catalog entry", () => {
    let compared = 0;
    for (const kind of RESOURCE_KINDS) {
      for (const location of LOCATIONS) {
        for (const entry of ENTRIES) {
          const plan = pathPlan(row(kind, location), entry);
          expect(plan.ok ? null : plan.reason, `${kind} ${location.type} ${JSON.stringify(entry?.preconditions ?? null)}`).toBe(cleanRefusal(row(kind, location), entry));
          compared += 1;
        }
      }
    }
    expect(compared).toBe(RESOURCE_KINDS.length * LOCATIONS.length * ENTRIES.length);
  });

  test("trashPlan and worktreePlan, for every kind and location", () => {
    for (const kind of RESOURCE_KINDS) {
      for (const location of LOCATIONS) {
        for (const entry of ENTRIES) {
          const trash = trashPlan(row(kind, location), entry);
          expect(trash.ok ? null : trash.reason, `${kind} ${location.type} ${entry?.tool}`).toBe(trashRefusal(row(kind, location), entry));
        }
        const worktree = worktreePlan(row(kind, location));
        expect(worktree.ok ? null : worktree.reason, `${kind} ${location.type}`).toBe(removeWorktreeRefusal(row(kind, location)));
      }
    }
  });

  test("the agent data kinds.ts hands the runner is offers.ts's own", () => {
    expect(kindsAgentDataSessions).toBe(agentDataSessions);
  });
});

describe("Prevent is offered only where the plane accepts it", () => {
  const directory = mkdtempSync(join(tmpdir(), "seorak-offers-"));
  afterAll(() => rmSync(directory, { recursive: true, force: true }));

  /** The plane's answer to a prevent request, as if the runner ran; an empty folder has no ledger to check against. */
  const refusal = (request: Parameters<typeof queueResourceActionRequest>[0]): string => {
    try {
      queueResourceActionRequest(request, { directory, source: "http" });
    } catch (error) {
      if (error instanceof ResourceActionRefused) return error.reason;
      throw error;
    }
    throw new Error("an empty folder queued a request");
  };

  test.each([...RESOURCE_PREVENT_ACTIONS])("%s, on a row and on a leak finding", (action) => {
    const fingerprint = "f".repeat(64);
    const expected = BUILT_PREVENT_ACTIONS.has(action) ? "ledger_unavailable" : "not_offered";
    expect(refusal({ action, resourceRef: `rsc_${"a".repeat(32)}`, fingerprint, acknowledged: [] })).toBe(expected);
    expect(refusal({ action, leakRef: `leak_${"a".repeat(32)}`, fingerprint, acknowledged: [] })).toBe(expected);
  });

  test("none is built yet", () => {
    expect([...BUILT_PREVENT_ACTIONS]).toEqual([]);
  });

  test("a leak request that gets past the Prevent check, which only a cast can make today, is refused not_offered, never an error", () => {
    const fingerprint = "f".repeat(64);
    for (const action of RESOURCE_FIX_ACTIONS) {
      const request = { action, leakRef: `leak_${"a".repeat(32)}`, fingerprint, acknowledged: [] } as unknown as Parameters<typeof queueResourceActionRequest>[0];
      expect(refusal(request), action).toBe("not_offered");
    }
  });
});
