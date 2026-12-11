/**
 * T-030 delta mode: multi-run change tracking through a named key-value store, billing only "new"
 * and "updated" records, and crash safety (kill -9 at every I/O step + resurrect) on top of T-036.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    DEFAULT_SHARD_COUNT, DELTA_TRACKED_FIELDS, DeltaStateError, MANIFEST_KEY, classifyRecord, createDeltaTracker,
    fieldHashes, shardKey, shardOf,
} from '../src/delta.js';
import { STATE_KEY, SUMMARY_KEY } from '../src/main.js';
import { dedupeKey, normalizeRecord } from '../src/normalize.js';
import { PUSH_BATCH_SIZE, initState, runPipeline } from '../src/pipeline.js';
import {
    RAW_510K, RAW_RECALL, fakeClient, fakeSink, input, make510k, makeEnforcement, makeRecall,
} from './helpers.js';
import {
    createAccount, createRun, namedStore, runSegment, runToCompletion, storedFingerprints,
} from './platform.js';

const STORE = 'qa-delta-store';
const range = (n, make, from = 1) => Array.from({ length: n }, (_, i) => make(from + i));
const RAW = { datasets: ['510k', 'recall'], maxItems: 25_000, deltaMode: true, stateStoreName: STORE };
const ROWS = () => ({ '510k': range(120, make510k), recall: range(130, makeRecall) });
const N = 250;
const at = { fetchedAt: '2026-12-11T00:00:00.000Z' };

function assertRunExactlyOnce(run, expectedRows) {
    const keys = run.dataset.map(dedupeKey);
    assert.equal(new Set(keys).size, keys.length, '0 duplicate dataset rows');
    assert.equal(keys.length, expectedRows, 'every changed record delivered');
    assert.equal(run.billed, keys.length, 'one billed event per delivered row (0 duplicate charges)');
    assert.equal(run.kv.get(STATE_KEY).pending, null, 'no unconfirmed batch left');
    const output = run.kv.get(SUMMARY_KEY);
    assert.equal(output.charged, run.billed, 'OUTPUT.charged equals the platform-billed count');
    assert.equal(output.pushed, keys.length);
}

// ---------------------------------------------------------------------------------------------
// Fingerprints

test('fingerprints: per-field fixed-width hashes, whitespace-insensitive, null equals missing', () => {
    const r = normalizeRecord('recall', RAW_RECALL, at);
    const hashes = fieldHashes(r);
    assert.equal(hashes.length, DELTA_TRACKED_FIELDS.recall.length);
    assert.ok(hashes.every((h) => h.length === 8));
    const spaced = normalizeRecord('recall', { ...RAW_RECALL, reason_for_recall: '  A hole may   develop in the bellows. ' }, at);
    assert.deepEqual(fieldHashes(spaced), hashes);
    // fetchedAt and untracked fields never count as a change
    const refetched = normalizeRecord('recall', { ...RAW_RECALL, code_info: 'Lot 9' }, { fetchedAt: '2030-01-01T00:00:00Z' });
    assert.equal(classifyRecord(refetched, hashes.join('')).changeType, 'unchanged');
});

test('classify: new, unchanged and updated with exact changedFields', () => {
    const base = normalizeRecord('recall', RAW_RECALL, at);
    const first = classifyRecord(base, undefined);
    assert.equal(first.changeType, 'new');
    assert.deepEqual(first.changedFields, []);
    assert.equal(classifyRecord(base, first.fingerprint).changeType, 'unchanged');

    const terminated = normalizeRecord('recall', {
        ...RAW_RECALL, recall_status: 'Terminated', event_date_terminated: '2026-12-01',
    }, at);
    const verdict = classifyRecord(terminated, first.fingerprint);
    assert.equal(verdict.changeType, 'updated');
    assert.deepEqual(verdict.changedFields, ['status', 'details.dateTerminated']);

    const classified = { ...base, recallClass: 'Class I' };
    assert.deepEqual(classifyRecord(classified, first.fingerprint).changedFields, ['recallClass']);

    const k = normalizeRecord('510k', RAW_510K, at);
    const kfp = classifyRecord(k, undefined).fingerprint;
    const decision = normalizeRecord('510k', { ...RAW_510K, decision_code: 'SESU', decision_description: 'Substantially Equivalent - With Limitations' }, at);
    assert.deepEqual(classifyRecord(decision, kfp).changedFields, ['status', 'details.decisionCode']);
});

test('classify: a recall class that could not be looked up is not a change (and is kept)', () => {
    const known = { ...normalizeRecord('recall', RAW_RECALL, at), recallClass: 'Class II' };
    known.details.recallClassLookup = 'enforcement';
    const stored = classifyRecord(known, undefined).fingerprint;
    const unavailable = { ...normalizeRecord('recall', RAW_RECALL, at), recallClass: null };
    unavailable.details.recallClassLookup = 'unavailable';
    const verdict = classifyRecord(unavailable, stored);
    assert.equal(verdict.changeType, 'unchanged');
    assert.equal(verdict.fingerprint, stored, 'the delivered class is kept');
});

test('classify: fingerprints written with an older tracked-field list do not re-flag records', async () => {
    const record = normalizeRecord('recall', RAW_RECALL, at);
    const hashes = fieldHashes(record);
    const oldFields = DELTA_TRACKED_FIELDS.recall.slice(0, 3);
    const key = dedupeKey(record);
    const store = new Map([[shardKey(shardOf(key)), { format: 1, fields: { recall: oldFields }, fp: { [key]: hashes.slice(0, 3).join('') } }]]);
    const tracker = createDeltaTracker({
        store: { getValue: async (k) => store.get(k) ?? null, setValue: async (k, v) => { store.set(k, v); } },
        storeName: STORE,
        state: initState({}),
    });
    await tracker.load();
    assert.equal(tracker.classify(record).changeType, 'unchanged');
    const changed = normalizeRecord('recall', { ...RAW_RECALL, recall_status: 'Terminated' }, at);
    assert.deepEqual(tracker.classify(changed).changedFields, ['status']);
});

test('tracker: corrupt or newer-format state fails closed with DeltaStateError (never re-bills everything)', async () => {
    const make = (entries) => {
        const store = new Map(entries);
        return createDeltaTracker({
            store: { getValue: async (k) => store.get(k) ?? null, setValue: async () => { throw new Error('must not write'); } },
            storeName: STORE,
            state: initState({}),
        });
    };
    await assert.rejects(make([[shardKey(3), 'garbage']]).load(), DeltaStateError);
    await assert.rejects(make([[shardKey(0), { format: 99, fp: {} }]]).load(), DeltaStateError);
    await assert.rejects(make([[MANIFEST_KEY, { format: 99 }]]).load(), DeltaStateError);
    await assert.rejects(make([[MANIFEST_KEY, 'x']]).load(), DeltaStateError);
});

test('tracker: flush is read-merge-write, so a concurrent run\'s fingerprints are kept', async () => {
    const store = new Map();
    const kv = { getValue: async (k) => store.get(k) ?? null, setValue: async (k, v) => { store.set(k, structuredClone(v)); } };
    const a = createDeltaTracker({ store: kv, storeName: STORE, state: initState({}) });
    const b = createDeltaTracker({ store: kv, storeName: STORE, state: initState({}) });
    await a.load();
    await b.load();
    const ra = normalizeRecord('510k', make510k(1), at);
    const rb = normalizeRecord('510k', make510k(2), at);
    a.commit(dedupeKey(ra), a.classify(ra).fingerprint);
    b.commit(dedupeKey(rb), b.classify(rb).fingerprint);
    await a.flush();
    await b.flush();
    const all = {};
    for (const [k, v] of store) if (k.startsWith('FINGERPRINTS-')) Object.assign(all, v.fp);
    assert.deepEqual(Object.keys(all).sort(), ['510k:K000001', '510k:K000002']);
    assert.equal(store.get(MANIFEST_KEY).shardCount, DEFAULT_SHARD_COUNT);
});

// ---------------------------------------------------------------------------------------------
// Pipeline-level behaviour

test('pipeline: without deltaMode every record is a billed snapshot (backward compatible)', async () => {
    const parsed = input({ datasets: ['510k'], maxItems: 30 });
    const sink = fakeSink();
    const totals = await runPipeline({
        input: parsed, datasets: parsed.datasets, state: initState({}), client: fakeClient({ '510k': range(30, make510k) }),
        isPpe: true, pushData: sink.pushData, charge: sink.charge, getRemainingBudget: sink.getRemainingBudget,
    });
    assert.equal(sink.items.length, 30);
    assert.equal(sink.charged, 30);
    assert.ok(sink.items.every((r) => r.changeType === 'snapshot' && r.changedFields.length === 0));
    assert.equal(totals.deltaSkippedUnchanged, 0);
});

test('pipeline: unchanged records do not use up maxItems; the next changed records are delivered', async () => {
    const account = createAccount();
    const rows = { '510k': range(50, make510k) };
    const raw = { ...RAW, datasets: ['510k'], maxItems: 20 };
    await runToCompletion(createRun(account), { raw, rows });
    const second = createRun(account);
    await runToCompletion(second, { raw, rows });
    // The first 20 are unchanged ($0, skipped), the next 20 are new to the store.
    assert.deepEqual(second.dataset.map((r) => r.recordId), range(20, (n) => `K${String(n).padStart(6, '0')}`, 21));
    assert.equal(second.kv.get(SUMMARY_KEY).delta.skippedUnchangedCount, 20);
    assert.equal(second.billed, 20);
});

// ---------------------------------------------------------------------------------------------
// Multi-run sequence (Definition of Done #1)

test('multi-run delta sequence: N new -> 0 unchanged ($0) -> exactly 1 updated with changedFields', async () => {
    const account = createAccount();
    const rows = ROWS();

    // Run 1: everything is new.
    const run1 = createRun(account);
    await runToCompletion(run1, { raw: RAW, rows });
    assertRunExactlyOnce(run1, N);
    assert.ok(run1.dataset.every((r) => r.changeType === 'new' && r.changedFields.length === 0));
    const out1 = run1.kv.get(SUMMARY_KEY);
    assert.deepEqual(out1.delta, {
        enabled: true,
        stateStoreName: STORE,
        newCount: N,
        updatedCount: 0,
        skippedUnchangedCount: 0,
        trackedKeysTotal: N,
        persistError: null,
    });
    assert.equal(out1.deltaSkippedUnchanged, 0);
    assert.equal(Object.keys(storedFingerprints(account, STORE)).length, N);

    // Run 2: identical data -> nothing delivered, nothing billed.
    const run2 = createRun(account);
    await runToCompletion(run2, { raw: RAW, rows });
    assert.equal(run2.dataset.length, 0);
    assert.equal(run2.billed, 0);
    assert.equal(run2.chargeRequests.length, 0, 'no charge call at all');
    const out2 = run2.kv.get(SUMMARY_KEY);
    assert.equal(out2.charged, 0);
    assert.equal(out2.deltaSkippedUnchanged, N);
    assert.equal(out2.delta.skippedUnchangedCount, N);
    assert.equal(out2.delta.newCount + out2.delta.updatedCount, 0);
    assert.equal(out2.delta.trackedKeysTotal, N);

    // Run 3: one recall was terminated upstream.
    const mutated = { ...rows, recall: rows.recall.map((r) => (r.product_res_number === 'Z-0042-2026'
        ? { ...r, recall_status: 'Terminated', event_date_terminated: '2026-12-10' }
        : r)) };
    const run3 = createRun(account);
    await runToCompletion(run3, { raw: RAW, rows: mutated });
    assertRunExactlyOnce(run3, 1);
    const [updated] = run3.dataset;
    assert.equal(updated.recordId, 'Z-0042-2026');
    assert.equal(updated.changeType, 'updated');
    assert.deepEqual(updated.changedFields, ['status', 'details.dateTerminated']);
    assert.equal(updated.status, 'Terminated');
    const out3 = run3.kv.get(SUMMARY_KEY);
    assert.equal(out3.charged, 1);
    assert.equal(out3.delta.updatedCount, 1);
    assert.equal(out3.delta.skippedUnchangedCount, N - 1);

    // Run 4: the same mutated data again -> the new state was stored, nothing re-delivered.
    const run4 = createRun(account);
    await runToCompletion(run4, { raw: RAW, rows: mutated });
    assert.equal(run4.dataset.length + run4.billed, 0);

    // Run 5: a late recall class (joined from enforcement) and one brand-new record.
    const run5 = createRun(account);
    await runToCompletion(run5, {
        raw: RAW,
        rows: { ...mutated, recall: [...mutated.recall, makeRecall(999)] },
        classes: { 'Z-0007-2026': 'Class I' },
    });
    assertRunExactlyOnce(run5, 2);
    const byId = Object.fromEntries(run5.dataset.map((r) => [r.recordId, r]));
    assert.equal(byId['Z-0999-2026'].changeType, 'new');
    assert.equal(byId['Z-0007-2026'].changeType, 'updated');
    assert.deepEqual(byId['Z-0007-2026'].changedFields, ['recallClass']);
    assert.equal(run5.kv.get(SUMMARY_KEY).delta.trackedKeysTotal, N + 1);
});

test('separate state stores track independently; non-PPE delta runs also persist fingerprints', async () => {
    const account = createAccount();
    const rows = { '510k': range(10, make510k) };
    await runToCompletion(createRun(account), { raw: { ...RAW, datasets: ['510k'] }, rows, isPpe: false });
    assert.equal(Object.keys(storedFingerprints(account, STORE)).length, 10);
    const other = createRun(account);
    await runToCompletion(other, { raw: { ...RAW, datasets: ['510k'], stateStoreName: 'other-pipeline' }, rows });
    assert.equal(other.dataset.length, 10, 'a different store has its own history');
});

// ---------------------------------------------------------------------------------------------
// Crash safety with deltaMode (Definition of Done #1, T-036 preserved)

/**
 * Invariant checked on every named-store write while a run is alive: a fingerprint is in the store
 * only for a record that is in the dataset (of this run or of an earlier, completed one).
 */
