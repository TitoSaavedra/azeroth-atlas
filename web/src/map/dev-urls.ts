/**
 * Local development endpoints shown in the Options menu while the app runs on Vite.
 *
 * The ports match `docs/urls.md`; only the host changes when the app is opened from another machine on the LAN.
 */

/** i18n keys used by the dev menu labels. */
export type DevLabelKey = "dev.app" | "dev.dev" | "dev.logs" | "dev.api" | "dev.spike" | "dev.foliage";

/** One row of the dev menu. */
export interface DevUrlEntry {
  /** Stable identifier, also used as a test key. */
  readonly id: "app" | "dev" | "logs" | "api" | "spike" | "foliage";
  /** i18n key of the label. */
  readonly labelKey: DevLabelKey;
  /** TCP port on the host. */
  readonly port: number;
  /** Site path. */
  readonly path: string;
  /** Absolute URL built from the host and port. */
  readonly url: string;
}

/**
 * Build an absolute local URL.
 *
 * @param hostname - Host serving the app (normally `127.0.0.1`).
 * @param port - TCP port.
 * @param path - Path beginning with `/`.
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
  return [
    { id: "app", labelKey: "dev.app", port: 3100, path: "/", url: devUrl(hostname, 3100) },
    { id: "dev", labelKey: "dev.dev", port: 5173, path: "/", url: devUrl(hostname, 5173) },
    { id: "logs", labelKey: "dev.logs", port: 5175, path: "/", url: devUrl(hostname, 5175) },
    { id: "api", labelKey: "dev.api", port: 3102, path: "/api/health", url: devUrl(hostname, 3102, "/api/health") },
    {
      id: "spike",
      labelKey: "dev.spike",
      port: 5173,
      path: "/spike/impostor.html",
      url: devUrl(hostname, 5173, "/spike/impostor.html"),
    },
    {
      id: "foliage",
      labelKey: "dev.foliage",
      port: 3100,
      path: "/tiles/foliage/index.json",
      url: devUrl(hostname, 3100, "/tiles/foliage/index.json"),
    },
  ];
}
