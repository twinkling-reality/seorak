import {
  createMcpHandler,
  fromJsonSchema,
  McpServer,
  type JsonSchemaType,
  type JSONObject,
  type McpHttpHandler,
  type McpRequestContext,
} from "@modelcontextprotocol/server";
import {
  LOCAL_PRIVATE_MCP_TOOL_CATALOG,
  PRIVATE_MCP_JSON_OBJECT_OUTPUT_SCHEMA,
  PRIVATE_MCP_TOOL_CATALOG,
  type LocalMcpCapacityCheckInput,
  type LocalMcpLeakReportInput,
  type LocalMcpListResourcesInput,
  type LocalMcpMachineFootprintInput,
  type LocalMcpSessionFootprintInput,
  type PrivateMcpListSessionsInput,
  type PrivateMcpPeriodSummaryInput,
  type PrivateMcpPreflightInput,
  type PrivateMcpReplayLensInput,
  type PrivateMcpRepoScoreboardInput,
  type PrivateMcpResolveSessionInput,
  type PrivateMcpSessionOutcomeInput,
  type PrivateMcpToolName,
  type PrivateMcpVerifyRunInput,
} from "@seorak/types";
import {
  InvalidLocalIntegrationCursorError,
  LocalIntegrationAuthorityChangedError,
  LocalIntegrationCredentialEndedError,
  LocalIntegrationCursorCapacityError,
  LocalIntegrationPageChangedError,
  type LocalIntegrationPrincipal,
} from "./local-integration-store.ts";
import {
  queryLocalPrivateOutcome,
  queryLocalPrivatePeriod,
  queryLocalPrivatePreflight,
  queryLocalPrivateReplayLens,
  queryLocalPrivateRepoScoreboard,
  queryLocalPrivateResolveSession,
  queryLocalPrivateSessions,
  queryLocalPrivateVerifyRun,
} from "./local-private-queries.ts";
import {
  LocalReplayTooLargeError,
  LocalSessionOutcomeTooLargeError,
} from "./local-projection.ts";
import {
  LocalResourceInputError,
  LocalResourceRestrictedError,
  queryDaemonCapacity,
  queryDaemonFootprint,
  queryLocalLeaks,
  queryLocalResources,
  queryLocalSessionFootprint,
  type DaemonCapacityReader,
} from "./local-resource-queries.ts";
import { ResourceQueryError } from "./resources/query.ts";

export const LOCAL_PRIVATE_MCP_LEGACY_POLICY = "stateless" as const;

export interface LocalPrivateMcpToolHandlers {
  period_summary(input: PrivateMcpPeriodSummaryInput): JSONObject | Promise<JSONObject>;
  list_sessions(input: PrivateMcpListSessionsInput): JSONObject | Promise<JSONObject>;
  get_session_outcome(
    input: PrivateMcpSessionOutcomeInput,
  ): JSONObject | Promise<JSONObject>;
  replay_lens(input: PrivateMcpReplayLensInput): JSONObject | Promise<JSONObject>;
  resolve_session(
    input: PrivateMcpResolveSessionInput,
  ): JSONObject | Promise<JSONObject>;
  preflight(input: PrivateMcpPreflightInput): JSONObject | Promise<JSONObject>;
  verify_run(input: PrivateMcpVerifyRunInput): JSONObject | Promise<JSONObject>;
  repo_scoreboard(
    input: PrivateMcpRepoScoreboardInput,
  ): JSONObject | Promise<JSONObject>;
  /** The local-only resource reads. Registered only on the loopback binding. */
  capacity_check(input: LocalMcpCapacityCheckInput): JSONObject | Promise<JSONObject>;
  machine_footprint(input: LocalMcpMachineFootprintInput): JSONObject | Promise<JSONObject>;
  list_resources(input: LocalMcpListResourcesInput): JSONObject | Promise<JSONObject>;
  session_footprint(input: LocalMcpSessionFootprintInput): JSONObject | Promise<JSONObject>;
  leak_report(input: LocalMcpLeakReportInput): JSONObject | Promise<JSONObject>;
}

export type LocalPrivateMcpToolHandlerFactory = (
  context: McpRequestContext,
) => LocalPrivateMcpToolHandlers;