function guardStore(account, run, earlier = new Set()) {
    return (key, value) => {
        if (!key.startsWith('FINGERPRINTS-')) return;
        const delivered = new Set(run.dataset.map(dedupeKey));
        for (const fpKey of Object.keys(value.fp)) {
            assert.ok(delivered.has(fpKey) || earlier.has(fpKey), `undelivered ${fpKey} marked as seen`);
        }
    };
}

async function killThenResurrect(account, { killAt, raw = RAW, rows, earlier }) {
    const run = createRun(account);
    const hooks = { afterStoreSet: guardStore(account, run, earlier) };
    const first = await runSegment(run, { raw, rows, killAt, hooks });
    const { segments } = await runToCompletion(run, { raw, rows, hooks });
    return { run, first, segments };
}

test('deltaMode: kill -9 at every I/O step of a first run, then resurrect: exactly once, nothing silently skipped', async () => {
    const rows = { '510k': range(110, make510k), recall: range(110, makeRecall) };
    const expected = 220;
    // Reference run: how many I/O steps a full run takes.
    const reference = createRun(createAccount());
    const ref = await runSegment(reference, { raw: RAW, rows });
    assert.equal(ref.finished, true);
    const total = ref.proc.steps();
    assert.ok(total > 60, String(total));

    for (let killAt = 1; killAt <= total; killAt += 1) {
        const account = createAccount();
        const { run, first } = await killThenResurrect(account, { killAt, rows });
        assert.equal(first.finished, false, `killed at step ${killAt}`);
        assertRunExactlyOnce(run, expected);
        assert.ok(run.dataset.every((r) => r.changeType === 'new'));
        // 0 lost updates: the store holds exactly the delivered records with their fingerprints.
        const stored = storedFingerprints(account, STORE);
        assert.deepEqual(Object.keys(stored).sort(), run.dataset.map(dedupeKey).sort(), `store after kill at ${killAt}`);
        // and the next scheduled run on identical data delivers and bills nothing.
        const next = createRun(account);
        await runToCompletion(next, { raw: RAW, rows });
        assert.equal(next.dataset.length + next.billed, 0, `follow-up run after kill at ${killAt}`);
        assert.equal(next.kv.get(SUMMARY_KEY).delta.skippedUnchangedCount, expected);
    }
});

