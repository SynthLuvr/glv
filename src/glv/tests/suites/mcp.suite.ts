import { expect } from "@playwright/test";
import { afterAll, beforeAll, describe, it } from "vitest";
import { ApiListQuery, ApiStartSessionForm } from "../../server/api-schema.js";
import {
  authedFetch,
  bearerFetch,
  type FlavorFixture,
  type IntegrationEnv,
  seedApiToken,
} from "../harness.js";

// End-to-end over real HTTP: the MCP surface mounted at /glv/mcp (ADR
// 0011) — initialize, tools/list, and the eight v1 tools, driven exactly
// the way an MCP client configured with an API-token bearer header
// drives them: JSON-RPC over POST, one stateless request at a time.
// The tools must answer the same JSON the matching /api routes answer,
// run the same operation layer on writes, and sit behind the same
// auth gate; every assertion here is made against a real serve process.

const MCP_PATH = "/glv/mcp";

// The transport requires the client to accept both Streamable HTTP
// content types; the server answers application/json (enableJsonResponse).
const CLIENT_ACCEPT = "application/json, text/event-stream";

// The v1 tool surface, exactly as the plan names it.
const TOOL_NAMES = [
  "list_sessions",
  "get_session",
  "start_session",
  "queue_follow_up",
  "stop_session",
  "fork_session",
  "list_models",
  "server_status",
];

const SEED_TEXTS = [
  "mcp seed one",
  "mcp seed two",
  "mcp seed three",
  "mcp seed four",
];

type JsonRpcResponse = {
  jsonrpc: string;
  id: number | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
};

type ToolResult = {
  content?: { type: string; text: string }[];
  isError?: boolean;
};

const rpc = (
  id: number,
  method: string,
  params?: Record<string, unknown>,
): Record<string, unknown> => ({
  jsonrpc: "2.0",
  id,
  method,
  ...(params === undefined ? {} : { params }),
});

