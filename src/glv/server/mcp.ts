import type { ServerResponse } from "node:http";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import {
  type CallToolResult,
  type Implementation,
  INTERNAL_ERROR,
  McpServer,
  PARSE_ERROR,
} from "@modelcontextprotocol/server";
import { type } from "arktype";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { errorMessage } from "../util.js";
import {
  ApiDetailQuery,
  ApiFollowUpForm,
  ApiForkForm,
  ApiListQuery,
  ApiStartSessionForm,
  detailQueryFromValues,
  listQueryFromValues,
  toApiAgentModels,
} from "./api-schema.js";
import { type ServerContext, VIEWER_FILTER } from "./context.js";
import { headerValue } from "./http.js";
import type { SessionOperations } from "./operations.js";
import {
  listApiSessions,
  readApiSession,
  statusSnapshot,
} from "./session-projection.js";

// The Model Context Protocol surface for non-browser agents (goose,
// Claude Desktop, Claude Code): session browsing, run control, and the
// live snapshot as MCP tools over stateless Streamable HTTP, mounted
// inside the existing Fastify app (ADR 0011). Tool inputs are the same
// ArkType schemas the HTTP API validates against (api-schema.ts) —
// ArkType implements Standard Schema with JSON Schema conversion, so
// tools/list publishes exactly the schemas /api/openapi.json derives
// from and the MCP contract cannot drift from the HTTP contract.
// Handlers call the operation and projection layers directly — the same
// functions the HTTP routes call — never themselves over HTTP.

// Distinct from /api/* (that prefix stays the REST surface), but gated
// the same way: authMiddleware extends its JSON-401 dialect to this
// path, and the bearer is the only credential it accepts — an MCP
// client always has the token, and rejecting session cookies here
// keeps the app's no-CSRF-cookie-write rule intact.
const MCP_PATH = "/glv/mcp";

// Server identity advertised in the initialize handshake: the product
// version, matching package.json (the OpenAPI document's 1.0.0 is the
// API surface's own version, not the app's).
const MCP_SERVER_INFO: Implementation = { name: "glv", version: "0.1.0" };

const MCP_INSTRUCTIONS =
  "glv drives and observes coding-agent sessions (goose, claude). " +
  "Observe with server_status, list_sessions, and get_session (fields=meta " +
  "is the cheap liveness poll; runs proceed in the background, so poll " +
  "rather than waiting). Drive with start_session and queue_follow_up; " +
  "list_models names every model pin those accept. stop_session is " +
  "idempotent; fork_session copies a session under a fresh id.";

// A text-only tool answer: the JSON payload a script would have read
// from the matching /api route.
const toolJson = (value: unknown): CallToolResult => ({
  content: [{ type: "text", text: JSON.stringify(value) }],
});

// Tool execution errors answer isError: true with the exact message the
// matching HTTP route would have answered {error: ...} with, so a
// client can correct its arguments from either surface's wording.
const toolError = (message: string): CallToolResult => ({
  content: [{ type: "text", text: message }],
  isError: true,
});

// The {id, status} answer the three run-launching tools share — the
// operation outcome exactly as the matching POST endpoint spells it;
// a failure answers with the route's own error wording.
type RunLaunchOutcome =
  | {
      readonly ok: true;
      readonly sessionId: string;
      readonly runStatus: string;
    }
  | { readonly ok: false; readonly error: string };

const runLaunchJson = (outcome: RunLaunchOutcome): CallToolResult =>
  outcome.ok
    ? toolJson({ id: outcome.sessionId, status: outcome.runStatus })
    : toolError(outcome.error);

// The JSON-RPC envelope for HTTP-level refusals that carry no request id
// (wrong media type, malformed JSON, unsupported methods).
const jsonRpcHttpError = (
  raw: ServerResponse,
  status: number,
  code: number,
  message: string,
): void => {
  raw.writeHead(status, { "content-type": "application/json" });
  raw.end(
    JSON.stringify({ jsonrpc: "2.0", id: null, error: { code, message } }),
  );
};

// Content-Type essence (parameters stripped), lowercased — what the
// transport dispatch needs to know, not which charset a client claimed.
const isJsonContentType = (request: FastifyRequest): boolean => {
  const raw = headerValue(request.headers["content-type"]);
  const essence = (raw?.split(";")[0] ?? "").trim().toLowerCase();
  return essence === "application/json";
};

