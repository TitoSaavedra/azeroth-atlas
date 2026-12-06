/** Import log viewer UI: polls the server, renders records and aggregates progress. */

import {
  formatBytes,
  formatDuration,
  levelAtLeast,
  makeMatcher,
  parseLine,
  ProgressTracker,
} from "./shared.mjs";

const MAX_RECORDS = 5000;
const POLL_MS = 700;

const fileSelect = document.querySelector("#file");
const pauseButton = document.querySelector("#pause");
const followInput = document.querySelector("#follow");
const levelSelect = document.querySelector("#level");
const searchInput = document.querySelector("#search");
const clearButton = document.querySelector("#clear");
const statusLabel = document.querySelector("#status");
const phaseLabel = document.querySelector("#phase-label");
const phaseBar = document.querySelector("#phase-bar");
const phaseMeta = document.querySelector("#phase-meta");
const runMeta = document.querySelector("#run-meta");
const counters = document.querySelector("#counters");
const stepsList = document.querySelector("#steps");
const summaryCard = document.querySelector("#summary-card");
const summaryPre = document.querySelector("#summary");
const logView = document.querySelector("#log");
const banner = document.querySelector("#banner");
const commandInput = document.querySelector("#command");

let currentFile = null;
let offset = 0;
let records = [];
let firstLine = 1;
let tracker = new ProgressTracker();
let query = "";
let matcher = makeMatcher("");
let paused = false;
let live = true;
let pollTimer = null;
let searchAbort = null;

/**
 * Fetch and decode JSON.
 *
 * @param {string} url - Endpoint.
 * @returns {Promise<any>} Parsed body.
 * @throws {Error} When the response is not OK.
 */
async function fetchJson(url) {
  const response = await fetch(url);
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `${response.status} ${response.statusText}`);
  }
  return response.json();
}

/** Refresh the file list. */
async function loadFiles() {
  try {
    const data = await fetchJson("/api/files");
    const previous = fileSelect.value;
    fileSelect.innerHTML = "";
    for (const file of data.files) {
      const option = document.createElement("option");
      option.value = file.name;
      option.textContent = `${file.name} · ${formatBytes(file.size)}`;
      fileSelect.append(option);
    }
    if (data.files.length === 0) {
      const option = document.createElement("option");
      option.value = "";
      option.textContent = `sin logs en ${data.dir}`;
      fileSelect.append(option);
      currentFile = null;
      return;
    }
    if (previous !== "" && data.files.some((file) => file.name === previous)) {
      fileSelect.value = previous;
    }
    if (currentFile === null) {
      currentFile = data.files[0].name;
      fileSelect.value = currentFile;
    }
  } catch (error) {
    setStatus(`error: ${error.message}`);
  }
}

/**
 * Select one log file and restart the tail.
 *
 * @param {string} name - File name.
 */
function selectFile(name) {
  if (name === "" || name === currentFile) {
    return;
  }
  currentFile = name;
  fileSelect.value = name;
  offset = 0;
  records = [];
  firstLine = 1;
  tracker = new ProgressTracker();
  live = true;
  banner.hidden = true;
  logView.textContent = "";
  void pollOnce().then(updateProgress);
}

/** Set the status text. */
function setStatus(text) {
  statusLabel.textContent = text;
}

/** Schedule the next poll. */
function schedule() {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(() => {
    void poll();
  }, POLL_MS);
}

/** Poll once. */
async function poll() {
  if (!paused && currentFile !== null && live) {
    try {
      await pollOnce();
      updateProgress();
    } catch (error) {
      setStatus(`error: ${error.message}`);
    }
  }
  schedule();
}

/** Read new bytes and append them. */
async function pollOnce() {
  if (currentFile === null) {
    return;
  }
  const url =
    offset > 0
      ? `/api/logs?file=${encodeURIComponent(currentFile)}&offset=${offset}`
      : `/api/logs?file=${encodeURIComponent(currentFile)}`;
  const data = await fetchJson(url);
  if (data.reset) {
    records = [];
    firstLine = 1;
    logView.textContent = "";
  }
  if (data.lines.length > 0) {
    appendLines(data.lines);
  }
  offset = data.offset;
  setStatus(`${records.length} líneas · ${formatBytes(data.size)}`);
}

