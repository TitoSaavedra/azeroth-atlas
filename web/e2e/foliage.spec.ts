import { expect, test, type Page, type TestInfo } from "@playwright/test";
import type { WowMapStats } from "../src/map/world-map";

/** Collected runtime errors during a single test run. */
interface PageErrorCollector {
  readonly consoleErrors: string[];
  readonly pageErrors: string[];
  readonly networkErrors: string[];
}

const ELWYNN_TARGET_X = 89.0;
const ELWYNN_TARGET_Y = 69.5;
const VIEWPORT_CENTER_X = 750;
const VIEWPORT_CENTER_Y = 475;

/**
 * Attach console, pageerror, and failed network listeners to fail tests on runtime regressions.
 *
 * @param page - Playwright page under test.
 * @returns Mutable error arrays populated throughout the test lifecycle.
 */
function attachErrorWatchers(page: Page): PageErrorCollector {
  const collector: PageErrorCollector = {
    consoleErrors: [],
    pageErrors: [],
    networkErrors: [],
  };

  page.on("console", (message) => {
    if (message.type() === "error") {
      collector.consoleErrors.push(message.text());
    }
  });

  page.on("pageerror", (error) => {
    collector.pageErrors.push(error.message);
  });

  page.on("requestfailed", (request) => {
    const failureText = request.failure()?.errorText ?? "request failed";
    if (failureText === "net::ERR_ABORTED") {
      return;
    }
    collector.networkErrors.push(`${request.method()} ${request.url()} -> ${failureText}`);
  });

  page.on("response", (response) => {
    if (response.status() >= 400) {
      collector.networkErrors.push(`${response.status()} ${response.url()}`);
    }
  });

  return collector;
}

/**
 * Assert that zero console, uncaught page, or HTTP/network errors were recorded.
 *
 * @param collector - Error arrays collected by {@link attachErrorWatchers}.
 */
function expectNoErrors(collector: PageErrorCollector): void {
  expect(collector.consoleErrors, "console errors").toEqual([]);
  expect(collector.pageErrors, "uncaught page errors").toEqual([]);
  expect(collector.networkErrors, "network/HTTP errors").toEqual([]);
}

/**
 * Read the current `window.__wowmapStats()` snapshot from the browser page.
 *
 * @param page - Playwright page under test.
 * @returns Stats snapshot or `null` if `__wowmapStats` is not yet registered.
 */
async function readStats(page: Page): Promise<WowMapStats | null> {
  return page.evaluate(() => {
    return typeof window.__wowmapStats === "function" ? window.__wowmapStats() : null;
  });
}

/**
 * Wait until the map canvas is visible, `window.__wowmapStats()` returns foliage stats,
 * and the initial 3D buildings loader banner finishes.
 *
 * @param page - Playwright page under test.
 */
async function waitForMapReady(page: Page): Promise<void> {
  const canvas = page.locator("canvas.maplibregl-canvas");
  await expect(canvas).toBeVisible({ timeout: 30_000 });

  await expect
    .poll(
      async () => {
        const stats = await readStats(page);
        return stats?.foliage !== null && stats?.foliage !== undefined;
      },
      { timeout: 30_000, message: "Expected window.__wowmapStats().foliage to become available" },
    )
    .toBe(true);

  const loader = page.locator(".buildings-loader");
  if (await loader.isVisible().catch(() => false)) {
    await expect(loader).toBeHidden({ timeout: 60_000 });
  }
}

/**
 * Toggle the Contact shadows option in the Options popover to match `enabled`.
 *
 * @param page - Playwright page under test.
 * @param enabled - Desired contact shadows state.
 */
async function setContactShadows(page: Page, enabled: boolean): Promise<void> {
  const optionsBtn = page.getByRole("button", { name: /Map options|Options|Opciones/i }).first();
  await optionsBtn.click();

  const shadowsToggle = page.getByRole("menuitemcheckbox", { name: /contact shadows|sombras de contacto/i });
  await expect(shadowsToggle).toBeVisible();
  const isChecked = (await shadowsToggle.getAttribute("aria-checked")) === "true";
  if (isChecked !== enabled) {
    await shadowsToggle.click();
  }

  await page.keyboard.press("Escape");
}

/**
 * Read the current world `[x, y]` coordinates shown by the grid cursor badge when hovering the map centre.
 *
 * @param page - Playwright page under test.
 * @returns Parsed `[worldX, worldY]` or `null` if the badge is not currently visible.
 */
