// The OpenTelemetry API's side of spans.ts (SMD-1849 PR 2d): the spans a
// provider call, a store operation, a job's body and a webhook's deferred work
// run under, the points their histograms get, the count of the listen
// streams the MCP server holds open, and the stop's cut of whatever
// is still open. telemetry.ts installs it (useTracing) as a server, or
// preflight under --deep, loads it, and builds its tool spans on it. Only the API comes in here;
// the SDK is otel-setup.ts's, loaded by startTelemetry, and until then every
// span and point here is the API's no-op.

import * as otel from "@opentelemetry/api";
import { faultOf, NO_SPAN, type HistogramSpec, type SpanAttributes, type SpanRequest, type Tracing, type WorkSpan } from "./spans.ts";

/**
 * The tracer every span comes from: the API's no-op until otel-setup.ts
 * registers a provider. Read each time: a suite's shutdown (trace.disable())
 * replaces the API's proxy, so a tracer held from before would miss the next
 * provider.
 */
export const tracer = () => otel.trace.getTracer("ob1");

/** A fault on a span: an `exception` event with its kind and code (faultOf), and nothing of its message or stack. An SDK that throws loses the event, not the call. */
export function markFault(span: otel.Span, err: unknown): void {
  const { kind, code } = faultOf(err);
  try {
    span.addEvent("exception", code === undefined ? { "exception.type": kind } : { "exception.type": kind, "ob1.fault.code": code });
  } catch {}
}

/** Each histogram by its name, made again whenever the API's meter provider is another (the SDK set up, or a suite's stopped). */
let histograms: { provider: otel.MeterProvider; made: Map<string, otel.Histogram> } | undefined;

/** The histogram of this name, from the meter provider the API has now. */
export function histogram(name: string, spec: HistogramSpec): otel.Histogram {
  const provider = otel.metrics.getMeterProvider();
  if (histograms?.provider !== provider) histograms = { provider, made: new Map() };
  let made = histograms.made.get(name);
  if (!made) {
    made = provider.getMeter("ob1").createHistogram(name, { unit: spec.unit, description: spec.description, advice: { explicitBucketBoundaries: spec.bounds } });
    histograms.made.set(name, made);
  }
  return made;
}

/**
 * The count of the listen streams the MCP server holds open (SMD-4458), read at each export from the count the
 * server keeps: the total alone, with no label of its own, since a label for each caller's name would have no bound.
 * An up-down counter: the conventions' instrument for a count of open things that is summed over servers, as
 * `http.server.active_requests` is (review pass 1: it was a gauge, their instrument for what is not summed). The
 * profile's Prometheus has it as `ob1_mcp_listen_streams`, with no suffix (measured on its image).
 * Made on the meter provider the API has now, so it is called once the SDK is set up (startTelemetry's answer); before
 * that, or where no metrics go anywhere, the API's provider is its no-op and this does nothing. It is here, not in
 * mcp-server/, because this is the module that holds the OpenTelemetry API, which mcp-server/ has no dependency of
 * its own on. Answers false where making it threw, and true otherwise, the no-op provider's nothing included: a meter
 * that throws loses the count and nothing else, as a failed start of the SDK loses its signals and not the server
 * (review pass 1: asked for in a start's continuation, a throw here ended the process).
 */
export function observeListenStreams(read: () => number, provider: otel.MeterProvider = otel.metrics.getMeterProvider()): boolean {
  try {
    provider.getMeter("ob1").createObservableUpDownCounter("ob1.mcp.listen_streams", { unit: "{stream}", description: "The listen streams the MCP server holds open" }).addCallback((reading) => reading.observe(read()));
    return true;
  } catch {
    return false;
  }
}

/**
 * How long the MCP server's pass, which asks the REST core which callers of listen streams still stand, has gone
 * without an answer (SMD-4493): the seconds since the pass that first had a request with no answer, read at each export
 * from what the pass keeps; 0 once a pass is answered whole, and while no caller holds a stream. A gauge, with no
 * label: it is one server's reading and is not summed. The profile's Prometheus has it as
 * `ob1_mcp_listen_pass_unanswered_seconds` (measured on a scratch stack). Keyed /health says since when a pass has
 * had no answer, a stream held or not, but shows nothing of the streams while the REST core is away, which is one
 * of the times this reads above 0: so it is a metric too. Made as the count above is made, and answers as it does.
 */
export function observeListenPass(read: () => number, provider: otel.MeterProvider = otel.metrics.getMeterProvider()): boolean {
  try {
    provider.getMeter("ob1").createObservableGauge("ob1.mcp.listen_pass.unanswered", { unit: "s", description: "How long the MCP server's pass, which asks the REST core which callers of listen streams still stand, has had no answer" }).addCallback((reading) => reading.observe(read()));
    return true;
  } catch {
    return false;
  }
}

/**
 * How long the same pass's second question, which asks the authorization server which grants have ended, has gone
 * without an answer (SMD-5037): the seconds since the pass that first had a request of it with no answer, read at
 * each export from what the pass keeps; 0 once every request of one pass is answered. Unlike the one above it reads
 * on with no stream held that such an answer could end: the count below says how many are. A gauge with no label,
 * as the one above is. Keyed /health says since when, and the pass's line says when
 * it began, once; this says how long, at each export, which an alert rule can read. Made only by a server whose
 * pass has that question, which is one that trades OAuth tokens. By the unit's rule its series in the profile's
 * Prometheus is `ob1_mcp_listen_pass_grants_unanswered_seconds`. That name is not yet read on a stack: SMD-5037's
 * second pull request is to read it.
 */
