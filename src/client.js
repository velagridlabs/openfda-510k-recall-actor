/**
 * Hardened openFDA client, locked to https://api.fda.gov and three device endpoints.
 * The API key is only ever sent as a Basic auth header: it is never put in a URL, log or error.
 */
import { DATASET_CONFIG } from './queries.js';

export const OPENFDA_HOST = 'api.fda.gov';
export const MAX_RESULT_WINDOW = 25_000;
export const MAX_PAGE_SIZE = 1000;

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const API_KEY_RE = /^[A-Za-z0-9_-]{1,128}$/;

export class UpstreamError extends Error {
    constructor(message, { status = null, retryable = false, retryAfter = null } = {}) {
        super(message);
        this.name = 'UpstreamError';
        this.status = status;
        this.retryable = retryable;
        this.retryAfter = retryAfter;
    }
}

export function assertAllowedUrl(input) {
    const url = new URL(input);
    if (url.protocol !== 'https:' || url.hostname !== OPENFDA_HOST || url.port || url.username || url.password) {
        throw new Error('Blocked request: only https://api.fda.gov is allowed.');
    }
    return url;
}

export function buildUrl(dataset, { search, sort, skip = 0, limit }) {
    if (!Object.hasOwn(DATASET_CONFIG, dataset)) throw new Error(`Unknown dataset "${dataset}"`);
    if (!Number.isInteger(skip) || !Number.isInteger(limit) || skip < 0 || limit < 1
        || limit > MAX_PAGE_SIZE || skip + limit > MAX_RESULT_WINDOW) {
        throw new Error(`Invalid page: skip=${skip} limit=${limit}`);
    }
    const url = assertAllowedUrl(`https://${OPENFDA_HOST}${DATASET_CONFIG[dataset].path}`);
    if (search) url.searchParams.set('search', search);
    if (sort) url.searchParams.set('sort', sort);
    url.searchParams.set('skip', String(skip));
    url.searchParams.set('limit', String(limit));
    return url;
}

export function backoffDelayMs(attempt, retryAfterHeader, random = Math.random) {
    const ceiling = Math.min(16_000, 1000 * 2 ** (attempt - 1));
    // "Equal jitter": at least half the ceiling, so a retry is never immediate.
    let delay = ceiling / 2 + random() * (ceiling / 2);
    const retryAfter = Number(retryAfterHeader);
    if (retryAfterHeader && Number.isFinite(retryAfter) && retryAfter > 0) {
        delay = Math.max(delay, Math.min(60_000, retryAfter * 1000));
    }
    return Math.round(delay);
}

async function readBounded(response, maxBytes) {
    if (!response.body) return '';
    const chunks = [];
    let total = 0;
    // Throwing inside for-await cancels the stream.
    for await (const chunk of response.body) {
        total += chunk.byteLength;
        if (total > maxBytes) throw new UpstreamError('openFDA response exceeded the size limit.');
        chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
}

function parseJson(text) {
    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
}

function createLimiter(max) {
    let active = 0;
    const waiting = [];
    return async (task) => {
        // A released slot is handed straight to the next waiter, so `active` never exceeds max.
        if (active >= max) await new Promise((resolve) => waiting.push(resolve));
        else active += 1;
        try {
            return await task();
        } finally {
            const next = waiting.shift();
            if (next) next();
            else active -= 1;
        }
    };
}

export function createOpenFdaClient({
    apiKey,
    fetchImpl = globalThis.fetch,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    random = Math.random,
    timeoutMs = 15_000,
    maxBytes = 40_000_000,
    maxAttempts = 5,
    maxConcurrency = 2,
    // 240 requests per minute is openFDA's limit, with or without a key.
    minIntervalMs = 260,
    logger = { warning: () => {} },
} = {}) {
    let key = typeof apiKey === 'string' ? apiKey.trim() : '';
    if (key && !API_KEY_RE.test(key)) {
        logger.warning('OPENFDA_API_KEY has an unexpected format and was ignored.');
        key = '';
    }
    const limit = createLimiter(maxConcurrency);
    let nextSlot = 0;
    const stats = { requests: 0, retries: 0 };

    const pace = async () => {
        const now = Date.now();
        const wait = Math.max(0, nextSlot - now);
        nextSlot = Math.max(now, nextSlot) + minIntervalMs;
        if (wait > 0) await sleep(wait);
    };

    async function attemptOnce(url) {
        const headers = { Accept: 'application/json', 'User-Agent': 'VelaGridLabs-openFDA-Monitor/1.0' };
        const sentKey = key;
        if (sentKey) headers.Authorization = `Basic ${Buffer.from(`${sentKey}:`).toString('base64')}`;

        let status;
        let retryAfter = null;
        let body;
        try {
            const response = await fetchImpl(url, {
                method: 'GET',
                headers,
                redirect: 'error',
                signal: AbortSignal.timeout(timeoutMs),
            });
            status = response.status;
            retryAfter = response.headers.get('retry-after');
            body = parseJson(await readBounded(response, maxBytes));
        } catch (err) {
            if (err instanceof UpstreamError) throw err;
            const kind = err?.name === 'TimeoutError' ? 'timed out' : 'failed (network error)';
            throw new UpstreamError(`openFDA request ${kind}.`, { retryable: true });
        }

        if (status === 200) {
            if (!Array.isArray(body?.results)) {
                throw new UpstreamError('openFDA returned an unexpected response format.', { status, retryable: true });
            }
            return { results: body.results, total: Number(body.meta?.results?.total) || body.results.length };
        }
        // openFDA answers "zero matches" with 404 NOT_FOUND. Any other 404 is a real error.
        if (status === 404 && body?.error?.code === 'NOT_FOUND') return { results: [], total: 0 };
        if (status === 403 && sentKey && body?.error?.code === 'API_KEY_INVALID') return { rejectedKey: true };

        const hint = status === 429
            ? ' Rate limit reached; set OPENFDA_API_KEY for a much higher daily limit.'
            : '';
        throw new UpstreamError(`openFDA returned HTTP ${status}.${hint}`, {
            status,
            retryable: RETRYABLE_STATUS.has(status),
            retryAfter,
        });
    }

    async function search(dataset, params) {
        const url = buildUrl(dataset, params);
        return limit(async () => {
            for (let attempt = 1; ; attempt += 1) {
                await pace();
                stats.requests += 1;
                try {
                    const result = await attemptOnce(url);
                    if (result.rejectedKey) {
                        if (key) logger.warning('openFDA rejected OPENFDA_API_KEY; continuing without a key.');
                        key = '';
                        attempt -= 1;
                        continue;
                    }
                    return result;
                } catch (err) {
                    if (!(err instanceof UpstreamError) || !err.retryable || attempt >= maxAttempts) throw err;
                    stats.retries += 1;
                    await sleep(backoffDelayMs(attempt, err.retryAfter, random));
                }
            }
        });
    }

    return { search, stats };
}
