# ADR 0011: MCP server inside `glv serve`

- Status: Accepted
- Date: 2026-12-26
- Deciders: glv maintainers
- Relates to: [ADR 0006](0006-http-layer-on-fastify.md) — the HTTP layer
  the endpoint mounts into

## Context

An agent — goose, Claude Code, Claude Desktop — that wants to drive and
observe glv sessions today has one non-browser surface: the JSON REST
API at `/api` behind bearer tokens (ADR 0006’s framework, a thin route
layer, and the shared operation layer beneath both). Speaking MCP (Model
Context Protocol) turns the same ability into tools an agent calls
natively: “list my running sessions”, “start a run in `~/project`”,
“read what the last run did” — without a browser and without
hand-written poll loops over curl.

## Decision

Four pieces.

1.  **MCP lives inside `glv serve`**, mounted at `/glv/mcp` on the
    existing Fastify instance — not a separate process or binary. The
    handlers call the operations layer *directly*, the same functions
    the HTTP routes call; there is no self-HTTP round-trip, and the auth
    gate, the SSE feed, and the cron infrastructure are already wired in
    the one process that exists. A standalone `glv-mcp` binary was
    considered and rejected: it would duplicate the runtime construction
    (stores, launcher, runner) that `runServe` already performs.

2.  **Transport: Streamable HTTP from the MCP TypeScript SDK**
    (`@modelcontextprotocol/server` + `@modelcontextprotocol/node` — the
    SDK’s 2.x split of the old `@modelcontextprotocol/sdk`), stateless:
    a fresh `McpServer` + transport per POST, JSON answers
    (`enableJsonResponse`), no session registry to own, leak, or clean
    up; restart- and proxy-safe for free. JSON-RPC is never hand-rolled
    — initialization, capability negotiation, protocol-version headers,
    content negotiation, and error shapes are exactly the part that
    drifts, so the SDK owns them. `@modelcontextprotocol/fastify` was
    evaluated and left out: its exports are `createMcpFastifyApp` (a
    *new* app — glv already has one with its own parsers, gate, and body
    limits) and host/origin validation hooks, whose DNS-rebinding
    protection the bearer gate already provides — a rebound page cannot
    produce the token, and the cookie it does have is refused on this
    path. GET (the server-initiated SSE channel) and DELETE (stateful
    session teardown) answer 405: stateless mode keeps no session for
    them to address.

3.  **Auth: the same bearer gate as `/api`.** The auth middleware’s
    JSON-401 dialect extends to `/glv/mcp` — a programmatic client must
    never receive the HTML login redirect — and the bearer is the only
    credential the endpoint accepts. MCP clients configure a custom
    header; `bearerToken()` already parses the scheme, and an invalid
    bearer already answers 401 JSON ahead of any cookie check. Unlike
    `/api` reads, the session cookie is refused outright: the app ships
    no CSRF protection, and every MCP method is a programmatic call
    whose client carries the token anyway. OAuth 2.1 resource-server
    metadata (the spec’s official answer to token UX) is deferred —
    heavy for a single-owner self-hosted app; a future ADR if client
    onboarding proves clunky.

4.  **Tool inputs are the existing ArkType schemas**
    (`server/api-schema.ts`), handed to the SDK directly: ArkType 3
    implements Standard Schema with JSON Schema conversion, so
    `tools/list` publishes exactly the conversion `/api/openapi.json`
    derives from (pinned by the integration suite comparing the wire
    schema to `toJsonSchema()`), and `tools/call` validates through
    `~standard.validate` with ArkType’s own messages. The MCP contract
    cannot drift from the HTTP contract because it is the same contract.

The v1 tool surface is read + lifecycle, all non-blocking — MCP tools
should not hold long:

| Tool | Wraps |
|----|----|
| `list_sessions` | `GET /api/sessions` filters |
| `get_session` | `GET /api/sessions/:id` (windows; `fields=meta` + `message_count` for cheap polling) |
| `start_session` | `POST /api/sessions` — answers `started \| queued` at once |
| `queue_follow_up` | `POST /api/sessions/:id/prompt` |
| `stop_session` | `POST /api/sessions/:id/stop` (idempotent) |
| `fork_session` | `POST /api/sessions/:id/fork` |
| `list_models` | `GET /api/models` — the pins `start_session` accepts |
| `server_status` | the status feed’s snapshot: what is running or queued right now |

Runs proceed in the background; agents observe with `server_status` and
`get_session`’s `fields=meta`. Tool failures answer `isError: true` with
the exact `{error}` wording the matching HTTP route would use, so a
client can correct its arguments from either surface. To keep it that
way structurally, the shared read path — listing filters, transcript
windows, sidecar reads, the toApi projections — moved once into
`server/session-projection.ts`, and the parse cores under
`api-schema.ts` now take raw values (query strings and JSON arguments
alike), so both surfaces validate through one implementation
(one-location rule).

## Alternatives considered

- **A separate `glv mcp` process** — rejected above; the runtime it
  would have to rebuild is the hard part.
- **Stateful sessions** (persistent transports, server-initiated SSE) —
  rejected for v1: the tool surface never pushes, and per-request
  servers make every client and proxy interaction stateless. Revisit
  with the stdio bridge if a use demands it.
- **Mounting under `/api`** to inherit the JSON-401 dialect wholesale —
  rejected: `/glv/mcp` names the surface and leaves the REST prefix’s
  shape untouched; the dialect handling is one predicate either way.
- **A `wait` tool** wrapping `/api/sessions/:id/wait` — deferred: a tool
  that parks for minutes is the anti-pattern this surface avoids;
  clients poll `server_status` instead.

## Consequences

- Two new dependencies (`@modelcontextprotocol/server`,
  `@modelcontextprotocol/node`); protocol behavior is SDK-owned from
  here on.
- Zero new processes, storage, or flags: the endpoint boots with `serve`
  and gates with the same API tokens; `curl` remains a fully capable MCP
  client (`Authorization: Bearer …`, JSON body).
- The phase-2 stdio proxy (`glv mcp`, stdio ↔ POST `/glv/mcp`) stays a
  bridge, not a second server, so it cannot drift.
- One shared suite binds the MCP surface for both flavors, asserting the
  published schemas equal the API schemas, read parity with `/api`, and
  the lifecycle through the real operation layer.
