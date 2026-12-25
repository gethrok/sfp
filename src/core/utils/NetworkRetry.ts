import { recordMetric } from '../telemetry/Telemetry';
import { Duration } from '@salesforce/kit';
import { delay } from './Delay';

const transientCode = /\b(?:ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EAI_AGAIN|EPIPE|ENETUNREACH|EHOSTUNREACH|UND_ERR_(?:CONNECT_TIMEOUT|SOCKET|HEADERS_TIMEOUT)|ERROR_HTTP_(?:408|429|502|503|504))\b|socket hang up/i;

function transient(error: any): boolean {
    // SDR sometimes wraps the original socket error in a MetadataTransferError.
    for (let depth = 0; error && depth < 5; depth++, error = error.cause) {
        const status = Number(error.statusCode ?? error.response?.status ?? error.status);
        if (status >= 400) return [408, 429, 502, 503, 504].includes(status);
        if (transientCode.test(error.code ?? '') || transientCode.test(error.errorCode ?? '') ||
            transientCode.test(error.message ?? '')) return true;
    }
    return false;
}

function retryAfter(error: any): number {
    const headers = error.response?.headers ?? error.headers;
    const value = headers?.get?.('retry-after') ?? headers?.['retry-after'];
    if (!value) return 0;
    return /^\d+$/.test(value) ? Number(value) * 1000 : Math.max(0, Date.parse(value) - Date.now()) || 0;
}

// Only wrap reads. A connection error during a write does not tell us whether Salesforce accepted it.
export async function retryRead<T>(read: () => PromiseLike<T>, deadline = Infinity): Promise<T> {
    const configured = Number(process.env.SFP_NETWORK_RETRIES ?? 3);
    const retries = Number.isInteger(configured) && configured >= 0 && configured <= 10 ? configured : 3;
    for (let attempt = 0; ; attempt++) {
        try {
            return await read();
        } catch (error) {
            if (attempt >= retries || !transient(error)) throw error;
            const backoff = Math.min(30000, 1000 * 2 ** attempt);
            const wait = Math.max(retryAfter(error), Math.round(backoff * (0.5 + Math.random() / 2)));
            if (wait > 30000 || Date.now() + wait >= deadline) throw error;
            console.error(`Transient Salesforce read failure. Retrying in ${wait} ms (${attempt + 1}/${retries}).`);
            recordMetric('count', 'network.retries', 1);
            await delay(wait);
            if (Date.now() >= deadline) throw error;
        }
    }
}

// Resume polling the same job. Count time spent waiting and retrying against the original timeout.
export function pollTransfer<T>(transfer: { pollStatus(options: { timeout: Duration }): Promise<T> }, timeout: Duration) {
    const deadline = Date.now() + timeout.milliseconds;
    return retryRead(() => transfer.pollStatus({ timeout: Duration.milliseconds(Math.max(0, deadline - Date.now())) }), deadline);
}
