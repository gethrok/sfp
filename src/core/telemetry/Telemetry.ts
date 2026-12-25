import type { Meter, Span } from '@opentelemetry/api';
import type { MeterProvider } from '@opentelemetry/sdk-metrics';
import type { TracerProvider } from '@opentelemetry/sdk-trace';

interface Session {
    command: string;
    start: number;
    metrics?: MeterProvider;
    meter?: Meter;
    traces?: TracerProvider;
    span?: Span;
}

let session: Session;

function endpoint(signal: 'METRICS' | 'TRACES'): string | undefined {
    if (process.env[`OTEL_${signal}_EXPORTER`] === 'none') return;
    const specific = process.env[`OTEL_EXPORTER_OTLP_${signal}_ENDPOINT`];
    const base = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    if (!specific && !base) return;
    const url = new URL(specific || base);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Unsupported OTLP protocol');
    if (!specific) url.pathname = url.pathname.replace(/\/$/, '') + '/v1/' + signal.toLowerCase();
    return url.href;
}

export function startTelemetry(command: string, version: string) {
    if (session || process.env.SFP_OTEL_ENABLED !== 'true' || process.env.OTEL_SDK_DISABLED === 'true') return;
    try {
        const metricsUrl = endpoint('METRICS');
        const tracesUrl = endpoint('TRACES');
        if (!metricsUrl && !tracesUrl) return;

        // Load the SDK only on opt-in. Avoid process/host detectors and automatic HTTP instrumentation.
        const { resourceFromAttributes } = require('@opentelemetry/resources') as typeof import('@opentelemetry/resources');
        const resource = resourceFromAttributes({
            'service.name': process.env.OTEL_SERVICE_NAME || 'sfp', 'service.version': version,
        });
        session = { command, start: performance.now() };
        if (metricsUrl) {
            const { MeterProvider, PeriodicExportingMetricReader } = require('@opentelemetry/sdk-metrics') as typeof import('@opentelemetry/sdk-metrics');
            const { OTLPMetricExporter } = require('@opentelemetry/exporter-metrics-otlp-http') as typeof import('@opentelemetry/exporter-metrics-otlp-http');
            const exporter = new OTLPMetricExporter({ url: metricsUrl, timeoutMillis: 3000 });
            session.metrics = new MeterProvider({ resource, readers: [new PeriodicExportingMetricReader({ exporter })] });
            session.meter = session.metrics.getMeter('sfp', version);
        }
        if (tracesUrl) {
            const { TracerProvider, BatchSpanProcessor } = require('@opentelemetry/sdk-trace') as typeof import('@opentelemetry/sdk-trace');
            const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-http') as typeof import('@opentelemetry/exporter-trace-otlp-http');
            const exporter = new OTLPTraceExporter({ url: tracesUrl, timeoutMillis: 3000 });
            session.traces = new TracerProvider({ resource, spanProcessors: [new BatchSpanProcessor({ exporter })] });
            session.span = session.traces.getTracer('sfp', version).startSpan(`sfp ${command}`);
        }
    } catch {
        console.error('Unable to initialize OpenTelemetry. Check the OTLP configuration.');
    }
}

export function metricsEnabled() {
    return !!session?.meter;
}

// Keep raw flags, target aliases, user-defined tags and error text out of telemetry.
export function recordMetric(kind: 'count' | 'timer' | 'gauge', name: string, value: number) {
    if (!session?.meter || !Number.isFinite(value)) return;
    const { meter, command } = session;
    const attributes = { 'sfp.command': command };
    const metric = 'sfp.' + name;
    if (kind === 'count') meter.createCounter(metric).add(value, attributes);
    else if (kind === 'timer') meter.createHistogram(metric, { unit: 'ms' }).record(value, attributes);
    else meter.createGauge(metric).record(value, attributes);
}

export async function finishTelemetry(exitCode: number) {
    const current = session;
    if (!current) return;
    session = undefined;
    const { meter, metrics, traces, span, command, start } = current;
    const attributes = { 'sfp.command': command, 'sfp.exit_code': exitCode };
    try {
        meter?.createCounter('sfp.command.runs').add(1, attributes);
        meter?.createHistogram('sfp.command.duration', { unit: 'ms' }).record(performance.now() - start, attributes);
        if (span) {
            const { SpanStatusCode } = require('@opentelemetry/api') as typeof import('@opentelemetry/api');
            span.setAttributes(attributes);
            span.setStatus({ code: exitCode === 0 ? SpanStatusCode.OK : SpanStatusCode.ERROR });
            span.end();
        }
    } finally {
        // Both providers flush during shutdown. A failed collector must not change the command result.
        await Promise.allSettled([metrics?.shutdown(), traces?.shutdown()]);
    }
}
