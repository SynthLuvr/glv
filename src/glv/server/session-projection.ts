import type { RunStatus } from "../runner/index.js";
import {
  childSessionIds,
  parentSessionFor,
  parentSessionsFor,
} from "../session-links.js";
import type { MessageRow, SessionFilter, SessionRow } from "../sessions.js";
import {
  type LastRunRecord,
  readLastRun,
  readLastRuns,
} from "../stop-notices.js";
import {
  type ApiDetailBody,
  type ApiSessionData,
  type DetailWindow,
  type ParsedDetailQuery,
  type ParsedListQuery,
  toApiMessage,
  toApiSession,
} from "./api-schema.js";
import { type ServerContext, VIEWER_FILTER } from "./context.js";
import { activeSessionIds, activeStatuses } from "./status.js";

// The session read path both JSON surfaces share — GET /api/sessions and
// the MCP tools — from raw store/runner/sidecar reads to the API's wire
// shapes. Every projection lives here once, so the HTTP API and the MCP
// tool answers cannot drift: same store queries, same sidecar reads,
// same toApi* serializers.

// The last-run reads behind both session read endpoints. The sidecar is
// optional (app-less tests), and its absence reads as "no verdict
// recorded" — the same guard session.ts applies to notice reads. The
// listing takes every verdict in one query so it can flag badly-ended
// runs without a read per session; the detail read takes the one row it
// answers with.
const lastRunFor = (
  ctx: ServerContext,
  sessionId: string,
): LastRunRecord | undefined =>
  ctx.stopNotices === undefined
    ? undefined
    : readLastRun(ctx.stopNotices, sessionId);

const lastRunsFor = (
  ctx: ServerContext,
): Map<string, LastRunRecord> | undefined =>
  ctx.stopNotices === undefined ? undefined : readLastRuns(ctx.stopNotices);

// The orchestrator links behind the session reads (#385): the sidecar is
// optional (app-less tests), and its absence reads as "no parent" — the
// same guard the last-run reads apply to their sidecar.
const parentOf = (ctx: ServerContext, sessionId: string): string | undefined =>
  ctx.cronDb === undefined
    ? undefined
    : parentSessionFor(ctx.cronDb, sessionId);

const parentsFor = (
  ctx: ServerContext,
  sessionIds: readonly string[],
): Map<string, string> | undefined =>
  ctx.cronDb === undefined
    ? undefined
    : parentSessionsFor(ctx.cronDb, sessionIds);

// Set intersection where undefined means "no restriction": the
// listing's id restrictions (active, parent_session) compose, and an
// empty intersection is meaningful — the store answers no rows.
const intersectIds = (
  a: Set<string> | undefined,
  b: Set<string> | undefined,
): Set<string> | undefined => {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return new Set([...a].filter((id) => b.has(id)));
};

// The store filter the listing runs with: the sidebar's default window
// narrowed by the parsed query — each filter the query carried narrows
// the store's newest-first order before the limit/offset window, so
// pagination pages the filtered result (#344). active=true passes the
// runner's live session set as the id restriction — the same source
// the /events/status sync snapshot reads, so "what is running" is one
// cheap filtered listing. parent_session narrows to the sidecar's
// child set the same way (#385).
const listingFilterFor = (
  ctx: ServerContext,
  query: ParsedListQuery,
): SessionFilter => {
  const activeIds = query.active ? activeSessionIds(ctx.runner) : undefined;
  const childIds =
    query.parentSession === undefined || ctx.cronDb === undefined
      ? undefined
      : new Set(childSessionIds(ctx.cronDb, query.parentSession));
  const ids = intersectIds(activeIds, childIds);
  return {
    ...VIEWER_FILTER,
    limit: query.limit,
    offset: query.offset,
    ...(query.agent === undefined ? {} : { agent: query.agent }),
    ...(query.workingDirPrefix === undefined
      ? {}
      : { workingDirPrefix: query.workingDirPrefix }),
    ...(ids === undefined ? {} : { ids }),
  };
};