/**
 * Parse and append raw lines.
 *
 * @param {string[]} lines - Lines without newline.
 */
function appendLines(lines) {
  const created = [];
  for (const raw of lines) {
    const record = parseLine(raw, firstLine + records.length);
    records.push(record);
    tracker.apply(record);
    if (passesFilter(record)) {
      created.push(record);
    }
  }
  const trimmed = records.length > MAX_RECORDS;
  if (trimmed) {
    const drop = records.length - MAX_RECORDS;
    records.splice(0, drop);
    firstLine += drop;
    renderAll();
  } else if (created.length > 0) {
    const fragment = document.createDocumentFragment();
    for (const record of created) {
      fragment.append(makeRow(record));
    }
    logView.append(fragment);
    if (followInput.checked) {
      logView.scrollTop = logView.scrollHeight;
    }
  }
}

/**
 * Tell whether a record passes the level and search filters.
 *
 * @param {ReturnType<typeof parseLine>} record - Record.
 * @returns {boolean} True when visible.
 */
function passesFilter(record) {
  return levelAtLeast(record.level, levelSelect.value) && matcher(record);
}

/**
 * Build one log row.
 *
 * @param {ReturnType<typeof parseLine>} record - Record.
 * @returns {HTMLElement} Row element.
 */
function makeRow(record) {
  const row = document.createElement("div");
  row.className = `row ${record.level ?? "info"}`;

  if (record.json === null) {
    const plain = document.createElement("span");
    plain.className = "plain";
    plain.append(...highlight(record.raw));
    row.append(plain);
    row.addEventListener("click", () => toggleDetail(row, record));
    return row;
  }

  const time = document.createElement("span");
  time.className = "time";
  time.textContent = record.time === null ? "" : new Date(record.time).toLocaleTimeString("es-CL", { hour12: false });
  row.append(time);

  const kind = document.createElement("span");
  kind.className = `kind ${record.level ?? "info"}`;
  kind.textContent = record.level ?? "";
  row.append(kind);

  const body = document.createElement("span");
  body.className = "event";
  body.append(...highlight(record.event));
  const fields = summarize(record.fields);
  if (fields !== "") {
    const extra = document.createElement("span");
    extra.className = "fields";
    extra.textContent = ` ${fields}`;
    body.append(extra);
  }
  row.append(body);
  row.addEventListener("click", () => toggleDetail(row, record));
  return row;
}

/**
 * Toggle the expanded JSON of one row.
 *
 * @param {HTMLElement} row - Row element.
 * @param {ReturnType<typeof parseLine>} record - Record shown by the row.
 */
function toggleDetail(row, record) {
  const detail = row.querySelector(".detail");
  if (detail !== null) {
    detail.remove();
    return;
  }
  const pre = document.createElement("div");
  pre.className = "detail";
  pre.textContent = JSON.stringify(record.json ?? record.raw, null, 2);
  row.append(pre);
}

/**
 * Compact the fields of a JSON record for the one-line view.
 *
 * @param {object} fields - Event fields.
 * @returns {string} `key=value` pairs, truncated.
 */
function summarize(fields) {
  const parts = [];
  for (const [key, value] of Object.entries(fields)) {
    if (key === "stack" || value === null || value === undefined || value === "") {
      continue;
    }
    const text = typeof value === "string" ? value : JSON.stringify(value);
    parts.push(`${key}=${text.length > 80 ? `${text.slice(0, 77)}...` : text}`);
  }
  const joined = parts.join(" ");
  return joined.length > 320 ? `${joined.slice(0, 317)}...` : joined;
}

/**
 * Wrap the matches of the current query in `<mark>`.
 *
 * @param {string} text - Text to render.
 * @returns {Node[]} Text and mark nodes.
 */
