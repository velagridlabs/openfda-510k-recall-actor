import test from 'node:test';
import assert from 'node:assert/strict';
import { UpstreamError, createOpenFdaClient } from '../src/client.js';
import {
    initState, queryFingerprint, reconcileState, runPipeline,
} from '../src/pipeline.js';
import { STATE_KEY } from '../src/main.js';
import { createSerialPersister } from '../src/run_state.js';
import {
    fakeClient, fakeSink, input, make510k, makeEnforcement, makeRecall, notFound,
} from './helpers.js';

const range = (n, make, from = 1) => Array.from({ length: n }, (_, i) => make(from + i));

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

test('maxItems is shared between datasets', async () => {
    const client = fakeClient({ '510k': range(500, make510k), recall: range(500, makeRecall) });
    const { totals, sink } = await run({ raw: { maxItems: 11 }, client });
    assert.equal(sink.items.length, 11);
    assert.equal(sink.charged, 11);
    assert.equal(totals.byType['510k'] + totals.byType.recall, 11);
    assert.ok(totals.byType['510k'] >= 5 && totals.byType.recall >= 5);
    assert.ok(totals.itemLimitReached);
});

test('a short dataset leaves its share to the others', async () => {
    const client = fakeClient({ '510k': range(2, make510k), recall: range(50, makeRecall) });
    const { totals } = await run({ raw: { maxItems: 20 }, client });
    assert.deepEqual(totals.byType, { '510k': 2, recall: 18 });
});

test('pages through large result sets without gaps', async () => {
    const client = fakeClient({ '510k': range(1234, make510k) });
    const { sink, totals } = await run({ raw: { datasets: ['510k'], maxItems: 5000 }, client });
    assert.equal(sink.items.length, 1234);
    assert.equal(new Set(sink.items.map((i) => i.recordId)).size, 1234);
    assert.deepEqual(client.calls.map((c) => c.skip), [0, 500, 1000]);
    assert.ok(!totals.itemLimitReached);
    assert.ok(sink.batches.every((n) => n <= 100));
});

test('zero matches push and charge nothing', async () => {
    const client = createOpenFdaClient({ fetchImpl: async () => notFound(), minIntervalMs: 0 });
    const { totals, sink } = await run({ raw: { datasets: ['510k', 'recall', 'enforcement'] }, client });
    assert.equal(sink.items.length, 0);
    assert.equal(sink.charged, 0);
    assert.deepEqual(totals.failedDatasets, []);
    assert.deepEqual(totals.totalMatches, { '510k': 0, recall: 0, enforcement: 0 });
});

test('duplicates are delivered and billed once, per record type', async () => {
    const client = fakeClient({
        recall: [makeRecall(1), makeRecall(1), makeRecall(2)],
        enforcement: [makeEnforcement(1), makeEnforcement(1)],
    });
    const { totals, sink } = await run({ raw: { datasets: ['recall', 'enforcement'] }, client });
    assert.deepEqual(sink.items.map((i) => `${i.recordType}:${i.recordId}`).sort(), [
        'enforcement:Z-0001-2026', 'recall:Z-0001-2026', 'recall:Z-0002-2026',
    ]);
    assert.equal(sink.charged, 3);
    assert.equal(totals.duplicatesSkipped, 2);
});

test('PPE budget stop: no push, charge or fetch beyond the budget', async () => {
    const client = fakeClient({ '510k': range(5000, make510k) });
    const { totals, sink } = await run({
        raw: { datasets: ['510k'], maxItems: 1000 }, client, sink: fakeSink({ budget: 7 }),
    });
    assert.equal(sink.items.length, 7);
    assert.equal(sink.charged, 7);
    assert.ok(totals.chargeLimitReached);
    assert.equal(client.calls.length, 1);
    assert.equal(client.calls[0].limit, 7);
});

test('a zero budget fetches and pushes nothing', async () => {
    const client = fakeClient({ '510k': range(5, make510k) });
    const { totals, sink } = await run({ client, sink: fakeSink({ budget: 0 }) });
    assert.equal(client.calls.length, 0);
    assert.equal(sink.items.length, 0);
    assert.ok(totals.chargeLimitReached);
});

