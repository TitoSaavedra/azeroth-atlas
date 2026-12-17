import { render } from "svelte/server";
import { afterEach, describe, expect, it } from "vitest";
import type { SearchResultDto } from "@wowmap/api-client";
import InspectCard from "../components/InspectCard.svelte";
import SearchPanel from "../components/SearchPanel.svelte";
import { i18n, t } from "../i18n/i18n.svelte";
import type { InspectedTarget } from "../state/map-state.svelte";

/** Synthetic pin target for InspectCard render tests. */
const PIN_TARGET: Extract<InspectedTarget, { readonly kind: "pin" }> = {
  kind: "pin",
  layer: "services",
  label: "Test Innkeeper",
  sublabel: "Innkeeper",
  worldX: 100,
  worldY: 200,
};

/** Synthetic search result for SearchPanel render tests. */
const SEARCH_RESULT: SearchResultDto = {
  id: 1,
  layer: "services",
  mapId: 9001,
  label: "Test Flight Master",
  sublabel: "Flight Master",
  faction: "alliance",
  lng: 0,
  lat: 0,
  score: 1,
};

afterEach(() => {
  i18n.locale = "es";
});

describe("route stop limit on Add to route actions", () => {
  it("renders InspectCard Add to route enabled below 8 stops and disabled with route.stops.limit at 8", () => {
    i18n.locale = "en";
    const enabled = render(InspectCard, {
      props: {
        target: PIN_TARGET,
        onClose: () => {},
        onAddToRoute: () => {},
        routeStopsFull: false,
      },
    });
    expect(enabled.body).toContain(t("inspect.addToRoute"));
    expect(enabled.body).not.toContain(t("route.stops.limit"));
    expect(enabled.body).not.toMatch(/<button[^>]*\sdisabled=""[^>]*>(?:<!---->|\s)*Add to route/);

    const full = render(InspectCard, {
      props: {
        target: PIN_TARGET,
        onClose: () => {},
        onAddToRoute: () => {},
        routeStopsFull: true,
      },
    });
    expect(full.body).toContain(t("route.stops.limit"));
    expect(full.body).toMatch(/<button[^>]*\sdisabled=""[^>]*>(?:<!---->|\s)*At most 8 stops\./);
  });

  it("renders SearchPanel Add to route enabled below 8 stops and disabled with route.stops.limit at 8", () => {
    i18n.locale = "en";
    const enabled = render(SearchPanel, {
      props: {
        open: true,
        onOpenChange: () => {},
        onSelectResult: () => {},
        onAddToRoute: () => {},
        routeStopsFull: false,
        initialResults: [SEARCH_RESULT],
      },
    });
    expect(enabled.body).toContain(t("search.addToRoute"));
    expect(enabled.body).not.toContain(t("route.stops.limit"));
    expect(enabled.body).not.toMatch(/<button[^>]*\sdisabled=""[^>]*>(?:<!---->|\s)*Add to route/);

    const full = render(SearchPanel, {
      props: {
        open: true,
        onOpenChange: () => {},
        onSelectResult: () => {},
        onAddToRoute: () => {},
        routeStopsFull: true,
        initialResults: [SEARCH_RESULT],
      },
    });
    expect(full.body).toContain(t("route.stops.limit"));
    expect(full.body).toMatch(/<button[^>]*\sdisabled=""[^>]*>(?:<!---->|\s)*At most 8 stops\./);
  });
});