function highlight(text) {
  if (query.trim() === "" || text === "") {
    return [document.createTextNode(text)];
  }
  try {
    const expression = buildHighlightExpression(query);
    if (expression === null) {
      return [document.createTextNode(text)];
    }
    const nodes = [];
    let last = 0;
    for (const match of text.matchAll(expression)) {
      const index = match.index ?? 0;
      if (index > last) {
        nodes.push(document.createTextNode(text.slice(last, index)));
      }
      const mark = document.createElement("mark");
      mark.textContent = match[0];
      nodes.push(mark);
      last = index + match[0].length;
      if (match[0].length === 0) {
        break;
      }
    }
    if (last < text.length) {
      nodes.push(document.createTextNode(text.slice(last)));
    }
    return nodes.length > 0 ? nodes : [document.createTextNode(text)];
  } catch {
    return [document.createTextNode(text)];
  }
}

/**
 * Build a global regular expression for highlighting.
 *
 * @param {string} raw - Query typed by the user.
 * @returns {RegExp|null} Expression, or null when it cannot be built.
 */
function buildHighlightExpression(raw) {
  const trimmed = raw.trim();
  if (trimmed.length > 2 && trimmed.startsWith("/") && trimmed.lastIndexOf("/") > 0) {
    const end = trimmed.lastIndexOf("/");
    const body = trimmed.slice(1, end);
    const flags = `${trimmed.slice(end + 1).replace(/g/g, "")}g`;
    return new RegExp(body, flags);
  }
  return new RegExp(trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
}

/** Rebuild the log list from the in-memory records. */
function renderAll() {
  logView.textContent = "";
  const fragment = document.createDocumentFragment();
  for (const record of records) {
    if (passesFilter(record)) {
      fragment.append(makeRow(record));
    }
  }
  logView.append(fragment);
  if (followInput.checked) {
    logView.scrollTop = logView.scrollHeight;
  }
}

/** Update the progress panel. */
function updateProgress() {
  const snapshot = tracker.snapshot();
  if (snapshot.phase === null) {
    phaseLabel.textContent = "—";
    phaseBar.style.width = "0%";
    phaseMeta.textContent = "—";
  } else {
    const percent = snapshot.phase.percent ?? 0;
    phaseLabel.textContent = snapshot.phase.label;
    phaseBar.style.width = `${percent.toFixed(1)}%`;
    const kept = snapshot.phase.kept === null ? "" : ` · ${snapshot.phase.kept} válidas`;
    const rate =
      snapshot.phase.ratePerMinute === null
        ? ""
        : ` · ${Math.round(snapshot.phase.ratePerMinute)}/min`;
    phaseMeta.textContent = `${snapshot.phase.done}/${snapshot.phase.total} (${percent.toFixed(1)}%)${rate}${kept}`;
  }

  const maps = snapshot.mapIds === null ? "" : ` · mapas ${snapshot.mapIds.join(", ")}`;
  const state = snapshot.runFinishedMs === null ? "en curso" : "terminado";
  runMeta.textContent =
    `${snapshot.command ?? "import"}${maps} · ${state} · ${formatDuration(snapshot.elapsedMs)}` +
    (snapshot.pages.written > 0
      ? ` · páginas ${snapshot.pages.written}/${snapshot.pages.total ?? "?"} (${formatBytes(snapshot.pages.bytes)})`
      : "");

  counters.innerHTML = "";
  const chips = [
    ["líneas", String(snapshot.counts.lines)],
    ["warn", String(snapshot.counts.warnings), "warn"],
    ["error", String(snapshot.counts.errors), "error"],
  ];
  for (const [label, value, tone] of chips) {
    const chip = document.createElement("span");
    chip.textContent = `${label}: ${value}`;
    if (tone !== undefined) {
      chip.className = tone;
    }
    counters.append(chip);
  }

  stepsList.innerHTML = "";
  for (const step of snapshot.steps) {
    const item = document.createElement("li");
    item.className = step.status;
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = step.name;
    const time = document.createElement("span");
    time.className = "time";
    time.textContent = step.durationMs === null ? (step.status === "running" ? "…" : "—") : formatDuration(step.durationMs);
    item.append(name, time);
    stepsList.append(item);
  }

  if (snapshot.summary === null) {
    summaryCard.hidden = true;
  } else {
    summaryCard.hidden = false;
    summaryPre.textContent = `${snapshot.summary.event}\n${JSON.stringify(snapshot.summary.fields, null, 2)}`;
  }
}

/**
 * Search the whole file on the server and render the matches.
 *
 * @param {string} text - Query.
 */
async function runServerSearch(text) {
  if (currentFile === null || text.trim() === "") {
    return;
  }
  searchAbort?.abort();
  searchAbort = new AbortController();
  try {
    const url =
      `/api/search?file=${encodeURIComponent(currentFile)}` +
      `&q=${encodeURIComponent(text)}&limit=500&level=${encodeURIComponent(levelSelect.value)}`;
    const data = await fetchJson(url);
    live = false;
    logView.textContent = "";
    const fragment = document.createDocumentFragment();
    for (const match of data.matches) {
      const record = parseLine(match.text, match.line);
      fragment.append(makeRow(record));
    }
    logView.append(fragment);
    banner.hidden = false;
    banner.textContent =
      `${data.matches.length} coincidencias en todo el archivo` +
      (data.truncated ? " (resultado truncado)" : "") +
      " · Escape o :clear vuelve al tail";
  } catch (error) {
    if (error.name !== "AbortError") {
      setStatus(`búsqueda: ${error.message}`);
    }
  }
}

/** Return to the live tail. */
function backToLive() {
  live = true;
  banner.hidden = true;
  logView.textContent = "";
  offset = 0;
  records = [];
  firstLine = 1;
  tracker = new ProgressTracker();
  void pollOnce().then(updateProgress);
}

/**
 * Run one command from the command bar.
 *
 * @param {string} raw - Command line.
 */
function runCommand(raw) {
  const text = raw.trim();
  if (text === "") {
    return;
  }
  if (!text.startsWith(":")) {
    searchInput.value = text;
    query = text;
    matcher = makeMatcher(text);
    renderAll();
    return;
  }
  const [name, ...rest] = text.slice(1).split(/\s+/);
  const argument = rest.join(" ");
  switch (name) {
    case "file": {
      const match = [...fileSelect.options].find((option) => option.value === argument);
      if (match === undefined) {
        setStatus(`archivo no encontrado: ${argument}`);
        return;
      }
      selectFile(argument);
      return;
    }
    case "level":
      if (!["debug", "info", "warn", "error"].includes(argument)) {
        setStatus("nivel: debug | info | warn | error");
        return;
      }
      levelSelect.value = argument;
      renderAll();
      return;
    case "follow":
      followInput.checked = argument !== "off";
      return;
    case "search":
      void runServerSearch(argument);
      return;
    case "clear":
      backToLive();
      return;
    case "stats":
      summaryCard.scrollIntoView({ behavior: "smooth", block: "nearest" });
      return;
    case "help":
      banner.hidden = false;
      banner.textContent = ":file nombre.log · :level warn · :follow on|off · :search texto · :clear · :stats";
      return;
    default:
      setStatus(`comando desconocido: :${name}`);
  }
}

fileSelect.addEventListener("change", () => selectFile(fileSelect.value));
pauseButton.addEventListener("click", () => {
  paused = !paused;
  pauseButton.textContent = paused ? "Reanudar" : "Pausar";
  pauseButton.classList.toggle("active", paused);
});
levelSelect.addEventListener("change", () => renderAll());
clearButton.addEventListener("click", () => backToLive());

let searchTimer = null;
searchInput.addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    query = searchInput.value;
    matcher = makeMatcher(query);
    renderAll();
  }, 140);
});
searchInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    void runServerSearch(searchInput.value);
  } else if (event.key === "Escape") {
    searchInput.value = "";
    query = "";
    matcher = makeMatcher("");
    backToLive();
  }
});

commandInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    runCommand(commandInput.value);
    commandInput.value = "";
  }
});

document.addEventListener("keydown", (event) => {
  if (event.defaultPrevented) {
    return;
  }
  if (event.key === "/" && document.activeElement !== searchInput && document.activeElement !== commandInput) {
    event.preventDefault();
    searchInput.focus();
  }
  if (event.key === ":" && document.activeElement !== commandInput) {
    event.preventDefault();
    commandInput.focus();
  }
});

void loadFiles().then(() => {
  if (currentFile !== null) {
    void pollOnce().then(updateProgress);
  }
  schedule();
});
setInterval(() => void loadFiles(), 5000);