test('the platform reporting the limit stops the run', async () => {
    const client = fakeClient({ '510k': range(500, make510k) });
    let charges = 0;
    const items = [];
    const { totals } = await run({
        raw: { datasets: ['510k'], maxItems: 500 },
        client,
        sink: {
            getRemainingBudget: () => Infinity,
            pushData: async (records) => { items.push(...records); },
            charge: async () => {
                charges += 1;
                return { chargedCount: 3, eventChargeLimitReached: true };
            },
        },
    });
    assert.equal(charges, 1);
    // Written records stay delivered (never lost); only the reported count is billed.
    assert.equal(totals.pushed, items.length);
    assert.equal(totals.charged, 3);
    assert.ok(totals.chargeLimitReached);
});

test('non-PPE runs push without charging', async () => {
    const client = fakeClient({ '510k': range(3, make510k) });
    const { totals } = await run({ raw: { datasets: ['510k'] }, client, isPpe: false });
    assert.equal(totals.pushed, 3);
    assert.equal(totals.charged, 0);
});

test('recall class is joined from enforcement', async () => {
    const client = fakeClient({ recall: range(3, makeRecall) }, { classes: { 'Z-0001-2026': 'Class I' } });
    const { sink } = await run({ raw: { datasets: ['recall'] }, client });
    assert.deepEqual(sink.items.map((i) => i.recallClass), ['Class I', null, null]);
    assert.equal(sink.items[1].details.recallClassLookup, 'not_listed');
});

test('recall class filter delivers and bills only matching recalls, across pages', async () => {
    const classes = Object.fromEntries(range(300, makeRecall).map((r, i) => [r.product_res_number, i % 50 ? 'Class II' : 'Class I']));
    const client = fakeClient({ recall: range(300, makeRecall) }, { classes });
    const { totals, sink } = await run({ raw: { datasets: ['recall'], recallClasses: ['Class I'], maxItems: 10 }, client });
    assert.equal(sink.items.length, 6);
    assert.equal(sink.charged, 6);
    assert.equal(totals.filteredOut, 294);
    assert.ok(sink.items.every((i) => i.recallClass === 'Class I'));
});

test('filtered rows do not cost a dataset its turn', async () => {
    const classes = Object.fromEntries(range(100, makeRecall).map((r, i) => [r.product_res_number, i % 5 ? 'Class II' : 'Class I']));
    const client = fakeClient({ recall: range(100, makeRecall), enforcement: range(100, makeEnforcement) }, { classes });
    const { totals } = await run({
        raw: { datasets: ['recall', 'enforcement'], recallClasses: ['Class I'], maxItems: 20 }, client,
    });
    assert.deepEqual(totals.byType, { recall: 10, enforcement: 10 });
});

test('a failed class lookup keeps records unfiltered runs, but fails a class-filtered dataset', async () => {
    const fail = { lookup: new UpstreamError('down') };
    const plain = await run({ raw: { datasets: ['recall'] }, client: fakeClient({ recall: range(2, makeRecall) }, { fail }) });
    assert.equal(plain.sink.items.length, 2);
    assert.equal(plain.sink.items[0].details.recallClassLookup, 'unavailable');

    const filtered = await run({
        raw: { datasets: ['recall'], recallClasses: ['Class I'] },
        client: fakeClient({ recall: range(2, makeRecall) }, { fail }),
    });
    assert.equal(filtered.sink.items.length, 0);
    assert.equal(filtered.totals.failedDatasets[0].dataset, 'recall');
});

test('one failing dataset does not lose the others and bills nothing for itself', async () => {
    const client = fakeClient({ recall: range(4, makeRecall) }, { fail: { '510k': new UpstreamError('HTTP 500') } });
    const { totals, sink } = await run({ client });
    assert.equal(sink.charged, 4);
    assert.deepEqual(totals.failedDatasets, [{ dataset: '510k', error: 'HTTP 500' }]);
});

test('stops at the 25000 paging window and says so', async () => {
    const client = fakeClient({ '510k': range(26_000, make510k) });
    const state = initState({});
    const parsed = input({ datasets: ['510k'], maxItems: 25_000 });
    // Resume close to the end of the window.
    state.fingerprint = queryFingerprint(parsed, parsed.datasets);
    state.cursors['510k'] = { skip: 24_900, done: false };
    const { totals } = await run({ raw: { datasets: ['510k'], maxItems: 25_000 }, client, state });
    assert.equal(totals.pushed, 100);
    assert.ok(client.calls.every((c) => c.skip + c.limit <= 25_000));
    assert.deepEqual(totals.truncatedDatasets, ['510k']);
});

