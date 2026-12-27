import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect } from "@playwright/test";
import { afterAll, beforeAll, describe, it } from "vitest";
import {
  authedFetch,
  collectSse,
  type FlavorFixture,
  type IntegrationEnv,
  parseSseData,
  waitForAgentRun,
} from "../harness.js";

// The startup-failure story: an agent run that dies or stalls before its
// first output line used to leave a permanently empty session — stderr
// discarded, no diagnostic anywhere, the handle parked in "running"
// forever holding a concurrency slot. The runner now keeps a bounded
// stderr tail, kills silently-stalled starts through a startup watchdog,
// persists run-terminal errors like provider refusals, and logs every
// spawn/exit. Both failure shapes are driven through the scripted mock
// agent (a crashing run that prints to stderr, a silent one that never
// speaks) and asserted over HTTP.

// The verdict the settle path persists as the session's last run.
type LastRun = { state: string; reason?: string; ended_at: string };

// The watchdog diagnostic's needle. "2.5s" is the stall env's
// GLV_STARTUP_TIMEOUT_MS from beforeAll.
const WATCHDOG_DIAGNOSTIC = "produced no output within 2.5s";

const runStartupFailureSuite = (fx: FlavorFixture): void => {
  let envCrash: IntegrationEnv;
  let envStall: IntegrationEnv;

  const delay = (ms: number): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, ms));

  // Signal 0 probes liveness without delivering a signal.
  const isAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  const startRun = (
    e: IntegrationEnv,
    id: string,
    prompt: string,
  ): Promise<Response> =>
    authedFetch(e, `/sessions/${fx.viewId(id)}/prompt`, {
      method: "POST",
      body: new URLSearchParams({ prompt }),
      headers: { "HX-Request": "true" },
    });

  const seedSession = (e: IntegrationEnv, id: string, name: string): void => {
    const workingDir = join(e.scratchDir, "w");
    mkdirSync(workingDir, { recursive: true });
    fx.seedSessions(e, [{ id, name, workingDir }]);
    fx.seedMessages(e, id, [
      { role: "user", content: [{ type: "text", text: "seed" }] },
    ]);
  };

  const statusEvents = (events: { event: string; data: string }[]) =>
    events.filter((e) => e.event === "status").map((e) => parseSseData(e.data));

  const firstError = (
    events: { event: string; data: string }[],
  ): Record<string, unknown> | undefined =>
    statusEvents(events).find((data) => data.status === "error");

  // True once an error status followed a running status on this stream —
  // a freshly executed run failing, not the replayed baseline of an
  // earlier one.
  const sawRunFail = (events: { event: string; data: string }[]): boolean => {
    let running = false;
    for (const data of statusEvents(events))
      if (data.status === "running") running = true;
      else if (data.status === "error" && running) return true;

    return false;
  };

  const pageHtml = async (e: IntegrationEnv, id: string): Promise<string> => {
    const res = await authedFetch(e, `/sessions/${fx.viewId(id)}`);
    expect(res.status).toBe(200);
    return res.text();
  };

  // The error text only exists once the run settled; poll the rendered
  // page until the needle shows up (or the budget runs out).
  const waitForPageText = async (
    e: IntegrationEnv,
    id: string,
    needle: string,
    timeoutMs = 15000,
  ): Promise<string> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const html = await pageHtml(e, id);
      if (html.includes(needle)) return html;
      if (Date.now() > deadline)
        throw new Error(
          `page for ${id} never contained ${JSON.stringify(needle)}; ` +
            `last seen: ${html.slice(0, 500)}`,
        );
      await delay(250);
    }
  };

  // The message column of the session's stop-notice row, or a
  // placeholder when there is no readable row.
  const sidecarMessage = (db: DatabaseSync, id: string): string => {
    const row = db
      .prepare("SELECT message FROM stop_notices WHERE session_id = ?")
      .get(fx.viewId(id)) as { message?: unknown } | undefined;
    return typeof row?.message === "string"
      ? row.message
      : "no row for the session";
  };

  // The stop-notice sidecar row as text, read straight from the
  // harness-owned file behind the server's back (read-only — serve
  // owns writes). Never throws: a diagnostic must not mask the
  // failure it explains.
  const sidecarRow = (e: IntegrationEnv, id: string): string => {
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(e.dbs.stopNoticesDb, { readOnly: true });
      db.exec("PRAGMA busy_timeout=5000");
      return sidecarMessage(db, id);
    } catch (err) {
      return `unreadable: ${String(err)}`;
    } finally {
      db?.close();
    }
  };

  // The session's persisted last-run verdict via the JSON read, or
  // undefined before the first settle.
  const lastRunOf = async (
    e: IntegrationEnv,
    id: string,
  ): Promise<LastRun | undefined> => {
    const res = await authedFetch(e, `/api/sessions/${fx.viewId(id)}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { session: { last_run?: LastRun } };
    return body.session.last_run;
  };

  // Waits for the verdict persisted for `id` to be younger than `after`
  // and name the watchdog kill — this run's own settle, not a previous
  // run's replayed row. The handle flips to error the instant the
  // watchdog fires, but the verdict row is written only after the agent
  // process dies — a long tail on Windows, whose tree kill (taskkill
  // /T /F) costs far more than a POSIX signal. The stop-notice row is
  // written immediately before the verdict, so a fresh verdict proves
  // the diagnostic is on disk before anything restarts serve: on
  // Windows a restart hard-terminates the old process, and a write
  // still in flight is lost for good.
  const waitForVerdictAfter = async (
    e: IntegrationEnv,
    id: string,
    after: number,
  ): Promise<LastRun> => {
    const deadline = Date.now() + 20000;
    for (;;) {
      const lastRun = await lastRunOf(e, id);
      if (
        lastRun !== undefined &&
        Date.parse(lastRun.ended_at) > after &&
        lastRun.reason?.includes("was killed")
      )
        return lastRun;
      if (Date.now() > deadline)
        throw new Error(
          `last_run for ${id} never carried a fresh watchdog verdict; ` +
            `seen: ${JSON.stringify(lastRun ?? null)}`,
        );
      await delay(200);
    }
  };

  // The failure report for a post-restart miss, one line per layer:
  // the API's verdict, the sidecar row, and the page poll's own
  // record, all read from the restarted server. A miss must pinpoint
  // the layer instead of truncating the page's <head>.
  const restartMissReport = async (
    e: IntegrationEnv,
    id: string,
    poll: unknown,
  ): Promise<string> => {
    const verdict = await lastRunOf(e, id).catch(
      (reason: unknown): string => `unreadable: ${String(reason)}`,
    );
    return (
      "the restarted serve never rendered the watchdog diagnostic\n" +
      `api last_run: ${JSON.stringify(verdict)}\n` +
      `sidecar row: ${sidecarRow(e, id)}\n` +
      `page poll: ${String(poll)}`
    );
  };

  // The restarted server's page once the watchdog diagnostic renders,
  // on a generous budget: Windows CI has missed it twice on a fresh
  // boot the pre-restart checks had just proven on disk — once as a
  // single fetch, once through the 15 s poll #421 added.
  const waitForRestartedDiagnostic = async (
    e: IntegrationEnv,
    id: string,
  ): Promise<string> => {
    try {
      return await waitForPageText(e, id, WATCHDOG_DIAGNOSTIC, 30000);
    } catch (poll) {
      throw new Error(await restartMissReport(e, id, poll));
    }
  };

  beforeAll(async () => {
    // A run that prints its abort reason to stderr and dies — the shape
    // repro B substitutes for the agent binary.
    envCrash = await fx.startEnv("glv-fail-crash-", {
      behaviour: {
        stderr: ["fatal: memory allocation of 1342177280 bytes failed"],
        exitCode: 134,
      },
    });
    // A run that starts, says nothing, and lives on — the shape repro A
    // gets from a hung extension. The watchdog deadline is shrunk from
    // the 300s default so the suite observes the kill quickly; the mock
    // bounds its own lifetime (45s) as a safety net.
    envStall = await fx.startEnv(
      "glv-fail-stall-",
      { behaviour: { delayMs: 45_000 } },
      undefined,
      { GLV_STARTUP_TIMEOUT_MS: "2500" },
    );
    seedSession(envCrash, "crash-1", "Crash");
    seedSession(envStall, "stall-1", "Stall");
  }, 120000);

  afterAll(async () => {
    await envCrash?.cleanup();
    await envStall?.cleanup();
  });

  describe("agent dies at startup (terminating run)", () => {
    it("carries the exit verdict and the stderr tail on the status stream", async () => {
      const stream = collectSse(
        envCrash,
        `/sessions/${fx.viewId("crash-1")}/events`,
        (evs) => firstError(evs) !== undefined,
        15000,
      );
      const res = await startRun(envCrash, "crash-1", "die at startup please");
      expect(res.status).toBe(200);
      const error = firstError(await stream);
      expect(error?.error).toContain("exited with code 134");
      expect(error?.error).toContain("last stderr");
      expect(error?.error).toContain(
        "fatal: memory allocation of 1342177280 bytes failed",
      );
    });

    it("logs run spawn and exit to the server log", async () => {
      const out = envCrash.serverStdout();
      expect(out).toContain(
        `run: ${fx.name} session ${fx.viewId("crash-1")} started (pid `,
      );
      expect(out).toContain(
        `run: ${fx.name} session ${fx.viewId("crash-1")} ended (pid `,
      );
      expect(out).toContain("exit code 134");
    });

    it("explains the crash on the session page and after a restart", async () => {
      const html = await waitForPageText(
        envCrash,
        "crash-1",
        "exited with code 134",
      );
      expect(html).toContain("fatal: memory allocation");
      await envCrash.restart();
      const after = await pageHtml(envCrash, "crash-1");
      expect(after).toContain("exited with code 134");
      expect(after).toContain("fatal: memory allocation");
      expect(after).toContain("Run stopped early");
    });
  });

  describe("agent stalls silently at startup (watchdog)", () => {
    it("fails the run with a diagnostic and kills the agent process", async () => {
      const stream = collectSse(
        envStall,
        `/sessions/${fx.viewId("stall-1")}/events`,
        (evs) => firstError(evs) !== undefined,
        20000,
      );
      const res = await startRun(envStall, "stall-1", "hang silently please");
      expect(res.status).toBe(200);
      const call = await waitForAgentRun(envStall, fx.resumeFlag, 15000);
      const pid = call?.pid ?? 0;
      expect(pid).toBeGreaterThan(0);
      const error = firstError(await stream);
      expect(error?.error).toContain(`${fx.name} run on session`);
      expect(error?.error).toContain("produced no output within 2.5s");
      expect(error?.error).toContain("was killed");

      // SIGTERM (SIGKILL after the grace window) reaps the stalled agent.
      const killDeadline = Date.now() + 10000;
      while (Date.now() < killDeadline && isAlive(pid)) await delay(200);
      expect(isAlive(pid)).toBe(false);
    }, 45000);

    it("releases the runner slot: the next prompt runs and fails again", async () => {
      // The prompt clears the stop-notice row, and the previous run's
      // verdict still sits in last_run — snapshot the pre-run instant
      // so the settle wait matches only this run's fresh verdict.
      const before = Date.now();
      const stream = collectSse(
        envStall,
        `/sessions/${fx.viewId("stall-1")}/events`,
        (evs) => sawRunFail(evs),
        20000,
      );
      const res = await startRun(envStall, "stall-1", "and again please");
      expect(res.status).toBe(200);
      await stream;
      const html = await waitForPageText(
        envStall,
        "stall-1",
        "produced no output",
      );
      expect(html).toContain("Run stopped early");
      // Settle, not render: the next test restarts serve, which would
      // drop a verdict still in flight (see waitForVerdictAfter).
      const settled = await waitForVerdictAfter(envStall, "stall-1", before);
      expect(settled.state).toBe("failed");
    }, 45000);

    it("keeps the watchdog diagnostic across a restart", async () => {
      // Safe to restart: the previous test waited out the settle. The
      // disk proof is the sidecar file itself, not the API's read of
      // it — a lost write fails here, at the write stage, instead of
      // disguising itself below as a render miss.
      expect(sidecarRow(envStall, "stall-1")).toContain(WATCHDOG_DIAGNOSTIC);
      await envStall.restart();
      const after = await waitForRestartedDiagnostic(envStall, "stall-1");
      expect(after).toContain("was killed");
    }, 60000);
  });
};

export { runStartupFailureSuite };
