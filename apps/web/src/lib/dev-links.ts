/** i18n keys of the development links shown in the Options panel. */
export type DevLinkKey =
  | "dev.links.app"
  | "dev.links.vite"
  | "dev.links.logs"
  | "dev.links.api"
  | "dev.links.foliage"
  | "dev.links.buildings";

/** One development link. */
export interface DevLink {
  /** Stable identifier, also used as the Svelte `each` key. */
  readonly id: string;
  /** i18n key of the label. */
  readonly labelKey: DevLinkKey;
  /** Absolute URL built from the host and the port. */
  readonly url: string;
}

/** A link before the host is applied. */
interface DevEndpoint {
  /** Stable identifier. */
  readonly id: string;
  /** i18n key of the label. */
  readonly labelKey: DevLinkKey;
  /** TCP port on the host. */
  readonly port: number;
  /** Path, including any query string. */
  readonly path: string;
}

/**
 * The development endpoints in menu order. The ports match `docs/urls.md`. The links are shown in every build, because
 * the app runs on the loopback interface.
 */
const DEV_ENDPOINTS: readonly DevEndpoint[] = [
  { id: "app", labelKey: "dev.links.app", port: 3100, path: "/" },
  { id: "vite", labelKey: "dev.links.vite", port: 5173, path: "/" },
  { id: "logs", labelKey: "dev.links.logs", port: 5175, path: "/" },
  { id: "api", labelKey: "dev.links.api", port: 3102, path: "/api/health" },
  { id: "foliage", labelKey: "dev.links.foliage", port: 3100, path: "/tiles/foliage/index.json" },
  { id: "buildings", labelKey: "dev.links.buildings", port: 3100, path: "/tiles/3d/index.json" },
];

/**
 * Build the absolute URL of a local endpoint.
 *
 * @param hostname - Host that serves the app (normally `127.0.0.1`, or the LAN name of the machine).
 * @param port - TCP port of the service.
 * @param path - Path that starts with `/`, optionally with a query string.
 * @returns `http://<hostname>:<port><path>`.
 */
export function devUrl(hostname: string, port: number, path: string): string {
  return `http://${hostname}:${port}${path}`;
}

/**
 * The development links for the given host, in menu order.
 *
 * @param hostname - Host that serves the app.
 * @returns One entry per endpoint, with its absolute URL.
 */
export function devLinks(hostname: string): readonly DevLink[] {
  return DEV_ENDPOINTS.map((endpoint) => ({
    id: endpoint.id,
    labelKey: endpoint.labelKey,
    url: devUrl(hostname, endpoint.port, endpoint.path),
  }));
}