test('RUN_STATE resume after migration continues without repeats or double billing', async () => {
    const rows = { '510k': range(300, make510k), recall: range(300, makeRecall) };
    const store = new Map();
    const raw = { maxItems: 450 };

    // First container: stops after two batches, as if migrated.
    const first = fakeSink();
    const state = initState({});
    const persister = createSerialPersister({ write: async (v) => store.set(STATE_KEY, v), snapshot: () => state });
    await run({
        raw, client: fakeClient(rows), sink: first, state, persist: persister.flush, shouldStop: () => first.batches.length >= 2,
    });
    assert.equal(first.items.length, 200);

    // Second container: same dataset, state restored from the key-value store.
    const restored = initState(structuredClone(store.get(STATE_KEY)));
    reconcileState(restored, first.items);
    const client = fakeClient(rows);
    const second = fakeSink();
    const { totals } = await run({ raw, client, sink: second, state: restored });
    const keys = [...first.items, ...second.items].map((i) => `${i.recordType}:${i.recordId}`);
    assert.equal(keys.length, 450);
    assert.equal(new Set(keys).size, 450);
    assert.equal(totals.pushed, 450);
    assert.equal(client.calls.filter((c) => c.dataset === '510k')[0].skip, 100);
});

test('a stale RUN_STATE is repaired from the dataset', async () => {
    const rows = { '510k': range(10, make510k) };
    const first = await run({ raw: { datasets: ['510k'], maxItems: 6 }, client: fakeClient(rows) });
    // State was never saved: only the dataset survives.
    const state = reconcileState({}, first.sink.items);
    const second = await run({ raw: { datasets: ['510k'] }, client: fakeClient(rows), state });
    assert.equal(second.sink.items.length, 4);
    assert.equal(second.totals.pushed, 10);
});

test('re-skipping delivered rows after lost state uses full pages, not many tiny ones', async () => {
    const rows = { '510k': range(1000, make510k) };
    const state = reconcileState({}, rows['510k'].slice(0, 900).map((r) => ({ recordType: '510k', recordId: r.k_number })));
    const client = fakeClient(rows);
    const { totals } = await run({ raw: { datasets: ['510k'], maxItems: 905 }, client, state });
    assert.equal(totals.pushed, 905);
    assert.ok(client.calls.length <= 4, `${client.calls.length} requests`);
});

test('cursors reset when the query changes, delivered records stay deduplicated', async () => {
    const rows = { '510k': range(5, make510k) };
    const first = await run({ raw: { datasets: ['510k'] }, client: fakeClient(rows) });
    const client = fakeClient(rows);
    const second = await run({ raw: { datasets: ['510k'], applicants: ['Maersk'] }, client, state: first.state });
    assert.equal(client.calls[0].skip, 0);
    assert.equal(second.sink.items.length, 0);
});

test('the serial persister never lets an older snapshot land last and coalesces queued writes', async () => {
    const writes = [];
    const state = { n: 1 };
    let release;
    const gate = new Promise((r) => { release = r; });
    const persister = createSerialPersister({
        write: async (v) => { await gate; writes.push(v.n); },
        snapshot: () => state,
    });
    const first = persister.flush();
    await new Promise((r) => { setImmediate(r); }); // the first write has started (snapshot n=1)
    state.n = 2;
    const second = persister.flush();
    state.n = 3;
    const third = persister.flush(); // shares the queued second write
    release();
    await Promise.all([first, second, third]);
    // Writes never overlap and a queued write snapshots the latest state when it starts.
    assert.deepEqual(writes, [1, 3]);
    assert.equal(second, third);
});

test('a push failure is fatal and does not mark records as delivered', async () => {
    const state = initState({});
    await assert.rejects(run({
        raw: { datasets: ['510k'] },
        client: fakeClient({ '510k': range(3, make510k) }),
        state,
        sink: { getRemainingBudget: () => Infinity, pushData: async () => { throw new Error('storage down'); } },
    }), /storage down/);
    assert.deepEqual(state.seen, {});
    assert.equal(state.cursors['510k'].skip, 0);
});
