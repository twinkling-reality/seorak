import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  extractCodexSessionLineage,
  initialCodexFileState,
  parseRolloutLine,
} from "../src/adapters/codex.ts";
import { appendLocalEvent, listLocalSessions } from "../src/local-store.ts";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "seorak-session-lineage-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("multi-agent DAG lineage & local session persistence", () => {
  it("persists parentSessionId, rootSessionId, and depth on local_session", () => {
    const dir = tempDir();
    const repoId = "a".repeat(64);
    appendLocalEvent(
      {
        kind: "session.start",
        eventId: "ev-root",
        sessionId: "sess-root",
        at: "2026-08-01T12:00:00.000Z",
        repoId,
        repoLabel: "seorak",
        agent: "claude-code",
        agentVersion: "1.0.0",
      },
      dir,
    );
    appendLocalEvent(
      {
        kind: "session.start",
        eventId: "ev-child",
        sessionId: "sess-child",
        at: "2026-08-01T12:01:00.000Z",
        repoId,
        repoLabel: "seorak",
        agent: "claude-code",
        agentVersion: "1.0.0",
        parentSessionId: "sess-root",
        rootSessionId: "sess-root",
        depth: 1,
      },
      dir,
    );

    const sessions = listLocalSessions({ directory: dir });
    const child = sessions.find((s) => s.sessionId === "sess-child");
    const root = sessions.find((s) => s.sessionId === "sess-root");
    expect(child).toMatchObject({
      sessionId: "sess-child",
      parentSessionId: "sess-root",
      rootSessionId: "sess-root",
      depth: 1,
    });
    expect(root?.parentSessionId).toBeUndefined();
  });

  it("extracts Codex parent_thread_id / forked_from_id lineage while keeping subagent skip intact", () => {
    expect(
      extractCodexSessionLineage({
        id: "019f-child",
        parent_thread_id: "019f-parent",
        root_thread_id: "019f-root",
        depth: 2,
      }),
    ).toEqual({
      parentSessionId: "019f-parent",
      rootSessionId: "019f-root",
      depth: 2,
    });

    const state = initialCodexFileState();
    const events = parseRolloutLine(
      JSON.stringify({
        timestamp: "2026-08-01T12:00:00.000Z",
        type: "session_meta",
        payload: {
          id: "019f-child",
          cwd: "/tmp/repo",
          cli_version: "0.144.0",
          thread_source: "subagent",
          parent_thread_id: "019f-parent",
        },
      }),
      0,
      "rollout-child.jsonl",
      state,
    );
    expect(events).toEqual([]);
    expect(state.skip).toBe(true);
    expect(state.parentSessionId).toBe("019f-parent");
    expect(state.rootSessionId).toBe("019f-parent");
    expect(state.depth).toBe(1);
  });
});
