/**
 * server/src/telemetry.ts
 *
 * OpenTelemetry setup for the Gamma game server.
 *
 * Initialises an OTEL NodeSDK with:
 *   • OTLP/HTTP trace exporter (default: http://localhost:4318/v1/traces)
 *   • OTLP/HTTP metrics exporter (default: http://localhost:4318/v1/metrics)
 *   • Console fallback when OTEL_EXPORTER_OTLP_ENDPOINT is not set
 *
 * Environment variables:
 *   OTEL_EXPORTER_OTLP_ENDPOINT — base URL for OTLP collector (e.g. http://collector:4318)
 *   OTEL_SERVICE_NAME           — override service name (default: "gamma-server")
 *   OTEL_ENABLED                — set to "false" to disable telemetry entirely
 *
 * Usage:
 *   import { initTelemetry, meter, tracer } from "./telemetry";
 *   await initTelemetry();            // call once at startup, before other imports
 *   const counter = meter.createCounter("my_counter");
 *   const span = tracer.startSpan("my_operation");
 */

import { NodeSDK } from "@opentelemetry/sdk-node";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
} from "@opentelemetry/semantic-conventions";
import { metrics, trace, type Meter } from "@opentelemetry/api";
import { SERVER_VERSION } from "./version";

// ── Configuration ──────────────────────────────────────────────────────────────

const SERVICE_NAME = process.env.OTEL_SERVICE_NAME ?? "gamma-server";
// SRV-08: report the real package version instead of a hard-coded string.
const SERVICE_VERSION = SERVER_VERSION;

const OTEL_ENABLED = (process.env.OTEL_ENABLED ?? "true").toLowerCase() !== "false";

// OTLP endpoint — the SDK auto-reads OTEL_EXPORTER_OTLP_ENDPOINT but we
// configure explicit exporters for traces + metrics with sensible defaults.
const OTLP_ENDPOINT = process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? "http://localhost:4318";

// ── SDK instance (lazily created) ──────────────────────────────────────────────

let sdk: NodeSDK | null = null;

/**
 * Initialise the OpenTelemetry SDK.
 * Safe to call multiple times — only the first call has effect.
 */
export async function initTelemetry(): Promise<void> {
  if (!OTEL_ENABLED) {
    console.log("[otel] telemetry disabled (OTEL_ENABLED=false)");
    return;
  }

  if (sdk) return; // already initialised

  const resource = resourceFromAttributes({
    [ATTR_SERVICE_NAME]: SERVICE_NAME,
    [ATTR_SERVICE_VERSION]: SERVICE_VERSION,
  });

  const traceExporter = new OTLPTraceExporter({
    url: `${OTLP_ENDPOINT}/v1/traces`,
  });

  const metricExporter = new OTLPMetricExporter({
    url: `${OTLP_ENDPOINT}/v1/metrics`,
  });

  const metricReader = new PeriodicExportingMetricReader({
    exporter: metricExporter,
    exportIntervalMillis: 10_000, // flush metrics every 10s
  });

  sdk = new NodeSDK({
    resource,
    traceExporter,
    metricReader,
  });

  sdk.start();
  console.log(`[otel] telemetry initialised — exporting to ${OTLP_ENDPOINT}`);
}

/**
 * Flush and shut down the telemetry SDK. Called from the single coordinated
 * signal handler in `index.ts` (D23) — telemetry no longer registers its own
 * SIGTERM/SIGINT handlers. Safe to call when telemetry was never initialised.
 */
export async function shutdownTelemetry(): Promise<void> {
  if (!sdk) return;
  try {
    await sdk.shutdown();
    sdk = null;
    console.log("[otel] telemetry shut down gracefully");
  } catch (err) {
    console.error("[otel] error shutting down telemetry", err);
  }
}

// ── Convenience exports ────────────────────────────────────────────────────────

/**
 * SRV-08: instruments are created at module load (static class fields), which
 * runs BEFORE `initTelemetry()` registers the global MeterProvider. Unlike the
 * trace API, the metrics API has no proxy provider, so `metrics.getMeter()`
 * at import time returned a permanent no-op meter and every metric was
 * silently dropped. Each instrument is therefore created lazily on first use
 * (after startup) and only cached once telemetry has been initialised.
 */
function lazyInstrument<I extends object>(create: (m: Meter) => I): I {
  let instance: I | null = null;
  const resolve = (): I => {
    if (instance) return instance;
    const created = create(metrics.getMeter(SERVICE_NAME, SERVICE_VERSION));
    if (sdk || !OTEL_ENABLED) instance = created;
    return created;
  };
  return new Proxy({} as I, {
    get(_target, prop) {
      const target = resolve() as Record<PropertyKey, unknown>;
      const value = target[prop];
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}

type LazyMeter = Pick<Meter, "createCounter" | "createUpDownCounter" | "createHistogram">;

/**
 * Global meter for creating counters and histograms.
 * Keep attributes LOW-cardinality and free of player data (no room codes,
 * player names or session ids) — they become time-series labels (SRV-08).
 */
export const meter: LazyMeter = {
  createCounter: (name, options) => lazyInstrument((m) => m.createCounter(name, options)),
  createUpDownCounter: (name, options) => lazyInstrument((m) => m.createUpDownCounter(name, options)),
  createHistogram: (name, options) => lazyInstrument((m) => m.createHistogram(name, options)),
};

/** Global tracer for creating spans. */
export const tracer = trace.getTracer(SERVICE_NAME, SERVICE_VERSION);