export interface LocalPrivateMcpQueryOptions {
  directory?: string;
  now?: () => Date;
  /** Injected by tests and gates so `capacity_check` never samples this machine. */
  readCapacity?: DaemonCapacityReader;
}

export interface LocalPrivateMcpServerOptions {
  /**
   * Register the local-only resource tools. True on the loopback binding only:
   * the self-hosted binding lists exactly the shared catalog.
   */
  localOnlyTools?: boolean;
}

export function isLocalPrivateMcpQueryRefusal(error: unknown): boolean {
  return error instanceof InvalidLocalIntegrationCursorError ||
    error instanceof LocalIntegrationAuthorityChangedError ||
    error instanceof LocalIntegrationCredentialEndedError ||
    error instanceof LocalIntegrationCursorCapacityError ||
    error instanceof LocalIntegrationPageChangedError ||
    error instanceof LocalReplayTooLargeError ||
    error instanceof LocalSessionOutcomeTooLargeError ||
    // A resource read's bad input or cursor is the caller's protocol error, as
    // it is over HTTP; only a restricted credential is a refusal there.
    error instanceof LocalResourceRestrictedError;
}

/**
 * Tell the resource server why a read failed, because the SDK answers every error alike,
 * with status 200: `refused` for a refusal, `failed` for a failure of ours, and nothing
 * for bad input, which is the caller's.
 */
export function signalLocalPrivateMcpQueryErrors(
  handlers: LocalPrivateMcpToolHandlers,
  refused: () => void,
  failed: () => void,
): LocalPrivateMcpToolHandlers {
  const run = async (operation: () => JSONObject | Promise<JSONObject>) => {
    try {
      return await operation();
    } catch (error) {
      if (isLocalPrivateMcpQueryRefusal(error)) refused();
      else if (!(error instanceof LocalResourceInputError || error instanceof ResourceQueryError)) failed();
      throw error;
    }
  };
  return {
    period_summary: (input) => run(() => handlers.period_summary(input)),
    list_sessions: (input) => run(() => handlers.list_sessions(input)),
    get_session_outcome: (input) =>
      run(() => handlers.get_session_outcome(input)),
    replay_lens: (input) => run(() => handlers.replay_lens(input)),
    resolve_session: (input) => run(() => handlers.resolve_session(input)),
    preflight: (input) => run(() => handlers.preflight(input)),
    verify_run: (input) => run(() => handlers.verify_run(input)),
    repo_scoreboard: (input) => run(() => handlers.repo_scoreboard(input)),
    capacity_check: (input) => run(() => handlers.capacity_check(input)),
    machine_footprint: (input) => run(() => handlers.machine_footprint(input)),
    list_resources: (input) => run(() => handlers.list_resources(input)),
    session_footprint: (input) => run(() => handlers.session_footprint(input)),
    leak_report: (input) => run(() => handlers.leak_report(input)),
  };
}

function queryOptions(options: LocalPrivateMcpQueryOptions) {
  return {
    ...(options.directory === undefined ? {} : { directory: options.directory }),
    ...(options.now === undefined ? {} : { now: options.now() }),
  };
}

function jsonObject(value: object): JSONObject {
  return value as JSONObject;
}

/** For a read that waits for its fold: the clock, and not the instant it shows now. */
function foldOptions(options: LocalPrivateMcpQueryOptions) {
  return { ...queryOptions(options), ...(options.now === undefined ? {} : { now: options.now }) };
}