test('deltaMode: kill -9 at every I/O step of an incremental run: only the changed records, each once', async () => {
    const base = { '510k': range(60, make510k), recall: range(160, makeRecall) };
    const changedIds = new Set(['Z-0003-2026', 'Z-0050-2026', 'Z-0101-2026', 'Z-0150-2026']);
    const mutated = {
        ...base,
        recall: [...base.recall.map((r) => (changedIds.has(r.product_res_number) ? { ...r, recall_status: 'Terminated' } : r)),
            ...range(150, makeRecall, 500)],
    };
    const expected = changedIds.size + 150;

    const seed = async () => {
        const account = createAccount();
        await runToCompletion(createRun(account), { raw: RAW, rows: base });
        return account;
    };
    const referenceAccount = await seed();
    const ref = await runSegment(createRun(referenceAccount), { raw: RAW, rows: mutated });
    const total = ref.proc.steps();

    for (let killAt = 1; killAt <= total; killAt += 1) {
        const account = await seed();
        const earlier = new Set(Object.keys(storedFingerprints(account, STORE)));
        const { run } = await killThenResurrect(account, { killAt, rows: mutated, earlier });
        assertRunExactlyOnce(run, expected);
        const updated = run.dataset.filter((r) => r.changeType === 'updated');
        assert.deepEqual(updated.map((r) => r.recordId).sort(), [...changedIds].sort(), `kill at ${killAt}`);
        assert.ok(updated.every((r) => JSON.stringify(r.changedFields) === '["status"]'));
        assert.equal(run.dataset.filter((r) => r.changeType === "new").length, 150, `kill at ${killAt}: ${JSON.stringify(run.dataset.map((r) => [r.recordId, r.changeType]))}`);
        const output = run.kv.get(SUMMARY_KEY);
        assert.equal(output.delta.newCount, 150, `kill at ${killAt} ${JSON.stringify(run.kv.get(STATE_KEY).counters)}`);
        assert.equal(output.delta.updatedCount, changedIds.size);
        assert.equal(output.delta.skippedUnchangedCount, 220 - changedIds.size);
        const next = createRun(account);
        await runToCompletion(next, { raw: RAW, rows: mutated });
        assert.equal(next.dataset.length + next.billed, 0, `follow-up after kill at ${killAt}`);
    }
});