async function readGridCursorWorldPos(page: Page): Promise<readonly [number, number] | null> {
  await page.mouse.move(VIEWPORT_CENTER_X - 2, VIEWPORT_CENTER_Y);
  await page.mouse.move(VIEWPORT_CENTER_X, VIEWPORT_CENTER_Y);
  const badge = page.locator(".grid-cursor-badge");
  if (!(await badge.isVisible().catch(() => false))) {
    return null;
  }
  const text = (await badge.innerText()).trim();
  const match = /X:\s*([-+]?\d+(?:\.\d+)?)\s*·\s*Y:\s*([-+]?\d+(?:\.\d+)?)/.exec(text);
  if (!match) {
    return null;
  }
  return [Number(match[1]), Number(match[2])];
}

/**
 * Click MapLibre's Zoom In control button a given number of times, waiting briefly between clicks.
 *
 * @param page - Playwright page under test.
 * @param steps - Number of `+1` zoom steps to trigger.
 */
async function zoomInSteps(page: Page, steps: number): Promise<void> {
  const zoomInBtn = page.getByRole("button", { name: /Zoom in|Acercar/i });
  await expect(zoomInBtn).toBeVisible();
  for (let i = 0; i < steps; i += 1) {
    if (await zoomInBtn.isDisabled()) {
      break;
    }
    // Use force: true so Playwright never times out if MapLibre disables the button at maxZoom mid-click.
    await zoomInBtn.click({ force: true });
    await page.waitForTimeout(350);
  }
}

/**
 * Pan the camera with WASD keys in small increments until the viewport centre sits in Elwynn Forest.
 *
 * @param page - Playwright page under test.
 */
async function steerToElwynnWithWasd(page: Page): Promise<void> {
  const gridBtn = page.getByRole("button", { name: /coordinate grid|Grid|Grilla/i }).first();
  const wasPressed = (await gridBtn.getAttribute("aria-pressed")) === "true";
  if (!wasPressed) {
    await gridBtn.click();
  }

  try {
    for (let step = 0; step < 30; step += 1) {
      const pos = await readGridCursorWorldPos(page);
      if (pos === null) {
        await page.waitForTimeout(150);
        continue;
      }
      const dx = ELWYNN_TARGET_X - pos[0];
      const dy = ELWYNN_TARGET_Y - pos[1];
      if (Math.abs(dx) <= 0.4 && Math.abs(dy) <= 0.4) {
        break;
      }

      const keyX = dx > 0.25 ? "KeyD" : dx < -0.25 ? "KeyA" : null;
      const keyY = dy > 0.25 ? "KeyS" : dy < -0.25 ? "KeyW" : null;
      const holdMs = Math.min(450, Math.max(70, Math.round(Math.max(Math.abs(dx), Math.abs(dy)) * 120)));

      if (keyX !== null) {
        await page.keyboard.down(keyX);
      }
      if (keyY !== null) {
        await page.keyboard.down(keyY);
      }
      await page.waitForTimeout(holdMs);
      if (keyX !== null) {
        await page.keyboard.up(keyX);
      }
      if (keyY !== null) {
        await page.keyboard.up(keyY);
      }
      await page.waitForTimeout(80);
    }
  } finally {
    if (!wasPressed) {
      await gridBtn.click();
    }
  }
}

/**
 * Navigate from the initial world view to Elwynn Forest (`wx ≈ 89.0, wy ≈ 69.5`) at a zoom level
 * where both foliage impostors and near 3D meshes render.
 *
 * @param page - Playwright page under test.
 */
async function navigateToElwynnForest(page: Page): Promise<void> {
  const ekBtn = page.getByRole("button", { name: /Eastern Kingdoms|Reinos del Este/i });
  await ekBtn.click();
  await page.waitForTimeout(1400);

  // Zoom in two levels so WASD panning crosses ADTs at comfortable speed, then steer onto Elwynn Forest.
  await zoomInSteps(page, 2);
  await steerToElwynnWithWasd(page);

  // Zoom in further until both far impostors and near 3D tree meshes render in the viewport.
  await zoomInSteps(page, 4);
  const zoomInBtn = page.getByRole("button", { name: /Zoom in|Acercar/i });
  for (let i = 0; i < 6; i += 1) {
    const stats = await readStats(page);
    const foliage = stats?.foliage;
    if (
      foliage !== null &&
      foliage !== undefined &&
      foliage.pagesReady > 0 &&
      foliage.instancesDrawn > 0 &&
      foliage.meshesReady > 0 &&
      foliage.meshInstancesDrawn > 0
    ) {
      break;
    }
    if (!(await zoomInBtn.isDisabled())) {
      await zoomInSteps(page, 1);
    }
    await page.waitForTimeout(800);
  }
}

/**
 * Capture a viewport screenshot and attach it to the Playwright test report.
 *
 * @param page - Playwright page under test.
 * @param testInfo - Playwright test metadata used to attach the PNG artifact.
 * @param name - Attachment name without extension.
 */
async function attachScreenshot(page: Page, testInfo: TestInfo, name: string): Promise<void> {
  const screenshot = await page.screenshot({ fullPage: false });
  await testInfo.attach(name, { body: screenshot, contentType: "image/png" });
}

