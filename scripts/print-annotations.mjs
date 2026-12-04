/**
 * Fetch and print open review annotations from the local wow-map API.
 *
 * Designed to be run via `mise run annotations` across Windows PowerShell and POSIX shells.
 */

const DEFAULT_API_URL = "http://127.0.0.1:3102";

/**
 * Normalize the base API URL by removing trailing slashes.
 *
 * @param rawUrl - Raw `API_URL` environment value or fallback URL.
 * @returns Normalized base URL without trailing slashes.
 */
function normalizeApiUrl(rawUrl) {
  return rawUrl.trim().replace(/\/+$/, "");
}

/**
 * Resolve a snapshot path or URL against the API base URL.
 *
 * @param apiUrl - Normalized API base URL.
 * @param snapshotUrl - Relative path or absolute URL from the annotation DTO, or `null`.
 * @returns Full URL string, or `"(none)"` when no snapshot is attached.
 */
function formatSnapshotUrl(apiUrl, snapshotUrl) {
  if (!snapshotUrl) {
    return "(none)";
  }
  if (/^https?:\/\//i.test(snapshotUrl)) {
    return snapshotUrl;
  }
  const normalizedPath = snapshotUrl.startsWith("/") ? snapshotUrl : `/${snapshotUrl}`;
  return `${apiUrl}${normalizedPath}`;
}

/**
 * Format `underneath.maps` entries including their ADT coordinates.
 *
 * @param maps - Array of underneath map entries from `annotation.underneath.maps`.
 * @returns Human- and agent-readable summary string.
 */
function formatUnderneathMaps(maps) {
  if (!Array.isArray(maps) || maps.length === 0) {
    return "(none)";
  }
  return maps
    .map((entry) => {
      const adts = Array.isArray(entry.adts) && entry.adts.length > 0 ? entry.adts.join(", ") : "(none)";
      return `${entry.internalName} (#${entry.id}) [ADTs: ${adts}]`;
    })
    .join("; ");
}

/**
 * Format `underneath.chunks` entries as `adt@(cx,cy)`.
 *
 * @param chunks - Array of underneath chunk entries from `annotation.underneath.chunks`.
 * @returns Human- and agent-readable summary string.
 */
function formatUnderneathChunks(chunks) {
  if (!Array.isArray(chunks) || chunks.length === 0) {
    return "(none)";
  }
  return chunks.map((chunk) => `${chunk.adt}@(${chunk.cx},${chunk.cy})`).join(", ");
}

/**
 * Format `underneath.z8Tiles` entries.
 *
 * @param z8Tiles - Array of `z8` tile identifiers.
 * @returns Comma-separated tile list, or `"(none)"` when empty.
 */
function formatZ8Tiles(z8Tiles) {
  if (!Array.isArray(z8Tiles) || z8Tiles.length === 0) {
    return "(none)";
  }
  return z8Tiles.join(", ");
}

/**
 * Format a single annotation DTO into a multi-line block for terminal output.
 *
 * @param annotation - Annotation DTO returned by `GET /api/annotations`.
 * @param apiUrl - Normalized API base URL used to resolve relative snapshot URLs.
 * @returns Formatted multi-line string describing the annotation.
 */
function formatAnnotation(annotation, apiUrl) {
  const kindLabel = annotation.kind ?? "untyped";
  const underneath = annotation.underneath ?? {};
  const replies = Array.isArray(annotation.replies) ? annotation.replies : [];

  const lines = [
    `#${annotation.id} [${kindLabel} | ${annotation.toolType} | ${annotation.status}] (${annotation.createdAt})`,
    `  Body: ${annotation.body}`,
    `  Maps / ADTs: ${formatUnderneathMaps(underneath.maps)}`,
    `  Chunks: ${formatUnderneathChunks(underneath.chunks)}`,
    `  z8Tiles: ${formatZ8Tiles(underneath.z8Tiles)}`,
    `  Snapshot: ${formatSnapshotUrl(apiUrl, annotation.snapshotUrl)}`,
  ];

  if (replies.length === 0) {
    lines.push("  Replies: (none)");
    return lines.join("\n");
  }

  lines.push(`  Replies (${replies.length}):`);
  for (const reply of replies) {
    lines.push(`    - [${reply.createdAt}] ${reply.author}: ${reply.body}`);
  }
  return lines.join("\n");
}

/**
 * Query open annotations from the API and print them to stdout.
 *
 * @returns Resolves once output has been printed.
 * @throws Error only if an unexpected formatting error occurs after response parsing.
 */
async function main() {
  const apiUrl = normalizeApiUrl(process.env.API_URL || DEFAULT_API_URL);
  const endpoint = `${apiUrl}/api/annotations?status=open`;

  let response;
  try {
    response = await fetch(endpoint, {
      headers: { Accept: "application/json" },
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.log(`Annotations API is unreachable at ${endpoint} (${reason}).`);
    console.log('Start the stack with "mise run up" or override API_URL to query another host.');
    return;
  }

  if (!response.ok) {
    const errorBody = await response.text().catch((readError) => `failed to read body: ${String(readError)}`);
    console.error(`Failed to fetch open annotations from ${endpoint}: HTTP ${response.status} ${response.statusText}`);
    if (errorBody) {
      console.error(errorBody);
    }
    process.exitCode = 1;
    return;
  }

  let payload;
  try {
    payload = await response.json();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`Invalid JSON returned by ${endpoint}: ${reason}`);
    process.exitCode = 1;
    return;
  }

  const annotations = Array.isArray(payload?.annotations) ? payload.annotations : [];
  if (annotations.length === 0) {
    console.log(`No open review annotations at ${apiUrl}.`);
    return;
  }

  console.log(`Open review annotations (${annotations.length}) from ${apiUrl}:\n`);
  console.log(annotations.map((annotation) => formatAnnotation(annotation, apiUrl)).join("\n\n"));
}

await main();