// The tool set, registered on a fresh McpServer per request (stateless
// Streamable HTTP: no session registry to own, restart-safe, nothing to
// clean up between clients).
const createGlvMcpServer = (
  ctx: ServerContext,
  ops: SessionOperations,
): McpServer => {
  const server = new McpServer(MCP_SERVER_INFO, {
    instructions: MCP_INSTRUCTIONS,
  });
  // The agent ids the listing's agent filter accepts — every agent this
  // server serves, the same set the HTTP listing checks.
  const servedAgents = ctx.agents.map((runtime) => runtime.id);

  server.registerTool(
    "list_sessions",
    {
      title: "List sessions",
      description:
        "List glv sessions, newest first. Optional filters: limit, offset, " +
        'working_dir (a path prefix), agent, active ("true" answers only ' +
        "sessions with a queued or running handle), parent_session (the " +
        "orchestrator whose workers to list).",
      inputSchema: ApiListQuery,
      annotations: { readOnlyHint: true },
    },
    (args) => {
      const query = listQueryFromValues(
        args,
        VIEWER_FILTER.limit,
        servedAgents,
      );
      if (!query.ok) return toolError(query.error);
      return toolJson(listApiSessions(ctx, query));
    },
  );

  server.registerTool(
    "get_session",
    {
      title: "Get a session",
      description:
        "Read one glv session: its row (status, model, working directory, " +
        "the persisted last-run verdict) plus its transcript. The default " +
        "read answers every message; pass at most one of after (everything " +
        "from a transcript index on — the cursor a poll advances), head " +
        '(the first n messages), or last (the final n). fields="meta" ' +
        "answers the row plus message_count only, the cheap liveness poll.",
      inputSchema: type({ id: "string" }).and(ApiDetailQuery),
      annotations: { readOnlyHint: true },
    },
    (args) => {
      // The window is validated before the session is looked up so a
      // malformed window reads as a client error either way.
      const query = detailQueryFromValues(args);
      if (!query.ok) return toolError(query.error);
      const read = readApiSession(ctx, args.id, query);
      if (!read.ok) return toolError(read.error);
      return toolJson(read.body);
    },
  );

  server.registerTool(
    "start_session",
    {
      title: "Start a session",
      description:
        "Start a new glv session with a prompt. Answers immediately with " +
        '{id, status}: status "started" means the run is executing, ' +
        '"queued" means it is waiting for a concurrency slot. working_dir ' +
        'is required unless session_mode is "temp" (a scratch directory ' +
        "glv owns). model takes a pin from list_models. name labels the " +
        "session at creation; parent_session links it under an orchestrator.",
      inputSchema: ApiStartSessionForm,
    },
    async (args) => runLaunchJson(await ops.startSession(args)),
  );

  server.registerTool(
    "queue_follow_up",
    {
      title: "Queue a follow-up",
      description:
        "Send a follow-up prompt to an existing session. When a run is " +
        'live the prompt queues behind it and status answers "queued"; ' +
        'otherwise it starts at once ("started").',
      inputSchema: type({ id: "string" }).and(ApiFollowUpForm),
    },
    async (args) => runLaunchJson(await ops.queueFollowUp(args.id, args)),
  );

  server.registerTool(
    "stop_session",
    {
      title: "Stop a session",
      description:
        "Stop a session's active run. Idempotent: a session with no " +
        "active run is unchanged, and the answer is still " +
        '{id, status: "stopped"}.',
      inputSchema: type({ id: "string" }),
    },
    (args) => {
      const result = ops.stopSession(args.id);
      return result.ok
        ? toolJson({ id: result.sessionId, status: "stopped" })
        : toolError(result.error);
    },
  );

  server.registerTool(
    "fork_session",
    {
      title: "Fork a session",
      description:
        "Fork a session: a pure copy under a fresh id, optionally keeping " +
        "only the messages up to cutoff (the index of the last transcript " +
        "message to keep, as a decimal string; a cutoff between a tool " +
        "call and its result is rejected) and optionally carrying a first " +
        'prompt through the follow-up path. status is "created" when no ' +
        'prompt rode along, else "started" | "queued".',
      inputSchema: type({ id: "string" }).and(ApiForkForm),
    },
    async (args) => runLaunchJson(await ops.forkSession(args.id, args)),
  );

  server.registerTool(
    "list_models",
    {
      title: "List models",
      description:
        "List every model the served agents offer, in picker order. Each " +
        "entry's pin is the exact spelling the model field of " +
        "start_session (and queue_follow_up) accepts — a cold call may " +
        "take seconds while the agent's catalogue resolves.",
      annotations: { readOnlyHint: true },
    },
    async () => {
      const agents = await Promise.all(ctx.agents.map(toApiAgentModels));
      return toolJson({ agents });
    },
  );

  server.registerTool(
    "server_status",
    {
      title: "Server status",
      description:
        "What is running right now: every session holding a queued or " +
        "running handle, with its status and latest name. A session " +
        "absent from the list is idle.",
      annotations: { readOnlyHint: true },
    },
    () => toolJson(statusSnapshot(ctx)),
  );

  return server;
};

