import test from 'node:test';
import assert from 'node:assert/strict';
import { UpstreamError } from '../src/client.js';
import {
    CHARGE_EVENT_NAME, PUSH_MAX_ATTEMPTS, chargeIdempotencyKey, initState, isTransientStorageError,
    pushWithRetry, runPipeline,
} from '../src/pipeline.js';
import { buildSummary } from '../src/main.js';
import { normalizeRecord } from '../src/normalize.js';
import {
    fakeClient, fakeSink, input, make510k, makeRecall,
} from './helpers.js';

const range = (n, make, from = 1) => Array.from({ length: n }, (_, i) => make(from + i));
const transient = (msg = 'storage 503') => Object.assign(new Error(msg), { statusCode: 503 });

async function run({ raw = {}, client, sink = fakeSink(), state = initState({}), isPpe = true, ...rest }) {
    const parsed = input(raw);
    const totals = await runPipeline({
        input: parsed,
        datasets: parsed.datasets,
        state,
        client,
        isPpe,
        getRemainingBudget: sink.getRemainingBudget,
        pushData: sink.pushData,
        charge: sink.charge,
        sleep: async () => {},
        ...rest,
    });
    return { totals, sink, state };
}

/** A sink whose first `failures` writes throw `error`, recording every call in order. */
function flakySink({ failures, error = transient() }) {
    const sink = fakeSink();
    const calls = [];
    let left = failures;
    const realPush = sink.pushData;
    const realCharge = sink.charge;
    return Object.assign(sink, {
        calls,
        pushData: async (records) => {
            calls.push(`push:${records.length}`);
            if (left > 0) {
                left -= 1;
                throw error;
            }
            return realPush(records);
        },
        charge: async (opts) => {
            calls.push(`charge:${opts.count}`);
            return realCharge(opts);
        },
    });
}

test('records are written before they are charged', async () => {
    const sink = flakySink({ failures: 0 });
    await run({ raw: { datasets: ['510k'], maxItems: 150 }, client: fakeClient({ '510k': range(150, make510k) }), sink });
    assert.deepEqual(sink.calls, ['push:100', 'charge:100', 'push:50', 'charge:50']);
    assert.equal(sink.charged, 150);
});

test('a charge that throws after possibly debiting keeps the delivered records and stops cleanly', async () => {
    const client = fakeClient({ '510k': range(300, make510k) });
    const sink = fakeSink();
    const state = initState({});
    const persisted = [];
    const { totals } = await run({
        raw: { datasets: ['510k'], maxItems: 300 },
        client,
        state,
        sink: {
            ...sink,
            charge: async (opts) => {
                await sink.charge(opts); // the platform debited...
                throw new Error('socket hang up'); // ...but the response was lost
            },
        },
        persist: async (st) => persisted.push(structuredClone(st)),
    });
    // The billed batch is in the dataset and recorded as delivered, so a resume never re-bills it.
    assert.equal(sink.items.length, 100);
    assert.equal(totals.pushed, 100);
    assert.equal(Object.keys(state.seen).length, 100);
    assert.equal(state.cursors['510k'].skip, 100);
    assert.match(totals.chargeError, /socket hang up/);
    // No further fetch, write or charge after the failure; progress saved immediately.
    assert.equal(client.calls.length, 1);
    assert.equal(sink.batches.length, 1);
    // Write-ahead announcement, then the post-charge save that keeps the batch pending so a
    // resurrect settles it with the same idempotency key.
    assert.equal(persisted[0].pending.keys.length, 100);
    assert.equal(persisted[0].counters.pushed, 0);
    assert.equal(persisted.at(-1).pending.idempotencyKey, sink.chargeCalls[0].idempotencyKey);
    assert.equal(persisted.at(-1).counters.pushed, 100);
});

test('a charge error that never debited still delivers the record and bills $0', async () => {
    const sink = fakeSink();
    const { totals } = await run({
        raw: { datasets: ['510k'] },
        client: fakeClient({ '510k': range(3, make510k) }),
        sink: { ...sink, charge: async () => { throw new Error('charge API 500'); } },
    });
    assert.equal(sink.items.length, 3);
    assert.equal(sink.charged, 0);
    assert.equal(totals.charged, 0);
    assert.equal(totals.chargeError, 'charge API 500');
});

test('transient pushData errors are retried and the batch is billed exactly once', async () => {
    const sink = flakySink({ failures: PUSH_MAX_ATTEMPTS - 1 });
    const { totals } = await run({ raw: { datasets: ['510k'] }, client: fakeClient({ '510k': range(5, make510k) }), sink });
    assert.deepEqual(sink.calls, ['push:5', 'push:5', 'push:5', 'charge:5']);
    assert.equal(sink.items.length, 5);
    assert.equal(sink.charged, 5);
    assert.equal(totals.pushed, 5);
    assert.equal(totals.chargeError, null);
});

test('exhausted pushData retries fail the run with nothing charged or marked delivered', async () => {
    const sink = flakySink({ failures: PUSH_MAX_ATTEMPTS });
    const state = initState({});
    await assert.rejects(
        run({ raw: { datasets: ['510k'] }, client: fakeClient({ '510k': range(5, make510k) }), sink, state }),
        /storage 503/,
    );
    assert.deepEqual(sink.calls, ['push:5', 'push:5', 'push:5']);
    assert.equal(sink.charged, 0);
    assert.deepEqual(state.seen, {});
    assert.equal(state.counters.pushed, 0);
});