// The transcript window the detail read serializes (#339, #383):
// after keeps everything from an index on, head the first n messages,
// last the final n — each clamped to the transcript's length, so a
// count past the end answers everything and 0 answers nothing. last
// slices from length - n, not -n, because slice(-0) would read the
// whole transcript. Slicing the store rows before toApiMessage keeps a
// window read's wire cost at the window's size, never the
// transcript's.
const detailWindowRows = (
  rows: readonly MessageRow[],
  window: DetailWindow,
): MessageRow[] => {
  if (window.after !== undefined) return rows.slice(window.after);
  if (window.head !== undefined) return rows.slice(0, window.head);
  if (window.last !== undefined)
    return rows.slice(Math.max(0, rows.length - window.last));
  return rows.slice();
};

// One session row as the wire spells it: the store row plus the live
// status, the persisted verdict, and the orchestrator link.
const apiSessionFor = (ctx: ServerContext, row: SessionRow): ApiSessionData =>
  toApiSession(row, ctx.runner, lastRunFor(ctx, row.id), parentOf(ctx, row.id));

// The full listing read behind GET /api/sessions and the MCP
// list_sessions tool: one filtered store query, the verdicts in one
// sidecar read, the links in another.
const listApiSessions = (
  ctx: ServerContext,
  query: ParsedListQuery,
): ApiSessionData[] => {
  const rows = ctx.sessions.listSessions(listingFilterFor(ctx, query));
  const lastRuns = lastRunsFor(ctx);
  const parents = parentsFor(
    ctx,
    rows.map((row) => row.id),
  );
  return rows.map((row) =>
    toApiSession(row, ctx.runner, lastRuns?.get(row.id), parents?.get(row.id)),
  );
};

// The detail read behind GET /api/sessions/:id and the MCP get_session
// tool: 404 for an unknown id, else the session row plus the transcript
// window (or, for fields=meta, the transcript's length).
type ApiSessionRead =
  | { readonly ok: false; readonly status: number; readonly error: string }
  | { readonly ok: true; readonly body: ApiDetailBody };

const readApiSession = (
  ctx: ServerContext,
  id: string,
  query: ParsedDetailQuery,
): ApiSessionRead => {
  const session = ctx.sessions.getSession(id);
  if (session === undefined)
    return { ok: false, status: 404, error: `No session ${id}.` };
  const sessionBody = apiSessionFor(ctx, session);
  // fields=meta answers with the transcript's length instead of the
  // transcript, so a liveness poll compares integers across ticks
  // (#383).
  if (query.metaOnly)
    return {
      ok: true,
      body: {
        session: sessionBody,
        message_count: ctx.sessions.countMessages(id),
      },
    };
  const messages = detailWindowRows(ctx.sessions.listMessages(id), query).map(
    toApiMessage,
  );
  return { ok: true, body: { session: sessionBody, messages } };
};

// The live-run snapshot behind the MCP server_status tool: every
// session the runner holds a non-terminal handle for — queued or
// running — with its status and latest name. The name lookup takes the
// sidebar's full name map, not a filtered listing, because a run just
// established may not sit inside the viewer window yet.
type StatusSnapshot = {
  readonly sessions: readonly {
    readonly id: string;
    readonly name: string;
    readonly status: RunStatus;
  }[];
};

const statusSnapshot = (ctx: ServerContext): StatusSnapshot => {
  const names = new Map(
    ctx.sessions.listSessions(VIEWER_FILTER).map((s) => [s.id, s.name]),
  );
  return {
    sessions: [...activeStatuses(ctx.runner).entries()].map(([id, status]) => ({
      id,
      name: names.get(id) ?? "",
      status,
    })),
  };
};

export type { ApiSessionRead, StatusSnapshot };
export {
  apiSessionFor,
  detailWindowRows,
  lastRunFor,
  lastRunsFor,
  listApiSessions,
  listingFilterFor,
  parentOf,
  parentsFor,
  readApiSession,
  statusSnapshot,
};