// The JSON-RPC body arrives as the raw string — the app's content-type
// parser hands application/json through unparsed (the auth endpoints
// parse leniently the same way) — so it is parsed here and handed to
// the transport pre-parsed; the transport's own stream was already
// consumed by Fastify.
type ParsedJsonRpcBody =
  | { readonly ok: true; readonly message: unknown }
  | { readonly ok: false; readonly error: string };

const parseJsonRpcBody = (body: unknown): ParsedJsonRpcBody => {
  try {
    if (typeof body !== "string") throw new Error("Request body required.");
    return { ok: true, message: JSON.parse(body) };
  } catch (err) {
    return { ok: false, error: `Invalid JSON: ${errorMessage(err)}.` };
  }
};

// One stateless JSON-RPC answer: a fresh server + transport per POST
// (no session registry to own, restart-safe, nothing to clean up
// between clients), the answer written by the transport onto the raw
// reply — Fastify is hijacked for the POST, so it never touches the
// response after the handler returns.
const answerJsonRpc = async (
  ctx: ServerContext,
  ops: SessionOperations,
  request: FastifyRequest,
  reply: FastifyReply,
  message: unknown,
): Promise<void> => {
  const server = createGlvMcpServer(ctx, ops);
  const transport = new NodeStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    // Tools answer small JSON payloads; answering application/json
    // deterministically (never an SSE stream) keeps the endpoint
    // trivially proxyable and the answers byte-comparable with the
    // matching /api bodies.
    enableJsonResponse: true,
  });
  // The socket closes when the JSON answer has flushed (and, for a
  // hung-up client, before that) — either way this per-request pair
  // has nothing left to own.
  reply.raw.on("close", () => {
    void transport.close().catch(() => undefined);
    void server.close().catch(() => undefined);
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(request.raw, reply.raw, message);
  } catch (err) {
    if (!reply.raw.headersSent)
      jsonRpcHttpError(
        reply.raw,
        500,
        INTERNAL_ERROR,
        errorMessage(err) || "MCP request failed.",
      );
  }
};

// The Streamable HTTP endpoint: POST carries JSON-RPC; GET (the
// server-initiated SSE channel) and DELETE (stateful session teardown)
// have nothing to answer in stateless mode and say so with 405.
const registerMcpRoutes = (
  app: FastifyInstance,
  ctx: ServerContext,
  ops: SessionOperations,
): void => {
  app.post(MCP_PATH, async (request, reply) => {
    reply.hijack();
    if (!isJsonContentType(request)) {
      jsonRpcHttpError(
        reply.raw,
        415,
        INTERNAL_ERROR,
        "MCP Streamable HTTP requires Content-Type: application/json.",
      );
      return;
    }
    const parsed = parseJsonRpcBody(request.body);
    if (!parsed.ok) {
      jsonRpcHttpError(reply.raw, 400, PARSE_ERROR, parsed.error);
      return;
    }
    await answerJsonRpc(ctx, ops, request, reply, parsed.message);
  });

  const methodNotAllowed = (reply: FastifyReply): void => {
    reply
      .status(405)
      .header("allow", "POST")
      .send({
        jsonrpc: "2.0",
        id: null,
        error: {
          code: INTERNAL_ERROR,
          message:
            "This MCP server answers POST (JSON-RPC) only; it keeps no " +
            "sessions and offers no server-initiated SSE channel.",
        },
      });
  };

  app.get(MCP_PATH, (_request, reply) => methodNotAllowed(reply));
  app.delete(MCP_PATH, (_request, reply) => methodNotAllowed(reply));
};

export { MCP_PATH, registerMcpRoutes };