test('deltaMode: kill after the rows landed but before the charge and any store write: billed once, then stored', async () => {
    const account = createAccount();
    const rows = ROWS();
    const run = createRun(account);
    let pushes = 0;
    let announced = null;
    const first = await runSegment(run, {
        raw: RAW,
        rows,
        deltaFlushIntervalMs: 60_000, // no store write before the kill
        hooks: {
            afterSetValue: (key, value) => { if (key === STATE_KEY && value.pending) announced = value.pending; },
            afterPush: (_r, proc) => { if ((pushes += 1) === 2) proc.kill(); },
        },
    });
    assert.equal(first.finished, false);
    assert.equal(Object.keys(announced.fingerprints).length, PUSH_BATCH_SIZE, 'fingerprints ride in the write-ahead entry');
    assert.equal(Object.keys(storedFingerprints(account, STORE)).length, 0, 'nothing marked as seen yet');
    await runToCompletion(run, { raw: RAW, rows });
    assertRunExactlyOnce(run, N);
    assert.equal(run.ledger.get(announced.idempotencyKey), PUSH_BATCH_SIZE);
    assert.deepEqual(Object.keys(storedFingerprints(account, STORE)).sort(), run.dataset.map(dedupeKey).sort());
});

test('deltaMode: kill after write-ahead but before the rows were written: those records are not marked seen', async () => {
    const account = createAccount();
    const rows = ROWS();
    const run = createRun(account);
    let announcements = 0;
    let lost = null;
    await runSegment(run, {
        raw: RAW,
        rows,
        hooks: {
            afterSetValue: (key, value, proc) => {
                if (key === STATE_KEY && value.pending && (announcements += 1) === 2) {
                    lost = value.pending.keys;
                    proc.kill();
                }
            },
        },
    });
    const storedBefore = storedFingerprints(account, STORE);
    assert.ok(lost.every((k) => !Object.hasOwn(storedBefore, k)));
    await runToCompletion(run, { raw: RAW, rows });
    assertRunExactlyOnce(run, N);
    const delivered = new Set(run.dataset.map(dedupeKey));
    assert.ok(lost.every((k) => delivered.has(k)), 'the announced-but-unwritten batch was delivered on resume');
});

