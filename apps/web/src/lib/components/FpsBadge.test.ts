import { render } from "svelte/server";
import { describe, expect, it } from "vitest";
import FpsBadge from "./FpsBadge.svelte";

describe("FpsBadge counters", () => {
  it("renders each counter as a data attribute on its root element", () => {
    const { body } = render(FpsBadge, { props: { fps: 60, counters: { "route.legs": 9 } } });
    const rootTag = body.match(/<div[^>]*>/)?.[0] ?? "";
    expect(rootTag).toContain('data-route.legs="9"');
  });

  it("renders every counter with its own name and value", () => {
    const { body } = render(FpsBadge, { props: { fps: 60, counters: { "route.legs": 9, "walk.cells": 4 } } });
    const rootTag = body.match(/<div[^>]*>/)?.[0] ?? "";
    expect(rootTag).toContain('data-route.legs="9"');
    expect(rootTag).toContain('data-walk.cells="4"');
  });

  it("adds no data attribute when there are no counters", () => {
    const { body } = render(FpsBadge, { props: { fps: 60, counters: {} } });
    const rootTag = body.match(/<div[^>]*>/)?.[0] ?? "";
    expect(rootTag).not.toContain("data-");
  });
});