export function observeListenGrants(read: () => number, provider: otel.MeterProvider = otel.metrics.getMeterProvider()): boolean {
  try {
    provider.getMeter("ob1").createObservableGauge("ob1.mcp.listen_pass.grants_unanswered", { unit: "s", description: "How long the MCP server's pass has had no answer to its second question, which asks the authorization server which grants of listen streams have ended" }).addCallback((reading) => reading.observe(read()));
    return true;
  } catch {
    return false;
  }
}

/**
 * How many of the listen streams the MCP server holds name a grant (SMD-5037), read at each export from the streams
 * the server holds: the streams that a grant's end can reach, and so the ones kept while the question above has no
 * answer. Beside that gauge so that a rule can ask for both, a time with no answer and a stream it keeps. An up-down
 * counter with no label, as the count of all the streams is, of which it is a part. Made only by a server whose
 * pass has the second question. By the rule that count's name follows, its series in the profile's Prometheus is
 * `ob1_mcp_listen_streams_granted`, with no suffix. That name is not yet read on a stack: SMD-5037's second pull
 * request is to read it.
 */
export function observeListenGranted(read: () => number, provider: otel.MeterProvider = otel.metrics.getMeterProvider()): boolean {
  try {
    provider.getMeter("ob1").createObservableUpDownCounter("ob1.mcp.listen_streams.granted", { unit: "{stream}", description: "The listen streams the MCP server holds open that name a grant" }).addCallback((reading) => reading.observe(read()));
    return true;
  } catch {
    return false;
  }
}

/** The spans not yet ended, so the stop's cut ends each with its request (cutOpenSpans). */
const OPEN_SPANS = new Set<WorkSpan>();

/** Attributes without the ones left undefined, which the API would drop one by one with a warning each. */
const defined = (attributes: SpanAttributes | undefined): otel.Attributes => {
  const out: otel.Attributes = {};
  for (const [key, value] of Object.entries(attributes ?? {})) if (value !== undefined) out[key] = value;
  return out;
};

/** spans.ts's withSpan, on the OpenTelemetry API: what telemetry.ts installs. */
export const OTEL_TRACING: Tracing = {
  record(name, spec, value, labels) {
    histogram(name, spec).record(value, defined(labels));
  },
  async run<T>(name: string, request: SpanRequest, fn: (span: WorkSpan) => Promise<T>): Promise<T> {
    const active = otel.context.active();
    const caller = request.root ? otel.trace.getSpanContext(active) : undefined;
    const parent = request.root ? otel.ROOT_CONTEXT : active;
    const started = performance.now();
    // Never the work's undoing (review pass 1): an SDK that throws as a span starts runs the work with none, and one
    // that throws as it is told or ended loses what it was told — a store write that landed is never reported failed.
    let span: otel.Span;
    try {
      span = tracer().startSpan(name, {
        kind: request.kind === "client" ? otel.SpanKind.CLIENT : otel.SpanKind.INTERNAL,
        attributes: defined(request.attributes),
        links: caller && otel.isSpanContextValid(caller) ? [{ context: caller }] : undefined,
      }, parent);
    } catch {
      return fn(NO_SPAN);
    }
    let done = false;
    const handle: WorkSpan = {
      end: (outcome, errorType) => {
        if (done) return;
        done = true;
        OPEN_SPANS.delete(handle);
        const type = outcome === "error" || outcome === "cut" ? errorType ?? outcome : undefined;
        let failed: SpanAttributes = {};
        try {
          if (type !== undefined) failed = { "error.type": type, ...request.failed?.(type) };
        } catch {}
        try {
          span.setAttributes(defined({ "ob1.outcome": outcome, ...failed }));
          if (type !== undefined) span.setStatus({ code: otel.SpanStatusCode.ERROR });
          span.end();
        } catch {}
        try {
          if (request.metric) histogram(request.metric.name, request.metric.spec).record((performance.now() - started) / 1000, defined({ ...request.metric.labels, ...failed }));
        } catch {}
      },
      fault: (err) => {
        if (!done) markFault(span, err);
      },
      set: (attributes) => {
        try {
          if (!done) span.setAttributes(defined(attributes));
        } catch {}
      },
    };
    OPEN_SPANS.add(handle);
    let value: T;
    try {
      value = await otel.context.with(otel.trace.setSpan(parent, span), () => fn(handle));
    } catch (err) {
      handle.fault(err);
      let type: string | undefined;
      // Its own guard, as faultOf's reads have theirs: a classifier that throws leaves the fault's code or kind.
      try {
        type = request.errorType?.(err);
      } catch {}
      if (type === undefined) {
        const { kind, code } = faultOf(err);
        type = code ?? kind;
      }
      handle.end("error", type);
      throw err;
    }
    handle.end("ok");
    return value;
  },
};

/** How many work spans are open: a suite holds it to none once its work is done. */
export function openSpanCount(): number {
  return OPEN_SPANS.size;
}

/** Ends every span still open as `cut`: the stop's, with the requests it cuts (telemetry.ts cutOpenRequests). */
export function cutOpenSpans(): void {
  for (const span of [...OPEN_SPANS]) span.end("cut");
}