test('deltaMode: aborting mid-run flushes fingerprints; resurrect completes exactly once', async () => {
    const account = createAccount();
    const rows = ROWS();
    const run = createRun(account);
    let charges = 0;
    const first = await runSegment(run, {
        raw: RAW,
        rows,
        deltaFlushIntervalMs: 60_000,
        hooks: { afterPlatformCharge: (_k, proc) => { if ((charges += 1) === 1) proc.emit('aborting'); } },
    });
    assert.equal(first.result.stopReason, 'aborted');
    assert.equal(Object.keys(storedFingerprints(account, STORE)).length, run.dataset.length);
    assert.equal(run.kv.get(SUMMARY_KEY).delta.trackedKeysTotal, run.dataset.length);
    await runToCompletion(run, { raw: RAW, rows });
    assertRunExactlyOnce(run, N);
});

test('deltaMode: a corrupt state store fails the run before anything is delivered or billed', async () => {
    const account = createAccount();
    namedStore(account, STORE).set(shardKey(0), 'not a shard');
    const run = createRun(account);
    const segment = await runSegment(run, { raw: RAW, rows: ROWS() });
    assert.ok(segment.error instanceof DeltaStateError);
    assert.equal(run.dataset.length + run.billed, 0);
    assert.equal(run.kv.get(SUMMARY_KEY).status, 'failed');
    assert.equal(run.kv.get(SUMMARY_KEY).delta.enabled, true);
    assert.equal(run.kv.get(SUMMARY_KEY).delta.trackedKeysTotal, null);
    assert.equal(namedStore(account, STORE).get(shardKey(0)), 'not a shard', 'the store is left untouched');
});

test('deltaMode with enforcement: recall and enforcement rows of one Z-number are tracked separately', async () => {
    const account = createAccount();
    const raw = { ...RAW, datasets: ['recall', 'enforcement'] };
    const rows = { recall: range(5, makeRecall), enforcement: range(5, makeEnforcement) };
    const run1 = createRun(account);
    await runToCompletion(run1, { raw, rows });
    assert.equal(run1.dataset.length, 10);
    const changed = { ...rows, enforcement: rows.enforcement.map((r, i) => (i === 0 ? { ...r, status: 'Terminated', termination_date: '20261201' } : r)) };
    const run2 = createRun(account);
    await runToCompletion(run2, { raw, rows: changed });
    assert.equal(run2.dataset.length, 1);
    assert.equal(run2.dataset[0].recordType, 'enforcement');
    assert.deepEqual(run2.dataset[0].changedFields, ['status', 'details.dateTerminated']);
});
