import { trace } from "@opentelemetry/api";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRouterClient, type RouterRouteRequest } from "../src/clients/router.client.js";

const REQUEST: RouterRouteRequest = {
  version: 1,
  requestId: "req-1",
  stops: [
    { mapId: 9001, x: 1, y: 2, z: null },
    { mapId: 9001, x: 3, y: 4, z: null },
  ],
  options: { variants: ["fastest"], avoidSteep: false, useHearthstone: true, densifyYd: 4 },
  profile: {
    faction: "horde",
    level: 10,
    movementMode: "walk",
    speedBonusPct: 0,
    lockedTaxiNodeIds: [],
    hearthstone: { enabled: false, npcId: null, bind: null },
    enemyHubWarnings: true,
  },
};

describe("router client traceparent inside an active span", () => {
  // A processor that drops every span, so the SDK registers its tracer provider and exports nothing.
  const dropSpans = {
    onStart: () => undefined,
    onEnd: () => undefined,
    forceFlush: () => Promise.resolve(),
    shutdown: () => Promise.resolve(),
  };
  const sdk = new NodeSDK({ spanProcessors: [dropSpans] });

  beforeAll(() => {
    sdk.start();
  });

  afterAll(async () => {
    await sdk.shutdown();
  });

  it("forwards the trace id of the active span", async () => {
    const sent: string[] = [];
    const fake = ((_input: string | URL, init?: RequestInit) => {
      sent.push(new Headers(init?.headers).get("traceparent") ?? "");
      return Promise.resolve(new Response("{}", { status: 200 }));
    }) as typeof fetch;
    const client = createRouterClient({ baseUrl: "http://router.example.test", fetch: fake });
    let traceId = "";
    await trace.getTracer("test").startActiveSpan("route", async (span) => {
      traceId = span.spanContext().traceId;
      await client.route(REQUEST);
      span.end();
    });
    expect(traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(sent[0]).toContain(`-${traceId}-`);
  });
});