/** Bind the closed MCP tool catalog directly to the collector's canonical DTO queries. */
export function createLocalPrivateMcpQueryHandlers(
  principal: LocalIntegrationPrincipal,
  options: LocalPrivateMcpQueryOptions = {},
): LocalPrivateMcpToolHandlers {
  return {
    period_summary: async (input) =>
      jsonObject(
        await queryLocalPrivatePeriod(
          principal,
          input.rangeDays,
          foldOptions(options),
        ),
      ),
    list_sessions: (input) =>
      jsonObject(
        queryLocalPrivateSessions(principal, {
          ...queryOptions(options),
          cursor: input.cursor ?? null,
          limit: input.limit ?? 50,
        }),
      ),
    get_session_outcome: async (input) =>
      jsonObject(
        await queryLocalPrivateOutcome(
          principal,
          input.sessionRef,
          foldOptions(options),
        ),
      ),
    replay_lens: async (input) =>
      jsonObject(
        await queryLocalPrivateReplayLens(
          principal,
          input.sessionRef,
          input.lens,
          foldOptions(options),
        ),
      ),
    resolve_session: (input) =>
      jsonObject(
        queryLocalPrivateResolveSession(
          principal,
          { agent: input.agent, nativeSessionId: input.nativeSessionId },
          queryOptions(options),
        ),
      ),
    preflight: (input) =>
      jsonObject(
        queryLocalPrivatePreflight(
          principal,
          { ...(input.projectRef === undefined ? {} : { projectRef: input.projectRef }) },
          queryOptions(options),
        ),
      ),
    verify_run: async (input) =>
      jsonObject(
        await queryLocalPrivateVerifyRun(
          principal,
          input.sessionRef,
          foldOptions(options),
        ),
      ),
    repo_scoreboard: async (input) =>
      jsonObject(
        await queryLocalPrivateRepoScoreboard(
          principal,
          {
            rangeDays: input.rangeDays,
            ...(input.projectRef === undefined ? {} : { projectRef: input.projectRef }),
          },
          foldOptions(options),
        ),
      ),
    capacity_check: async (input) =>
      jsonObject(await queryDaemonCapacity(principal, input, resourceOptions(options))),
    machine_footprint: async (input) =>
      jsonObject(await queryDaemonFootprint(principal, input, resourceOptions(options))),
    list_resources: (input) =>
      jsonObject(queryLocalResources(principal, input, resourceOptions(options))),
    session_footprint: (input) =>
      jsonObject(
        queryLocalSessionFootprint(principal, input.sessionRef, resourceOptions(options)),
      ),
    leak_report: (input) =>
      jsonObject(queryLocalLeaks(principal, input.rangeDays, resourceOptions(options))),
  };
}

function resourceOptions(options: LocalPrivateMcpQueryOptions) {
  return {
    ...queryOptions(options),
    ...(options.readCapacity === undefined ? {} : { readCapacity: options.readCapacity }),
  };
}

function toolDefinition(name: PrivateMcpToolName) {
  const definition = PRIVATE_MCP_TOOL_CATALOG.find(
    (candidate) => candidate.name === name,
  );
  if (!definition) {
    throw new Error(`missing private MCP tool catalog entry: ${name}`);
  }
  return definition;
}

function encodedResult(output: JSONObject) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(output) }],
    structuredContent: output,
  };
}

