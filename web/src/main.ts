import { mount } from "svelte";
import "leaflet/dist/leaflet.css";
import "./app.css";
import App from "./App.svelte";
import { initTracing } from "./telemetry/tracing";
import { log } from "./log";

// Tracing first, so the very first fetch already carries a traceparent.
initTracing();

const target = document.getElementById("app");
if (!target) {
  log.error("missing #app mount point");
  throw new Error("missing #app mount point");
}

mount(App, { target });
