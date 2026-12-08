/**
 * Local development endpoints shown under "Development" in the Options menu, in every build.
 *
 * The app is local-only and bound to the loopback interface, so the links are always shown: they point at the
 * Docker-served bundle (3100), the Vite dev server (5173), the log viewer (5175) and the API (3102). The ports match
 * `docs/urls.md`; only the host changes when the app is opened from another machine on the LAN.
 */

/** i18n keys used by the dev menu labels. */
export type DevLabelKey =
  | "dev.app"
  | "dev.dev"
  | "dev.logs"
  | "dev.api"
  | "dev.annotations"
  | "dev.spike"
  | "dev.foliage"
  | "dev.buildings";

/** One row of the dev menu. */
export interface DevUrlEntry {
  /** Stable identifier, also used as a test key. */
  readonly id: "app" | "dev" | "logs" | "api" | "annotations" | "spike" | "foliage" | "buildings";
  /** i18n key of the label. */
  readonly labelKey: DevLabelKey;
  /** TCP port on the host. */
  readonly port: number;
  /** Site path, including any query string. */
  readonly path: string;
  /** Absolute URL built from the host and port. */
  readonly url: string;
}

/** Static description of a dev menu row, before the host is applied. */
interface DevEndpoint {
  /** Stable identifier of the row. */
  readonly id: DevUrlEntry["id"];
  /** i18n key of the label. */
  readonly labelKey: DevLabelKey;
  /** TCP port on the host. */
  readonly port: number;
  /** Site path, including any query string. */
  readonly path: string;
}

/**
 * The dev menu rows in display order. Every browsable URL of `docs/urls.md` is listed here, except the templated
 * world tile URL (`/tiles/world/{z}/{x}/{y}.webp`), which is not a page a person opens.
 */
const DEV_ENDPOINTS: readonly DevEndpoint[] = [
  { id: "app", labelKey: "dev.app", port: 3100, path: "/" },
  { id: "dev", labelKey: "dev.dev", port: 5173, path: "/" },
  { id: "logs", labelKey: "dev.logs", port: 5175, path: "/" },
  { id: "api", labelKey: "dev.api", port: 3102, path: "/api/health" },
  { id: "annotations", labelKey: "dev.annotations", port: 3102, path: "/api/annotations?status=open" },
  { id: "spike", labelKey: "dev.spike", port: 5173, path: "/spike/impostor.html" },
  { id: "foliage", labelKey: "dev.foliage", port: 3100, path: "/tiles/foliage/index.json" },
  { id: "buildings", labelKey: "dev.buildings", port: 3100, path: "/tiles/3d/index.json" },
];

/**
 * Build an absolute local URL.
 *
 * @param hostname - Host serving the app (normally `127.0.0.1`).
 * @param port - TCP port.
 * @param path - Path beginning with `/`, optionally with a query string.
 * @returns `http://<hostname>:<port><path>`.
 */
export function devUrl(hostname: string, port: number, path = "/"): string {
  return `http://${hostname}:${port}${path}`;
}

/**
 * The local development endpoints, in menu order.
 *
 * @param hostname - Host serving the app (normally `127.0.0.1`).
 * @returns Entries with absolute URLs and i18n label keys.
 */
export function devUrlEntries(hostname: string): readonly DevUrlEntry[] {
  return DEV_ENDPOINTS.map((endpoint) => ({
    ...endpoint,
    url: devUrl(hostname, endpoint.port, endpoint.path),
  }));
}
