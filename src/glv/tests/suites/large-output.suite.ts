import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { afterAll, beforeAll, describe, it } from "vitest";
import {
  authedFetch,
  collectSse,
  type FlavorFixture,
  type IntegrationEnv,
  parseSseData,
  type SseEvent,
} from "../harness.js";

// A long agent run can print well over 100M characters of stream output
// across its lifetime. The runner reads stdout line by line, but execa's
// default output buffering kept a second copy of everything and, at its
// 100M-character maxBuffer, SIGTERMed the agent and failed the run with
// "Command's stdout was larger than 100000000 characters". The mock
// agent here prints just past that threshold; the run must still finish
// cleanly.

// 21,000 lines of ~5 KB each ≈ 105M characters: past execa's default
// maxBuffer, while each line stays small enough that the runner's
// bounded line buffer holds only a fraction of the total.
const LINE_COUNT = 21_000;
const LINE_CHARS = 5_000;

const runLargeOutputSuite = (fx: FlavorFixture): void => {
  let env: IntegrationEnv;

  const statuses = (events: SseEvent[]): Record<string, unknown>[] =>
    events.filter((e) => e.event === "status").map((e) => parseSseData(e.data));

  // The session has never run, so its baseline status is "idle" and the
  // first terminal status is this run's own verdict. ("running" is not
  // required: the run can settle between two status polls.)
  const terminal = (events: SseEvent[]): Record<string, unknown> | undefined =>
    statuses(events).find(
      (data) => data.status === "completed" || data.status === "error",
    );

  let fixtureDir: string;

  beforeAll(async () => {
    // The lines file must exist before boot (the mock reads it per
    // invocation), so it lives in its own temp dir, removed in afterAll.
    fixtureDir = mkdtempSync(join(tmpdir(), "glv-large-output-lines-"));
    const filler = "x".repeat(LINE_CHARS);
    const body = Array.from(
      { length: LINE_COUNT },
      (_, i) => `${i} ${filler}`,
    ).join("\n");
    const linesFile = join(fixtureDir, "lines.txt");
    writeFileSync(linesFile, `${body}\n${fx.streamLine("big run done")}\n`);
    env = await fx.startEnv("glv-large-output-", { linesFile });
    const workingDir = join(env.scratchDir, "w");
    mkdirSync(workingDir, { recursive: true });
    fx.seedSessions(env, [{ id: "big-1", name: "Big Output", workingDir }]);
    fx.seedMessages(env, "big-1", [
      { role: "user", content: [{ type: "text", text: "seed" }] },
    ]);
  }, 120000);

  afterAll(async () => {
    await env?.cleanup();
    if (fixtureDir !== undefined)
      rmSync(fixtureDir, { recursive: true, force: true });
  });

  describe("agent output beyond execa's default maxBuffer", () => {
    it("completes instead of failing with a maxBuffer error", async () => {
      const stream = collectSse(
        env,
        `/sessions/${fx.viewId("big-1")}/events`,
        (evs) => terminal(evs) !== undefined,
        90000,
      );
      const res = await authedFetch(
        env,
        `/sessions/${fx.viewId("big-1")}/prompt`,
        {
          method: "POST",
          body: new URLSearchParams({ prompt: "print a lot" }),
          headers: { "HX-Request": "true" },
        },
      );
      expect(res.status).toBe(200);
      const verdict = terminal(await stream);
      expect(JSON.stringify(verdict?.error ?? null)).not.toContain(
        "was larger than",
      );
      expect(verdict?.status).toBe("completed");
    }, 120000);
  });
};

export { runLargeOutputSuite };