function buildLocalPrivateMcpServer(
  handlers: LocalPrivateMcpToolHandlers,
  options: LocalPrivateMcpServerOptions,
): McpServer {
  const server = new McpServer({
    name: "seorak-local-private",
    version: "1.0.0",
  });
  const outputSchema = fromJsonSchema<JSONObject>(
    PRIVATE_MCP_JSON_OBJECT_OUTPUT_SCHEMA as JsonSchemaType,
  );
  const periodSummary = toolDefinition("period_summary");
  const listSessions = toolDefinition("list_sessions");
  const sessionOutcome = toolDefinition("get_session_outcome");
  const replayLens = toolDefinition("replay_lens");
  const resolveSession = toolDefinition("resolve_session");
  const preflight = toolDefinition("preflight");
  const verifyRun = toolDefinition("verify_run");
  const repoScoreboard = toolDefinition("repo_scoreboard");

  server.registerTool(
    periodSummary.name,
    {
      description: periodSummary.description,
      inputSchema: fromJsonSchema<PrivateMcpPeriodSummaryInput>(
        periodSummary.inputSchema as JsonSchemaType,
      ),
      outputSchema,
      annotations: periodSummary.annotations,
    },
    async (input) => encodedResult(await handlers.period_summary(input)),
  );
  server.registerTool(
    listSessions.name,
    {
      description: listSessions.description,
      inputSchema: fromJsonSchema<PrivateMcpListSessionsInput>(
        listSessions.inputSchema as JsonSchemaType,
      ),
      outputSchema,
      annotations: listSessions.annotations,
    },
    async (input) => encodedResult(await handlers.list_sessions(input)),
  );
  server.registerTool(
    sessionOutcome.name,
    {
      description: sessionOutcome.description,
      inputSchema: fromJsonSchema<PrivateMcpSessionOutcomeInput>(
        sessionOutcome.inputSchema as JsonSchemaType,
      ),
      outputSchema,
      annotations: sessionOutcome.annotations,
    },
    async (input) => encodedResult(await handlers.get_session_outcome(input)),
  );
  server.registerTool(
    replayLens.name,
    {
      description: replayLens.description,
      inputSchema: fromJsonSchema<PrivateMcpReplayLensInput>(
        replayLens.inputSchema as JsonSchemaType,
      ),
      outputSchema,
      annotations: replayLens.annotations,
    },
    async (input) => encodedResult(await handlers.replay_lens(input)),
  );
  server.registerTool(
    resolveSession.name,
    {
      description: resolveSession.description,
      inputSchema: fromJsonSchema<PrivateMcpResolveSessionInput>(
        resolveSession.inputSchema as JsonSchemaType,
      ),
      outputSchema,
      annotations: resolveSession.annotations,
    },
    async (input) => encodedResult(await handlers.resolve_session(input)),
  );
  server.registerTool(
    preflight.name,
    {
      description: preflight.description,
      inputSchema: fromJsonSchema<PrivateMcpPreflightInput>(
        preflight.inputSchema as JsonSchemaType,
      ),
      outputSchema,
      annotations: { ...preflight.annotations, openWorldHint: false },
    },
    async (input) => encodedResult(await handlers.preflight(input)),
  );
  server.registerTool(
    verifyRun.name,
    {
      description: verifyRun.description,
      inputSchema: fromJsonSchema<PrivateMcpVerifyRunInput>(
        verifyRun.inputSchema as JsonSchemaType,
      ),
      outputSchema,
      annotations: { ...verifyRun.annotations, openWorldHint: false },
    },
    async (input) => encodedResult(await handlers.verify_run(input)),
  );
  server.registerTool(
    repoScoreboard.name,
    {
      description: repoScoreboard.description,
      inputSchema: fromJsonSchema<PrivateMcpRepoScoreboardInput>(
        repoScoreboard.inputSchema as JsonSchemaType,
      ),
      outputSchema,
      annotations: { ...repoScoreboard.annotations, openWorldHint: false },
    },
    async (input) => encodedResult(await handlers.repo_scoreboard(input)),
  );

  if (options.localOnlyTools === true) {
    for (const tool of LOCAL_PRIVATE_MCP_TOOL_CATALOG) {
      server.registerTool(
        tool.name,
        {
          description: tool.description,
          inputSchema: fromJsonSchema<JSONObject>(tool.inputSchema as JsonSchemaType),
          outputSchema,
          annotations: tool.annotations,
        },
        async (input) => encodedResult(await handlers[tool.name](input as never)),
      );
    }
  }

  return server;
}

/**
 * Official SDK v2 stateless Streamable HTTP seam. It performs no bearer
 * verification itself. The mounted resource layer supplies a validated
 * principal before this inner tool handler is invoked.
 */
export function createLocalPrivateMcpHandler(
  handlers: LocalPrivateMcpToolHandlerFactory,
  options: LocalPrivateMcpServerOptions = {},
): McpHttpHandler {
  return createMcpHandler(
    (context) => buildLocalPrivateMcpServer(handlers(context), options),
    {
      legacy: LOCAL_PRIVATE_MCP_LEGACY_POLICY,
      responseMode: "json",
    },
  );
}

/**
 * Official modern-envelope preflight with the same schemas but no query
 * execution. A resource server uses this before body-derived authorization
 * classification so malformed headers cannot select or spend a route class.
 */
export function createLocalPrivateMcpValidationHandler(
  options: LocalPrivateMcpServerOptions = {},
): McpHttpHandler {
  const empty = async () => jsonObject({});
  return createMcpHandler(
    () =>
      buildLocalPrivateMcpServer({
        period_summary: empty,
        list_sessions: empty,
        get_session_outcome: empty,
        replay_lens: empty,
        resolve_session: empty,
        preflight: empty,
        verify_run: empty,
        repo_scoreboard: empty,
        capacity_check: empty,
        machine_footprint: empty,
        list_resources: empty,
        session_footprint: empty,
        leak_report: empty,
      }, options),
    { legacy: "reject", responseMode: "json" },
  );
}
