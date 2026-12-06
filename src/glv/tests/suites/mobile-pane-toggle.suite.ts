import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import { afterAll, beforeAll, describe, it } from "vitest";
import {
  authedFetch,
  type FlavorFixture,
  type IntegrationEnv,
  withPage,
} from "../harness.js";

const runMobilePaneToggleSuite = (fx: FlavorFixture): void => {
  let env: IntegrationEnv;
  const VIEWPORT = { width: 400, height: 800 };

  beforeAll(async () => {
    env = await fx.startEnv("glv-mobile-pane-");
    fx.seedSessions(env, [
      { id: "mp-a", name: "Pane A", workingDir: join(env.scratchDir, "a") },
      { id: "mp-b", name: "Pane B", workingDir: join(env.scratchDir, "b") },
    ]);
    fx.seedMessages(env, "mp-a", [
      { role: "user", content: [{ type: "text", text: "seed a" }] },
    ]);
    fx.seedMessages(env, "mp-b", [
      { role: "user", content: [{ type: "text", text: "seed b" }] },
    ]);
  }, 180000);

  afterAll(async () => {
    await env?.cleanup();
  });

  const openDetail = async (page: Page, id = "mp-a"): Promise<void> => {
    await page.setViewportSize(VIEWPORT);
    await page.goto(`${env.baseUrl}/sessions/${fx.viewId(id)}`);
    await expect(page.locator("#detail-pane")).toBeVisible();
  };

  const switchPane = async (
    page: Page,
    pane: "sidebar" | "detail",
  ): Promise<void> => {
    await page.locator(`.mobile-pane-btn[data-pane="${pane}"]`).click();
  };

  // The session-select round-trip must land before anything goes Back:
  // the pane flip is synchronous in the click handler, but htmx pushes
  // the /sessions/<id> history entry only when the swap response arrives
  // (starved runners stretch that to seconds). An early goBack therefore
  // walked out of the app to about:blank — a document no reload can
  // heal, since reloading it just reloads the error document (CI
  // 47608222200). Waiting for the pushed URL pins every later Back
  // inside the app's own history.
  const selectSession = async (page: Page, id: string): Promise<void> => {
    await page
      .locator(
        `.session-item[data-session-id="${fx.viewId(id)}"] .session-name`,
      )
      .click();
    await expect(page).toHaveURL(`${env.baseUrl}/sessions/${fx.viewId(id)}`, {
      timeout: 15000,
    });
  };

  describe("mobile pane toggle", () => {
    // Regression: clicking Sessions must keep the session list visible even
    // when a #detail-pane swap (here a deliberately slowed session-select GET)
    // lands afterwards. Previously the htmx:afterSwap handler unconditionally
    // forced the pane back to "detail", so the button appeared dead.
    it("stays on the sidebar when a detail-pane swap lands after clicking Sessions", async () => {
      await withPage(env.context, async (page) => {
        await page.route("**/sessions/mp-b", async (route) => {
          await new Promise((r) => setTimeout(r, 600));
          await route.continue();
        });
        await openDetail(page, "mp-a");
        await switchPane(page, "sidebar");
        // Start the (delayed) navigation, then immediately switch back.
        await selectSession(page, "mp-b");
        await switchPane(page, "sidebar");
        // Let the delayed swap land.
        await page.waitForTimeout(1200);
        await expect(page.locator(".app")).toHaveAttribute(
          "data-mobile-pane",
          "sidebar",
        );
      });
    }, 30000);

    it("switches to the detail pane when a session is tapped from the sidebar", async () => {
      await withPage(env.context, async (page) => {
        await openDetail(page, "mp-a");
        await switchPane(page, "sidebar");
        await selectSession(page, "mp-b");
        await expect(page.locator(".app")).toHaveAttribute(
          "data-mobile-pane",
          "detail",
        );
      });
    }, 30000);

    // Regression: history restore (Back/Forward) swaps the whole body, so
    // the pane toggle's listener died with the old bar — the tabs stopped
    // responding until reload — and the snapshot replayed the pane frozen at
    // push time, burying the list after going Back.
    it("keeps the pane tabs working after a history restore", async () => {
      await withPage(env.context, async (page) => {
        await page.setViewportSize(VIEWPORT);
        // Enter the session via the list: a direct /sessions/<id> goto has
        // no in-app history entry to restore.
        await page.goto(`${env.baseUrl}/`);
        await selectSession(page, "mp-a");
        await expect(page.locator(".app")).toHaveAttribute(
          "data-mobile-pane",
          "detail",
        );
        await page.goBack();
        // The restore round-trips a cache-miss fetch, so allow more than
        // the default timeout. A stalled fetch can sink the restore and
        // leave no shell at all; the product's guard reloads on its own,
        // and this loop re-drives that reload when even the reloaded
        // document lands shell-less (CI 41337073063, attempt 1). Only
        // the shell's absence is retried, never the pane: a shell back
        // on the wrong pane is the regression this test guards. A Back
        // that escaped the app strands the page off-origin (about:blank),
        // where a reload just reloads the error document forever —
        // navigate home instead (CI 47608222200).
        const shell = page.locator(".app");
        const shellAttached = (budget: number): Promise<boolean> =>
          shell.waitFor({ state: "attached", timeout: budget }).then(
            () => true,
            () => false,
          );
        // The first budget spans the restore round-trip; the rest only a reload.
        for (const budget of [10000, 5000, 5000]) {
          if (await shellAttached(budget)) break;
          if (!page.url().startsWith(env.baseUrl))
            await page.goto(`${env.baseUrl}/`);
          else await page.reload();
        }
        await expect(shell).toHaveAttribute("data-mobile-pane", "sidebar", {
          timeout: 10000,
        });
        await switchPane(page, "detail");
        await expect(page.locator(".app")).toHaveAttribute(
          "data-mobile-pane",
          "detail",
        );
        await switchPane(page, "sidebar");
        await expect(page.locator("#session-list")).toBeVisible();
      });
    }, 45000);

    // A restore whose response carries no app shell — the truncated-body
    // CI state (run 41337073063, attempt 1) — must not strand the page:
    // the guard reloads, and the fresh load re-derives the pane for the
    // URL. The restore fetch is answered shell-less here so the real
    // swap → guard → reload path runs end to end.
    it("reloads itself when a history restore lands without the app shell", async () => {
      await withPage(env.context, async (page) => {
        await page.setViewportSize(VIEWPORT);
        await page.goto(`${env.baseUrl}/`);
        await selectSession(page, "mp-a");
        await expect(page.locator(".app")).toHaveAttribute(
          "data-mobile-pane",
          "detail",
        );
        // Only the restore fetch is answered shell-less; the plain GET
        // the guard's reload issues must reach the server untouched.
        await page.route(`${env.baseUrl}/`, async (route) => {
          if (
            route.request().headers()["hx-history-restore-request"] === "true"
          ) {
            await route.fulfill({
              status: 200,
              contentType: "text/html; charset=utf-8",
              body: "<p>chromeless</p>",
            });
            return;
          }
          await route.continue();
        });
        // Drop the push-time snapshot so the restore takes the fetch leg.
        await page.evaluate(() =>
          sessionStorage.removeItem("htmx-history-cache"),
        );
        await page.goBack();
        await expect(page.locator(".app")).toHaveAttribute(
          "data-mobile-pane",
          "sidebar",
          { timeout: 15000 },
        );
        // The healed page is a fresh load, so the pane attribute is
        // server-rendered and says nothing about wiring; uiInit flipping
        // the sidebar button's aria-pressed is the signal the tabs are
        // live before driving them.
        await expect(
          page.locator('.mobile-pane-btn[data-pane="sidebar"]'),
        ).toHaveAttribute("aria-pressed", "true", { timeout: 15000 });
        await switchPane(page, "detail");
        await expect(page.locator(".app")).toHaveAttribute(
          "data-mobile-pane",
          "detail",
        );
      });
    }, 45000);

    // A history-restore cache miss re-fetches the URL and swaps the
    // response into <body> — the exact failure behind the flaky restore
    // test above — so that fetch must be served the full document,
    // while the same URL stays a fragment for an ordinary htmx swap.
    it("serves a full page to a history-restore fetch, a fragment otherwise", async () => {
      const fragment = await authedFetch(env, "/", {
        headers: { "HX-Request": "true" },
      });
      expect(fragment.status).toBe(200);
      expect(await fragment.text()).not.toContain('class="app"');

      const restore = await authedFetch(env, "/", {
        headers: {
          "HX-Request": "true",
          "HX-History-Restore-Request": "true",
        },
      });
      expect(restore.status).toBe(200);
      const restoreHtml = await restore.text();
      expect(restoreHtml).toContain('class="app"');
      expect(restoreHtml).toContain('id="session-list"');
    });
  });
};

export { runMobilePaneToggleSuite };
