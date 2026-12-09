import test from 'node:test';
import assert from 'node:assert/strict';
import {
    UpstreamError, assertAllowedUrl, backoffDelayMs, buildUrl, createOpenFdaClient,
} from '../src/client.js';
import { jsonResponse, notFound } from './helpers.js';

const ok = (results = [{ k_number: 'K1' }], total = results.length) => jsonResponse(200, { meta: { results: { total } }, results });

function scripted(responses, options = {}) {
    const calls = [];
    const sleeps = [];
    const warnings = [];
    const client = createOpenFdaClient({
        fetchImpl: async (url, init) => {
            calls.push({ url: new URL(url), init });
            const next = responses[Math.min(calls.length - 1, responses.length - 1)];
            const value = typeof next === 'function' ? next() : next;
            if (value instanceof Error) throw value;
            return value;
        },
        sleep: async (ms) => sleeps.push(ms),
        random: () => 0.5,
        minIntervalMs: 0,
        logger: { warning: (m) => warnings.push(m) },
        ...options,
    });
    return { client, calls, sleeps, warnings };
}

const page = { limit: 10 };

test('only https://api.fda.gov is reachable', () => {
    assert.ok(assertAllowedUrl('https://api.fda.gov/device/510k.json'));
    for (const bad of [
        'http://api.fda.gov/x', 'https://api.fda.gov.evil.com/x', 'https://evil.com/?https://api.fda.gov',
        'https://user:pw@api.fda.gov/x', 'https://api.fda.gov:8443/x',
    ]) assert.throws(() => assertAllowedUrl(bad), /Blocked/, bad);
    assert.throws(() => buildUrl('../drug/event', page), /Unknown dataset/);
});

test('pagination never exceeds skip + limit = 25000', () => {
    assert.ok(buildUrl('510k', { skip: 24_500, limit: 500 }));
    assert.throws(() => buildUrl('510k', { skip: 24_501, limit: 500 }), /Invalid page/);
    assert.throws(() => buildUrl('510k', { limit: 1001 }), /Invalid page/);
    assert.throws(() => buildUrl('510k', { limit: 0 }), /Invalid page/);
});

test('requests refuse redirects, carry a timeout and URL-encode the search', async () => {
    const { client, calls } = scripted([() => ok()]);
    await client.search('recall', { search: 'recalling_firm:"A & B +1"', sort: 'event_date_initiated:desc', limit: 5 });
    const { url, init } = calls[0];
    assert.equal(url.origin + url.pathname, 'https://api.fda.gov/device/recall.json');
    assert.equal(url.searchParams.get('search'), 'recalling_firm:"A & B +1"');
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal);
    assert.equal(init.headers.Authorization, undefined);
});

test('404 NOT_FOUND means zero results and is not retried', async () => {
    const { client, calls } = scripted([notFound]);
    assert.deepEqual(await client.search('510k', page), { results: [], total: 0 });
    assert.equal(calls.length, 1);
});

test('any other 404 is an error, not an empty result', async () => {
    const { client } = scripted([() => jsonResponse(404, '<html>gone</html>')]);
    await assert.rejects(client.search('510k', page), UpstreamError);
});

test('429 and 5xx are retried with growing jittered backoff', async () => {
    const { client, calls, sleeps } = scripted([
        () => jsonResponse(429, {}), () => jsonResponse(503, {}), () => jsonResponse(500, {}), () => ok(),
    ]);
    const result = await client.search('510k', page);
    assert.equal(result.results.length, 1);
    assert.equal(calls.length, 4);
    assert.deepEqual(sleeps, [750, 1500, 3000]);
    assert.equal(client.stats.retries, 3);
});

test('Retry-After is honored and capped', () => {
    assert.equal(backoffDelayMs(1, '5', () => 0), 5000);
    assert.equal(backoffDelayMs(1, '9999', () => 0), 60_000);
    assert.equal(backoffDelayMs(10, null, () => 1), 16_000);
});

test('retries stop after maxAttempts', async () => {
    const { client, calls } = scripted([() => jsonResponse(429, {})], { maxAttempts: 3 });
    await assert.rejects(client.search('510k', page), /HTTP 429.*OPENFDA_API_KEY/);
    assert.equal(calls.length, 3);
});

test('400 is not retried', async () => {
    const { client, calls } = scripted([() => jsonResponse(400, { error: { code: 'BAD_REQUEST' } })]);
    await assert.rejects(client.search('510k', page), /HTTP 400/);
    assert.equal(calls.length, 1);
});

test('timeouts, network errors and bad JSON are retried', async () => {
    const timeout = Object.assign(new Error('t'), { name: 'TimeoutError' });
    const { client, calls } = scripted([timeout, new TypeError('fetch failed'), () => jsonResponse(200, '{oops'), () => ok()]);
    await client.search('510k', page);
    assert.equal(calls.length, 4);
});

test('the per-request timeout really aborts a hanging request', async () => {
    const keepAlive = setTimeout(() => {}, 2000);
    const client = createOpenFdaClient({
        timeoutMs: 20,
        maxAttempts: 1,
        minIntervalMs: 0,
        fetchImpl: (_url, { signal }) => new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason));
        }),
    });
    await assert.rejects(client.search('510k', page), /timed out/);
    clearTimeout(keepAlive);
});

test('oversized responses are cut off', async () => {
    const { client } = scripted([() => ok([{ blob: 'x'.repeat(1000) }])], { maxBytes: 100 });
    await assert.rejects(client.search('510k', page), /size limit/);
});

test('the API key travels only in a header', async () => {
    const { client, calls } = scripted([() => ok()], { apiKey: 'SecretKey123' });
    await client.search('510k', page);
    assert.doesNotMatch(calls[0].url.href, /SecretKey123|api_key/);
    assert.equal(calls[0].init.headers.Authorization, `Basic ${Buffer.from('SecretKey123:').toString('base64')}`);
});

test('a rejected key falls back to anonymous without leaking it', async () => {
    const { client, calls, warnings } = scripted(
        [() => jsonResponse(403, { error: { code: 'API_KEY_INVALID' } }), () => ok()],
        { apiKey: 'SecretKey123', maxAttempts: 1 },
    );
    await client.search('510k', page);
    assert.equal(calls[1].init.headers.Authorization, undefined);
    assert.doesNotMatch(warnings.join(), /SecretKey123/);
});

test('a malformed key is ignored', async () => {
    const { client, calls } = scripted([() => ok()], { apiKey: 'bad key\r\n' + 'x' });
    await client.search('510k', page);
    assert.equal(calls[0].init.headers.Authorization, undefined);
});

test('maxConcurrency bounds in-flight requests', async () => {
    let inFlight = 0;
    let peak = 0;
    const client = createOpenFdaClient({
        maxConcurrency: 2,
        minIntervalMs: 0,
        fetchImpl: async () => {
            inFlight += 1;
            peak = Math.max(peak, inFlight);
            await new Promise((resolve) => setTimeout(resolve, 5));
            inFlight -= 1;
            return ok();
        },
    });
    await Promise.all(Array.from({ length: 7 }, () => client.search('510k', page)));
    assert.equal(peak, 2);
});