const runMcpSuite = (fx: FlavorFixture): void => {
  let env: IntegrationEnv;
  let token = "";
  // The id of the session the lifecycle describe starts; the follow-up,
  // stop, and status tests observe it.
  let createdId = "";
  let nextId = 0;

  const mcpPost = async (
    body: string | Record<string, unknown>,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; json: JsonRpcResponse | null }> => {
    const res = await bearerFetch(env, MCP_PATH, token, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: CLIENT_ACCEPT,
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
    const json = (await res.json().catch(() => null)) as JsonRpcResponse | null;
    return { status: res.status, json };
  };

  // One tools/call, answered as a tool result (never a JSON-RPC error).
  const callTool = async (
    name: string,
    args?: Record<string, unknown>,
  ): Promise<ToolResult> => {
    const { status, json } = await mcpPost(
      rpc(++nextId, "tools/call", {
        name,
        ...(args === undefined ? {} : { arguments: args }),
      }),
    );
    expect(status).toBe(200);
    expect(json?.error).toBeUndefined();
    return (json?.result ?? {}) as ToolResult;
  };

  // A successful tool call, unwrapped to the JSON payload its text
  // content carries — the same body the matching /api route returns.
  const callToolJson = async <T>(
    name: string,
    args?: Record<string, unknown>,
  ): Promise<T> => {
    const result = await callTool(name, args);
    expect(result.isError).toBeFalsy();
    expect(result.content?.[0]?.type).toBe("text");
    return JSON.parse(result.content?.[0]?.text ?? "null") as T;
  };

  // A failed tool call, unwrapped to its message — the same string the
  // matching /api route answers {error: ...} with.
  const callToolError = async (
    name: string,
    args?: Record<string, unknown>,
  ): Promise<string> => {
    const result = await callTool(name, args);
    expect(result.isError).toBe(true);
    return result.content?.[0]?.text ?? "";
  };

  const listTools = async (): Promise<{
    names: string[];
    schemaOf: (name: string) => Record<string, unknown>;
  }> => {
    const { status, json } = await mcpPost(rpc(++nextId, "tools/list"));
    expect(status).toBe(200);
    const tools = (json?.result?.tools ?? []) as {
      name: string;
      inputSchema?: Record<string, unknown>;
    }[];
    return {
      names: tools.map((tool) => tool.name),
      schemaOf: (name) =>
        tools.find((tool) => tool.name === name)?.inputSchema ?? {},
    };
  };

  beforeAll(async () => {
    env = await fx.startEnv("glv-mcp-", { sleepMs: 30000 });
    token = seedApiToken(env.dbs.authDb, "mcp");
    fx.seedSessions(env, [
      { id: "mc-1", name: "MCP Alpha", workingDir: env.scratchDir },
      { id: "mc-2", name: "MCP Beta", workingDir: env.scratchDir },
    ]);
    fx.seedMessages(
      env,
      "mc-1",
      SEED_TEXTS.map((text, i) => ({
        role: i % 2 === 0 ? "user" : "assistant",
        content: [{ type: "text", text }],
        // Stepped so the seeded transcript's indices stay stable.
        createdTimestamp: Date.now() - 100_000 + i * 1000,
      })),
    );
  }, 180000);

  afterAll(async () => {
    await env?.cleanup();
  });

  describe("auth gate", () => {
    it("answers 401 JSON without a credential, never a login redirect", async () => {
      const res = await fetch(`${env.baseUrl}${MCP_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: CLIENT_ACCEPT },
        body: JSON.stringify(rpc(1, "tools/list")),
        redirect: "manual",
      });
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "Authentication required." });
    });

    it("answers 401 JSON for an invalid bearer", async () => {
      const res = await bearerFetch(env, MCP_PATH, "glv_at_wrong", {
        method: "POST",
        headers: { "content-type": "application/json", accept: CLIENT_ACCEPT },
        body: JSON.stringify(rpc(2, "tools/list")),
      });
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({
        error: "Missing or invalid bearer token.",
      });
    });

    it("rejects the session cookie: the bearer is the only credential", async () => {
      const res = await authedFetch(env, MCP_PATH, {
        method: "POST",
        headers: { "content-type": "application/json", accept: CLIENT_ACCEPT },
        body: JSON.stringify(rpc(3, "tools/list")),
      });
      expect(res.status).toBe(401);
      const body = (await res.json()) as { error: string };
      expect(body.error).toContain("API-token bearer");
    });

    it("answers a credential-less GET with 401 JSON, not a redirect", async () => {
      const res = await fetch(`${env.baseUrl}${MCP_PATH}`, {
        headers: { accept: CLIENT_ACCEPT },
        redirect: "manual",
      });
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "Authentication required." });
    });
  });

  describe("streamable http transport", () => {
    it("answers 400 with the JSON-RPC parse error for malformed JSON", async () => {
      const res = await bearerFetch(env, MCP_PATH, token, {
        method: "POST",
        headers: { "content-type": "application/json", accept: CLIENT_ACCEPT },
        body: "{oops",
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: number } };
      expect(body.error.code).toBe(-32700);
    });

    it("answers 415 for a non-JSON content type", async () => {
      const res = await bearerFetch(env, MCP_PATH, token, {
        method: "POST",
        headers: { "content-type": "text/plain", accept: CLIENT_ACCEPT },
        body: "hello",
      });
      expect(res.status).toBe(415);
    });

    it("answers 405 for GET and DELETE, advertising POST", async () => {
      for (const method of ["GET", "DELETE"]) {
        const res = await bearerFetch(env, MCP_PATH, token, {
          method,
          headers: { accept: CLIENT_ACCEPT },
        });
        expect(res.status).toBe(405);
        expect(res.headers.get("allow")).toBe("POST");
        const body = (await res.json()) as { error: { message: string } };
        expect(body.error.message).toContain("POST");
      }
    });

    it("answers 406 when the client refuses one of the content types", async () => {
      const res = await bearerFetch(env, MCP_PATH, token, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify(rpc(++nextId, "tools/list")),
      });
      expect(res.status).toBe(406);
    });

    it("answers application/json with no session id (stateless)", async () => {
      const res = await bearerFetch(env, MCP_PATH, token, {
        method: "POST",
        headers: { "content-type": "application/json", accept: CLIENT_ACCEPT },
        body: JSON.stringify(rpc(++nextId, "tools/list")),
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(res.headers.get("mcp-session-id")).toBeNull();
    });
  });

  describe("initialize and tools/list", () => {
    it("answers initialize with the glv identity and tool capability", async () => {
      const { status, json } = await mcpPost(
        rpc(++nextId, "initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "glv-mcp-suite", version: "0" },
        }),
      );
      expect(status).toBe(200);
      expect(json?.result?.serverInfo).toMatchObject({ name: "glv" });
      expect(json?.result?.capabilities).toMatchObject({ tools: {} });
      expect(typeof json?.result?.instructions).toBe("string");
    });

    it("publishes exactly the v1 tool surface", async () => {
      const { names } = await listTools();
      expect([...names].sort()).toEqual([...TOOL_NAMES].sort());
    });

    it("publishes the API's own ArkType schema for start_session", async () => {
      // Decision 4 of ADR 0011, asserted on the wire: the inputSchema an
      // MCP client sees is the same schema the HTTP API validates
      // against — the SDK hands ArkType's toJsonSchema conversion
      // through untouched, so the two contracts cannot drift.
      const published = await listTools().then((t) =>
        t.schemaOf("start_session"),
      );
      expect(published).toEqual(ApiStartSessionForm.toJsonSchema());
    });

    it("publishes the API's own ArkType schema for list_sessions", async () => {
      const published = await listTools().then((t) =>
        t.schemaOf("list_sessions"),
      );
      expect(published).toEqual(ApiListQuery.toJsonSchema());
    });
  });

  describe("read tools", () => {
    it("list_sessions answers the same JSON the /api listing answers", async () => {
      const rows = await callToolJson<unknown[]>("list_sessions");
      const http = await bearerFetch(env, "/api/sessions", token);
      expect(http.status).toBe(200);
      expect(rows).toEqual(await http.json());
    });

    it("list_sessions applies the listing filters", async () => {
      const prefix = await callToolJson<{ id: string; working_dir: string }[]>(
        "list_sessions",
        { working_dir: env.scratchDir },
      );
      expect(prefix.length).toBeGreaterThanOrEqual(2);
      expect(
        prefix.every((row) => row.working_dir.startsWith(env.scratchDir)),
      ).toBe(true);

      expect(
        await callToolJson<unknown[]>("list_sessions", {
          working_dir: "/no-such-prefix-mcp",
        }),
      ).toEqual([]);

      expect(
        await callToolJson<unknown[]>("list_sessions", { limit: 1 }),
      ).toHaveLength(1);
      expect(
        await callToolJson<unknown[]>("list_sessions", { limit: 1, offset: 1 }),
      ).toHaveLength(1);
    });

    it("list_sessions names a filter that cannot parse", async () => {
      const message = await callToolError("list_sessions", {
        agent: "not-an-agent",
      });
      expect(message).toContain('"agent"');
    });

    it("rejects out-of-bounds arguments with a message naming them", async () => {
      const message = await callToolError("list_sessions", { limit: 0 });
      expect(message).toContain("limit");
    });

    it("get_session fields=meta answers the row plus message_count", async () => {
      const meta = await callToolJson<{
        session: { id: string };
        message_count: number;
      }>("get_session", { id: fx.viewId("mc-1"), fields: "meta" });
      expect(meta.session.id).toBe(fx.viewId("mc-1"));
      expect(meta.message_count).toBe(SEED_TEXTS.length);
    });

    it("get_session reads transcript windows", async () => {
      const tail = await callToolJson<{ messages: unknown[] }>("get_session", {
        id: fx.viewId("mc-1"),
        last: 2,
      });
      expect(tail.messages).toHaveLength(2);

      const fromOne = await callToolJson<{ messages: unknown[] }>(
        "get_session",
        { id: fx.viewId("mc-1"), after: 1 },
      );
      expect(fromOne.messages).toHaveLength(SEED_TEXTS.length - 1);
    });

    it("get_session rejects impossible windows with the API's wording", async () => {
      expect(
        await callToolError("get_session", {
          id: fx.viewId("mc-1"),
          fields: "meta",
          last: 1,
        }),
      ).toContain("pass one, not both");

      expect(
        await callToolError("get_session", {
          id: fx.viewId("mc-1"),
          after: 1,
          head: 1,
        }),
      ).toContain("at most one of after, head, or last");
    });

    it("get_session names an unknown session", async () => {
      const message = await callToolError("get_session", { id: "mc-nope" });
      expect(message).toBe("No session mc-nope.");
    });

    it("server_status answers an empty snapshot when nothing runs", async () => {
      const snapshot = await callToolJson<{ sessions: unknown[] }>(
        "server_status",
      );
      expect(snapshot.sessions).toEqual([]);
    });

    it("list_models answers one catalogue slice per served agent", async () => {
      const catalogue = await callToolJson<{
        agents: { agent: string; label: string; models: unknown[] }[];
      }>("list_models");
      expect(catalogue.agents.length).toBeGreaterThan(0);
      for (const entry of catalogue.agents) {
        expect(typeof entry.agent).toBe("string");
        expect(typeof entry.label).toBe("string");
        expect(Array.isArray(entry.models)).toBe(true);
      }
    });

    it("answers a JSON-RPC error for an unknown tool", async () => {
      const { json } = await mcpPost(
        rpc(++nextId, "tools/call", { name: "no_such_tool" }),
      );
      expect(json?.error?.code).toBe(-32602);
      expect(json?.error?.message).toContain("no_such_tool");
    });
  });

  describe("run lifecycle", () => {
    it("start_session starts a run the HTTP surface can see", async () => {
      const created = await callToolJson<{ id: string; status: string }>(
        "start_session",
        { prompt: "mcp lifecycle probe", working_dir: env.scratchDir },
      );
      expect(["started", "queued"]).toContain(created.status);
      createdId = created.id;
      const http = await bearerFetch(env, `/api/sessions/${createdId}`, token);
      expect(http.status).toBe(200);
    });

    it("start_session rejects an unreachable working directory", async () => {
      const message = await callToolError("start_session", {
        prompt: "no dir",
        working_dir: "/definitely/not/a/dir-mcp",
      });
      expect(message).toContain("working directory does not exist");
    });

    it("server_status and active listing see the live run", async () => {
      const snapshot = await callToolJson<{
        sessions: { id: string; status: string }[];
      }>("server_status");
      const entry = snapshot.sessions.find((s) => s.id === createdId);
      expect(entry?.status).toMatch(/queued|running/);

      const rows = await callToolJson<{ id: string }[]>("list_sessions", {
        active: "true",
      });
      expect(rows.map((row) => row.id)).toContain(createdId);
    });

    it("queue_follow_up queues behind the live run", async () => {
      const answer = await callToolJson<{ id: string; status: string }>(
        "queue_follow_up",
        { id: createdId, prompt: "mcp follow-up probe" },
      );
      // The mock sleeps 30s, so the first run is still live and the
      // follow-up must sit in the queue, never start a second run.
      expect(answer.status).toBe("queued");
    });

    it("stop_session stops the run and is idempotent", async () => {
      const stopped = await callToolJson<{ id: string; status: string }>(
        "stop_session",
        { id: createdId },
      );
      expect(stopped.status).toBe("stopped");
      const again = await callToolJson<{ id: string; status: string }>(
        "stop_session",
        { id: createdId },
      );
      expect(again.status).toBe("stopped");
    });

    it("stop_session names an unknown session", async () => {
      const message = await callToolError("stop_session", { id: "mc-nope" });
      expect(message).toBe("No session mc-nope.");
    });

    it("server_status drops the stopped run at once", async () => {
      const snapshot = await callToolJson<{ sessions: { id: string }[] }>(
        "server_status",
      );
      expect(snapshot.sessions.map((s) => s.id)).not.toContain(createdId);
    });

    it("fork_session copies a session under a fresh id", async () => {
      const forked = await callToolJson<{ id: string; status: string }>(
        "fork_session",
        { id: fx.viewId("mc-1") },
      );
      expect(forked.status).toBe("created");
      expect(forked.id).not.toBe(fx.viewId("mc-1"));

      const copy = await callToolJson<{ messages: unknown[] }>("get_session", {
        id: forked.id,
      });
      expect(copy.messages).toHaveLength(SEED_TEXTS.length);
    });

    it("fork_session rejects a cutoff past the transcript's end", async () => {
      const message = await callToolError("fork_session", {
        id: fx.viewId("mc-2"),
        cutoff: "0",
      });
      expect(message).toContain("past the end");
    });
  });
};

export { runMcpSuite };