test.describe("WoW Map foliage rendering", () => {
  test("loads map cleanly without errors and finishes buildings preload", async ({ page }) => {
    const errors = attachErrorWatchers(page);

    await page.goto("/");
    await waitForMapReady(page);

    const canvasBox = await page.locator("canvas.maplibregl-canvas").boundingBox();
    expect(canvasBox).not.toBeNull();
    expect(canvasBox?.width ?? 0).toBeGreaterThan(800);
    expect(canvasBox?.height ?? 0).toBeGreaterThan(500);

    const stats = await readStats(page);
    expect(stats?.foliage).not.toBeNull();
    expect(stats?.foliage?.tilesTotal ?? 0).toBe(0);

    expectNoErrors(errors);
  });

  test("renders Elwynn Forest foliage impostors and near meshes in 2D with shadows off by default", async ({
    page,
  }, testInfo) => {
    test.setTimeout(120_000);
    const errors = attachErrorWatchers(page);

    await page.goto("/");
    await waitForMapReady(page);

    const modeBtn = page.getByRole("button", { name: /Toggle 2D \/ 2\.5D|Alternar vista 2D/i });
    expect(await modeBtn.getAttribute("aria-pressed")).toBe("false");

    await navigateToElwynnForest(page);

    await expect
      .poll(
        async () => {
          const foliage = (await readStats(page))?.foliage;
          if (!foliage) {
            return false;
          }
          return (
            foliage.pagesReady > 0 &&
            foliage.instancesDrawn > 0 &&
            foliage.meshesReady > 0 &&
            foliage.meshInstancesDrawn > 0
          );
        },
        { timeout: 60_000, message: "Expected 2D Elwynn foliage impostors and meshes to draw" },
      )
      .toBe(true);

    const finalStats = (await readStats(page))?.foliage;
    expect(finalStats).not.toBeNull();
    expect(finalStats!.pagesReady).toBeGreaterThan(0);
    expect(finalStats!.instancesDrawn).toBeGreaterThan(0);
    expect(finalStats!.meshesReady).toBeGreaterThan(0);
    expect(finalStats!.meshInstancesDrawn).toBeGreaterThan(0);
    expect(finalStats!.shadowDrawCalls).toBeGreaterThan(0);

    await attachScreenshot(page, testInfo, "elwynn-2d-foliage");
    expectNoErrors(errors);
  });

  test("renders Elwynn Forest foliage with contact shadows in 2.5D (pitch > 40) when enabled", async ({
    page,
  }, testInfo) => {
    test.setTimeout(120_000);
    const errors = attachErrorWatchers(page);

    await page.goto("/");
    await waitForMapReady(page);
    await setContactShadows(page, true);
    await navigateToElwynnForest(page);

    const modeBtn = page.getByRole("button", { name: /Toggle 2D \/ 2\.5D|Alternar vista 2D/i });
    await modeBtn.click();
    await expect(modeBtn).toHaveAttribute("aria-pressed", "true");

    // 2.5D mode eases pitch to DEFAULT_3D_PITCH_DEG (52° > 40°). Wait for the transition and tile settle.
    await page.waitForTimeout(1000);

    await expect
      .poll(
        async () => {
          const foliage = (await readStats(page))?.foliage;
          if (!foliage) {
            return false;
          }
          return (
            foliage.pagesReady > 0 &&
            foliage.instancesDrawn > 0 &&
            foliage.meshInstancesDrawn > 0 &&
            foliage.shadowDrawCalls > 0
          );
        },
        { timeout: 60_000, message: "Expected 2.5D Elwynn foliage impostors, meshes, and shadows to draw" },
      )
      .toBe(true);

    const finalStats = (await readStats(page))?.foliage;
    expect(finalStats).not.toBeNull();
    expect(finalStats!.instancesDrawn).toBeGreaterThan(0);
    expect(finalStats!.meshInstancesDrawn).toBeGreaterThan(0);
    expect(finalStats!.shadowDrawCalls).toBeGreaterThan(0);

    await attachScreenshot(page, testInfo, "elwynn-3d-shadows");
    expectNoErrors(errors);
  });

  test("defers 3D buildings and foliage requests on zoomed-out initial load and settles loading bar", async ({
    page,
  }) => {
    const errors = attachErrorWatchers(page);
    const deferredRequests: string[] = [];
    page.on("request", (req) => {
      const url = req.url();
      if (url.includes("/tiles/3d/") || url.includes("/tiles/foliage/")) {
        deferredRequests.push(url);
      }
    });

    await page.goto("/");
    await expect(page.locator("canvas.maplibregl-canvas")).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(2_000);

    const nonLod0Requests = deferredRequests.filter(
      (u) => !u.includes("/tiles/3d/index.json") && !u.includes("/tiles/3d/world_lod0.wmb"),
    );
    expect(nonLod0Requests).toEqual([]);
    await expect(page.locator(".loading-bar-root")).toBeAttached();
    expectNoErrors(errors);
  });

  test("renders Elwynn Forest foliage without pure-white mipmap artifacts and settles loading bar", async ({
    page,
  }, testInfo) => {
    test.setTimeout(120_000);
    const errors = attachErrorWatchers(page);

    await page.goto("/");
    await waitForMapReady(page);
    await navigateToElwynnForest(page);

    await expect
      .poll(
        async () => {
          const foliage = (await readStats(page))?.foliage;
          return foliage !== null && foliage !== undefined && foliage.pagesReady > 0 && foliage.instancesDrawn > 0;
        },
        { timeout: 60_000, message: "Expected Elwynn foliage impostors to draw" },
      )
      .toBe(true);

    await expect(page.locator(".loading-bar-root")).toBeAttached();

    const pngBuffer = await page.locator("canvas.maplibregl-canvas").screenshot();
    const whiteRatio = await page.evaluate(async (base64Png) => {
      const res = await fetch(`data:image/png;base64,${base64Png}`);
      const blob = await res.blob();
      const bitmap = await createImageBitmap(blob);
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext("2d");
      if (!ctx) return 1;
      ctx.drawImage(bitmap, 0, 0);
      const x0 = Math.floor(bitmap.width * 0.25);
      const y0 = Math.floor(bitmap.height * 0.25);
      const w = Math.floor(bitmap.width * 0.5);
      const h = Math.floor(bitmap.height * 0.5);
      const data = ctx.getImageData(x0, y0, w, h).data;
      let white = 0;
      const total = w * h;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i]! > 245 && data[i + 1]! > 245 && data[i + 2]! > 245) {
          white += 1;
        }
      }
      return white / total;
    }, pngBuffer.toString("base64"));

    expect(whiteRatio).toBeLessThan(0.01);
    await attachScreenshot(page, testInfo, "elwynn-no-white-trees");
    expectNoErrors(errors);
  });

  test("loads only in-view continent assets when navigating across multiple points", async ({ page }) => {
    test.setTimeout(120_000);
    const errors = attachErrorWatchers(page);
    const tileRequests: string[] = [];

    page.on("request", (req) => {
      const url = req.url();
      if (url.includes("/tiles/3d/") || url.includes("/tiles/foliage/")) {
        tileRequests.push(url);
      }
    });

    await page.goto("/");
    await waitForMapReady(page);
    await page.waitForTimeout(1_000);
    const nonLod0Initial = tileRequests.filter(
      (u) => !u.includes("/tiles/3d/index.json") && !u.includes("/tiles/3d/world_lod0.wmb"),
    );
    expect(nonLod0Initial).toEqual([]);

    // 1. Eastern Kingdoms (map 0)
    tileRequests.length = 0;
    await page.getByRole("button", { name: /Eastern Kingdoms|Reinos del Este/i }).click();
    await page.waitForTimeout(1_400);
    await zoomInSteps(page, 4);
    await page.waitForTimeout(1_500);

    const ekOtherMapTiles = tileRequests.filter((u) => /\/tiles\/(?:3d|foliage)\/(?:1|2991)\//.test(u));
    expect(ekOtherMapTiles, "Eastern Kingdoms should not fetch Kalimdor or Zephras tiles").toEqual([]);
    const ekPages = new Set(tileRequests.filter((u) => /\/tiles\/foliage\/pages\//.test(u)));
    expect(ekPages.size).toBeLessThanOrEqual(12);

    // 2. Kalimdor (map 1)
    tileRequests.length = 0;
    await page.getByRole("button", { name: /Kalimdor/i }).click();
    await page.waitForTimeout(1_400);
    await zoomInSteps(page, 2);
    await page.waitForTimeout(1_500);

    const kalimdorOtherMapTiles = tileRequests.filter((u) => /\/tiles\/(?:3d|foliage)\/(?:0|2991)\//.test(u));
    expect(kalimdorOtherMapTiles, "Kalimdor should not fetch Eastern Kingdoms or Zephras tiles").toEqual([]);

    // 3. Zephras Isle (map 2991)
    tileRequests.length = 0;
    await page.getByRole("button", { name: /Zephras Isle|Isla Zephras/i }).click();
    await page.waitForTimeout(1_400);
    await zoomInSteps(page, 2);
    await page.waitForTimeout(1_500);

    const zephrasOtherMapTiles = tileRequests.filter((u) => /\/tiles\/(?:3d|foliage)\/(?:0|1)\//.test(u));
    expect(zephrasOtherMapTiles, "Zephras Isle should not fetch Eastern Kingdoms or Kalimdor tiles").toEqual([]);

    expectNoErrors(errors);
  });
});
