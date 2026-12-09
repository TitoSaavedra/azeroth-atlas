import { mount } from "svelte";
import "./app.css";
import App from "./App.svelte";
import { initTracing } from "./lib/telemetry/tracing";
import { EngineBridge } from "./lib/engine-bridge";
import { log } from "./lib/log";

// Tracing first, so the first `/api/` request already carries a traceparent.
initTracing();

// Start the engine chunk and the GPU device request now, before the canvas exists (spec L1, L2).
const bridge = EngineBridge.prepare();

const target = document.getElementById("app");
if (!target) {
  log.error("missing #app mount point");
  throw new Error("missing #app mount point");
}

mount(App, { target, props: { bridge } });