test('permanent pushData errors are not retried', async () => {
    const sink = flakySink({ failures: 1, error: Object.assign(new Error('invalid item'), { statusCode: 400 }) });
    await assert.rejects(run({ raw: { datasets: ['510k'] }, client: fakeClient({ '510k': range(2, make510k) }), sink }), /invalid item/);
    assert.deepEqual(sink.calls, ['push:2']);
    assert.equal(sink.charged, 0);
});

test('pushWithRetry uses short bounded exponential backoff', async () => {
    const sleeps = [];
    let calls = 0;
    const result = await pushWithRetry(async () => {
        calls += 1;
        if (calls < 3) throw transient();
        return 'ok';
    }, [], { sleep: async (ms) => sleeps.push(ms), random: () => 0.5 });
    assert.equal(result, 'ok');
    assert.equal(calls, 3);
    assert.deepEqual(sleeps, [250, 500]);

    const exhausted = [];
    await assert.rejects(pushWithRetry(async () => { throw transient('down'); }, [], {
        sleep: async (ms) => exhausted.push(ms), random: () => 1,
    }), /down/);
    assert.equal(exhausted.length, PUSH_MAX_ATTEMPTS - 1);
    assert.ok(exhausted.every((ms) => ms <= 2500), String(exhausted));
});

test('transient storage errors are told apart from permanent ones', () => {
    for (const status of [408, 429, 500, 502, 503, 504]) assert.ok(isTransientStorageError({ statusCode: status }), String(status));
    for (const status of [400, 401, 403, 404, 413]) assert.ok(!isTransientStorageError({ statusCode: status }), String(status));
    assert.ok(isTransientStorageError(Object.assign(new Error('reset'), { code: 'ECONNRESET' })));
    assert.ok(!isTransientStorageError(new TypeError('bad item')));
});

test('charge idempotency keys are deterministic per batch and scoped to the run', () => {
    const fetchedAt = '2026-12-09T00:00:00.000Z';
    const a = [make510k(1), make510k(2)].map((r) => normalizeRecord('510k', r, { fetchedAt }));
    const b = [make510k(3)].map((r) => normalizeRecord('510k', r, { fetchedAt }));
    const key = chargeIdempotencyKey(a, 'run123');
    assert.equal(key, chargeIdempotencyKey([...a].reverse(), 'run123'));
    assert.notEqual(key, chargeIdempotencyKey(b, 'run123'));
    assert.notEqual(key, chargeIdempotencyKey(a, 'run456'));
    assert.ok(key.startsWith(`run123-${CHARGE_EVENT_NAME}-2-`));
    assert.ok(key.length <= 100);
});

test('every charge carries a unique idempotency key and the platform dedupes repeats', async () => {
    const { sink } = await run({ raw: { datasets: ['510k'], maxItems: 250 }, client: fakeClient({ '510k': range(250, make510k) }), runId: 'r1' });
    const keys = sink.chargeCalls.map((c) => c.idempotencyKey);
    assert.equal(keys.length, 3);
    assert.equal(new Set(keys).size, 3);
    assert.ok(keys.every((k) => k.startsWith('r1-')));
    // Replaying a charge with the same key bills nothing more.
    await sink.charge(sink.chargeCalls[0]);
    assert.equal(sink.charged, 250);
});

test('zero matches and upstream errors make no charge call at all', async () => {
    const empty = await run({ raw: { datasets: ['510k', 'recall'] }, client: fakeClient({}) });
    assert.equal(empty.sink.chargeCalls.length, 0);
    assert.equal(empty.sink.charged, 0);

    const down = await run({
        raw: { datasets: ['510k', 'recall'] },
        client: fakeClient({}, { fail: { '510k': new UpstreamError('HTTP 500'), recall: new UpstreamError('HTTP 503') } }),
    });
    assert.equal(down.sink.chargeCalls.length, 0);
    assert.equal(down.totals.pushed + down.sink.charged, 0);
    assert.equal(down.totals.failedDatasets.length, 2);
});

test('non-PPE runs never call charge', async () => {
    const { sink, totals } = await run({ raw: { datasets: ['recall'] }, client: fakeClient({ recall: range(4, makeRecall) }), isPpe: false });
    assert.equal(sink.items.length, 4);
    assert.equal(sink.chargeCalls.length, 0);
    assert.equal(totals.charged, 0);
});

test('OUTPUT.charged is the exact custom-event count, never merged with synthetic events', () => {
    const counts = { [CHARGE_EVENT_NAME]: 42, 'apify-default-dataset-item': 42, 'apify-actor-start': 1 };
    const chargingManager = { getChargedEventCount: (name) => counts[name] ?? 0 };
    const totals = {
        pushed: 42, charged: 84, byType: { '510k': 42 }, failedDatasets: [], chargeError: null,
    };
    const summary = buildSummary({
        totals, isPpe: true, chargingManager, client: { stats: { requests: 3, retries: 1 } }, startedAt: 0, now: () => 1000,
    });
    assert.equal(summary.charged, 42);
    assert.equal(summary.chargeEvent, CHARGE_EVENT_NAME);
    assert.equal(summary.chargeError, null);
    assert.equal(summary.openFdaRequests, 3);
    assert.equal(summary.elapsedMs, 1000);

    const free = buildSummary({ totals, isPpe: false, chargingManager, startedAt: 0 });
    assert.equal(free.charged, 0);

    const failed = buildSummary({ totals: { ...totals, chargeError: 'boom' }, isPpe: true, chargingManager, startedAt: 0 });
    assert.equal(failed.chargeError, 'boom');
});
