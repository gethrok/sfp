import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { finishTelemetry, metricsEnabled, startTelemetry } from '../../../src/core/telemetry/Telemetry';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

// The HTTP exporter dynamically imports node:http. Exercise it in Node outside Jest's VM.
async function exportCommand(command: string, exitCode: number) {
    await promisify(execFile)(process.execPath, ['-r', 'ts-node/register/transpile-only', '-e', `
        const start = require('./src/hooks/startTelemetry').default;
        const finish = require('./src/hooks/finishTelemetry').default;
        const stats = require('./src/core/stats/SFPStatsSender').default;
        (async () => {
            await start({ Command: { id: process.argv[1] }, config: { version: '1.0.0' } });
            stats.logCount('release.scheduled', { target_org: 'sensitive-alias' });
            stats.logGauge('release.packages.scheduled', 2);
            stats.logElapsedTime('package.installation.elapsed_time', 25);
            await finish({ error: Number(process.argv[2]) ? new Error('sensitive-error') : undefined });
        })().catch(error => { console.error(error); process.exitCode = 1; });
    `, command, String(exitCode)], { env: process.env });
}

describe('OpenTelemetry OTLP/HTTP export', () => {
    let server: Server;
    const original = process.env;
    const received = new Map<string, any>();

    beforeAll(async () => {
        server = createServer((request, response) => {
            let body = '';
            request.on('data', chunk => body += chunk);
            request.on('end', () => {
                received.set(request.url, JSON.parse(body));
                response.writeHead(200, { 'content-type': 'application/json' });
                response.end('{}');
            });
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    });

    beforeEach(() => {
        received.clear();
        process.env = Object.fromEntries(Object.entries(original).filter(([name]) => !name.startsWith('OTEL_')));
        process.env.SFP_OTEL_ENABLED = 'true';
        process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    });

    afterEach(async () => {
        await finishTelemetry(0);
        process.env = original;
        jest.restoreAllMocks();
    });

    afterAll(async () => {
        await new Promise<void>(resolve => server.close(() => resolve()));
    });

    it('requires explicit opt-in and respects the SDK kill switch', async () => {
        delete process.env.SFP_OTEL_ENABLED;
        startTelemetry('release', '1.0.0');
        expect(metricsEnabled()).toBe(false);
        await finishTelemetry(0);
        process.env.SFP_OTEL_ENABLED = 'true';
        process.env.OTEL_SDK_DISABLED = 'true';
        startTelemetry('release', '1.0.0');
        await finishTelemetry(0);
        expect(received.size).toBe(0);
    });

    it('flushes counters, gauges, timers and a command span without forwarding tags', async () => {
        await exportCommand('release', 0);
        const metrics = received.get('/v1/metrics').resourceMetrics[0].scopeMetrics[0].metrics;
        expect(metrics.map(item => item.name)).toEqual(expect.arrayContaining([
            'sfp.release.scheduled', 'sfp.release.packages.scheduled', 'sfp.package.installation.elapsed_time',
            'sfp.command.runs', 'sfp.command.duration',
        ]));
        expect(received.get('/v1/traces').resourceSpans[0].scopeSpans[0].spans[0])
            .toMatchObject({ name: 'sfp release', status: { code: 1 } });
        expect(JSON.stringify([...received.values()])).not.toContain('sensitive-alias');
    });

    it('supports a trace-only endpoint and marks failed commands', async () => {
        process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = process.env.OTEL_EXPORTER_OTLP_ENDPOINT + '/custom';
        delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
        await exportCommand('org:drift', 1);
        expect(JSON.stringify([...received.values()])).not.toContain('sensitive-error');
        expect([...received.keys()]).toEqual(['/custom']);
        expect(received.get('/custom').resourceSpans[0].scopeSpans[0].spans[0].status.code).toBe(2);
    });

    it('ignores malformed configuration without logging the endpoint', async () => {
        const warn = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'invalid-sensitive-url';
        startTelemetry('release', '1.0.0');
        await finishTelemetry(1);
        expect(JSON.stringify(warn.mock.calls)).not.toContain('invalid-sensitive-url');
        expect(received.size).toBe(0);
    });
});
