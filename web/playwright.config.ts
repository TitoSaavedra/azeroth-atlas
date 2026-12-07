import { defineConfig } from "@playwright/test";

/**
 * Playwright E2E configuration targeting the live local wow-map stack at `http://127.0.0.1:3100`.
 * Uses the system-installed Microsoft Edge channel with D3D11 ANGLE WebGL2 flags so WebGL2 custom
 * layers (buildings, terrain, water, and foliage impostors/meshes) run on real GPU hardware.
 */
export default defineConfig({
  testDir: "./e2e",
  timeout: 90_000,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    baseURL: "http://127.0.0.1:3100",
    viewport: { width: 1500, height: 950 },
    channel: "msedge",
    headless: true,
    launchOptions: {
      args: [
        "--use-gl=angle",
        "--use-angle=d3d11",
        "--enable-webgl",
        "--ignore-gpu-blocklist",
      ],
    },
    trace: "retain-on-failure",
  },
});
