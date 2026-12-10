/**
 * T-036 kill + resurrect regression suite (field benchmark 2026-12-09, §2 #1 and §3 #4).
 *
 * Two other Actors double-billed after a timeout + resurrect because processed-item state was only
 * saved on the SDK's periodic `persistState` event. This suite proves, for every point at which a
 * run can die, that a resurrected run produces 0 duplicate PPE charges, 0 duplicate dataset rows,
 * no delivered-but-unbilled record, and an OUTPUT whose `charged` equals the charging manager's
 * count. `persistState` is NEVER fired here.
 *
 * The fake platform mirrors what matters on Apify:
 * - the key-value store and dataset survive a kill; a dead process writes nothing more;
 * - a charge is registered by the platform before the client sees the response, and the platform
 *   deduplicates charges by idempotency key within a run (a resurrect keeps the run ID);
 * - the SDK counts a charge locally before calling the platform, and a new segment's charging
 *   manager starts from the platform's count for the run.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { CHARGE_EVENT_NAME, PUSH_BATCH_SIZE } from '../src/pipeline.js';
import { STATE_KEY, SUMMARY_KEY, executeRun } from '../src/main.js';
import { dedupeKey } from '../src/normalize.js';
import {
    fakeClient, input as parse, make510k, makeRecall,
} from './helpers.js';

const RUN_ID = 'Rz9TestRun0000001';
const quiet = { info() {}, warning() {}, error() {}, debug() {} };
const clone = (v) => (v === undefined || v === null ? null : JSON.parse(JSON.stringify(v)));
const hang = () => new Promise(() => {});
const range = (n, make, from = 1) => Array.from({ length: n }, (_, i) => make(from + i));
const ROWS = { '510k': range(300, make510k), recall: range(300, makeRecall) };
const RAW = { datasets: ['510k', 'recall'], maxItems: 450 };
const EXPECTED_ROWS = 450;

function createPlatform() {
    return {
        kv: new Map(),
        dataset: [],
        /** idempotencyKey -> count actually billed by the platform */
        ledger: new Map(),
        chargeRequests: [],
        get billed() { return [...this.ledger.values()].reduce((a, b) => a + b, 0); },
    };
}

/**
 * Start one run segment (one container) against a shared platform. `killAt` kills the process at
 * the n-th I/O step; `hooks` can kill or emit platform events at named points.
 */
function startSegment(platform, {
    killAt = Infinity, hooks = {}, budget = Infinity, timeoutAt = null, ioMs = 0, raw = RAW, chargeThrows = null,
} = {}) {
    const handlers = new Map();
    let killResolve;
    let steps = 0;
    const proc = {
        dead: false,
        steps: () => steps,
        killed: new Promise((r) => { killResolve = r; }),
        kill() {
            if (!proc.dead) {
                proc.dead = true;
                killResolve();
            }
        },
        persistStateEvents: 0,
        async emit(event) {
            if (event === 'persistState') proc.persistStateEvents += 1;
            await Promise.all((handlers.get(event) ?? []).map((h) => h({})));
        },
    };
    // One I/O step: the process may die here; once dead, nothing completes and nothing lands.
    const step = async () => {
        if (proc.dead) return hang();
        steps += 1;
        if (steps === killAt) proc.kill();
        if (ioMs) await new Promise((r) => { setTimeout(r, ioMs); });
        if (proc.dead) return hang();
        return undefined;
    };
    let localCharged = platform.billed; // a new segment's charging manager starts from the platform
    const chargingManager = { getChargedEventCount: (name) => (name === CHARGE_EVENT_NAME ? localCharged : 0) };
    const parsed = parse(raw);

    const done = executeRun({
        input: parsed,
        datasets: parsed.datasets,
        client: fakeClient(ROWS),
        isPpe: true,
        getValue: async (key) => { await step(); return clone(platform.kv.get(key)); },
        setValue: async (key, value) => {
            await step();
            platform.kv.set(key, clone(value));
            hooks.afterSetValue?.(key, value, proc);
            await step();
        },
        loadDeliveredItems: async () => { await step(); return clone(platform.dataset); },
        pushData: async (records) => {
            await step();
            platform.dataset.push(...clone(records));
            hooks.afterPush?.(records, proc);
            await step();
        },
        charge: async ({ count, idempotencyKey }) => {
            await step();
            localCharged += Math.min(count, budget - localCharged); // SDK: counted before the API call
            platform.chargeRequests.push(idempotencyKey);
            if (!platform.ledger.has(idempotencyKey)) platform.ledger.set(idempotencyKey, count);
            hooks.afterPlatformCharge?.(idempotencyKey, proc, count);
            await step(); // the response travelling back
            if (chargeThrows?.(idempotencyKey)) throw new Error('charge response lost');
            return { chargedCount: count, eventChargeLimitReached: budget - localCharged <= 0 };
        },
        getRemainingBudget: () => budget - localCharged,
        chargingManager,
        on: (event, handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
        off: (event, handler) => handlers.set(event, (handlers.get(event) ?? []).filter((h) => h !== handler)),
        runId: RUN_ID,
        timeoutAt,
        logger: quiet,
        sleep: async () => {},
    });
    return { proc, done, chargingManager };
}

/** Run a segment to the end or to its death. */
async function runSegment(platform, options) {
    const segment = startSegment(platform, options);
    const outcome = await Promise.race([
        segment.done.then((r) => ({ finished: true, result: r }), (error) => ({ finished: true, error })),
        segment.proc.killed.then(() => ({ finished: false })),
    ]);
    return { ...segment, ...outcome };
}

function assertExactlyOnce(platform, expectedRows = EXPECTED_ROWS) {
    const keys = platform.dataset.map(dedupeKey);
    assert.equal(new Set(keys).size, keys.length, '0 duplicate dataset rows');
    assert.equal(keys.length, expectedRows, 'every record delivered');
    // 0 duplicate charges and 0 unbilled deliveries: billed events === unique delivered rows
    assert.equal(platform.billed, keys.length, 'one billed event per delivered row');
    const state = platform.kv.get(STATE_KEY);
    assert.equal(state.pending, null, 'no unconfirmed batch left');
    const output = platform.kv.get(SUMMARY_KEY);
    assert.equal(output.charged, platform.billed, 'OUTPUT.charged equals the platform-billed count');
    assert.equal(output.pushed, keys.length);
}

/** Kill the first segment wherever `options` says, then resurrect until the run completes. */
async function killAndResurrect(options) {
    const platform = createPlatform();
    const first = await runSegment(platform, options);
    let segments = 1;
    let last = first;
    while (!last.finished || last.error || last.result?.stopReason) {
        segments += 1;
        assert.ok(segments < 6, 'run converges');
        last = await runSegment(platform, {});
        assert.equal(last.proc.persistStateEvents, 0);
    }
    return { platform, first, last, segments };
}

test('kill after the write-ahead announcement, before the rows are written', async () => {
    let writes = 0;
    const { platform, first } = await killAndResurrect({
        hooks: {
            afterSetValue: (key, value, proc) => {
                if (key === STATE_KEY && value.pending && (writes += 1) === 2) proc.kill();
            },
        },
    });
    assert.equal(first.finished, false);
    assertExactlyOnce(platform);
});

test('kill after the rows landed in the dataset, before the charge: billed once on resume, never written twice', async () => {
    let pushes = 0;
    let announced = null;
    const { platform } = await killAndResurrect({
        hooks: {
            afterSetValue: (key, value) => { if (key === STATE_KEY && value.pending) announced = value.pending; },
            afterPush: (_records, proc) => { if ((pushes += 1) === 2) proc.kill(); },
        },
    });
    assertExactlyOnce(platform);
    // The unconfirmed batch was settled once, with its original idempotency key.
    assert.equal(platform.ledger.get(announced.idempotencyKey), PUSH_BATCH_SIZE);
    assert.equal(platform.chargeRequests.filter((k) => k === announced.idempotencyKey).length, 1);
});

test('kill after the platform registered the charge, before the response: not charged again', async () => {
    let charges = 0;
    const { platform } = await killAndResurrect({
        hooks: { afterPlatformCharge: (_key, proc) => { if ((charges += 1) === 2) proc.kill(); } },
    });
    assertExactlyOnce(platform);
    // Detected from the platform count; no repeat charge request was even needed.
    assert.equal(new Set(platform.chargeRequests).size, platform.chargeRequests.length);
});

test('kill after the charge response, before the post-charge RUN_STATE write landed', async () => {
    let charges = 0;
    let armed = false;
    const { platform } = await killAndResurrect({
        hooks: {
            afterPlatformCharge: () => { if ((charges += 1) === 3) armed = true; },
            afterSetValue: (key, _value, proc) => { if (armed && key === STATE_KEY) proc.kill(); },
        },
    });
    assertExactlyOnce(platform);
});

test('kill -9 at every single I/O step of a run, then resurrect: 0 duplicate charges, 0 duplicate rows', async () => {
    const reference = await runSegment(createPlatform(), {});
    const total = reference.proc.steps();
    assert.ok(total > 20, String(total));
    for (let killAt = 1; killAt <= total; killAt += 1) {
        const { platform, first } = await killAndResurrect({ killAt });
        assert.equal(first.finished, false, `killed at step ${killAt}`);
        assertExactlyOnce(platform);
    }
});

test('a double kill (during the resurrect itself) still converges exactly once', async () => {
    const platform = createPlatform();
    let pushes = 0;
    await runSegment(platform, { hooks: { afterPush: (_r, proc) => { if ((pushes += 1) === 2) proc.kill(); } } });
    // The resurrect dies while settling the unconfirmed batch (right after the platform charge).
    await runSegment(platform, { hooks: { afterPlatformCharge: (_k, proc) => proc.kill() } });
    const last = await runSegment(platform, {});
    assert.equal(last.finished, true);
    assertExactlyOnce(platform);
    assert.equal(platform.kv.get(SUMMARY_KEY).runSegments, 3);
});

test('aborting: in-flight batch finishes, RUN_STATE and OUTPUT are written, resurrect completes once', async () => {
    const platform = createPlatform();
    let charges = 0;
    const first = await runSegment(platform, {
        hooks: {
            afterPlatformCharge: (_k, proc) => {
                if ((charges += 1) === 2) proc.emit('aborting');
            },
        },
    });
    assert.equal(first.finished, true);
    assert.equal(first.result.stopReason, 'aborted');
    const output = platform.kv.get(SUMMARY_KEY);
    assert.equal(output.status, 'aborted');
    assert.equal(output.charged, platform.billed);
    assert.equal(output.pushed, platform.dataset.length);
    assert.equal(platform.dataset.length, 2 * PUSH_BATCH_SIZE);
    assert.equal(platform.kv.get(STATE_KEY).pending, null);

    const second = await runSegment(platform, {});
    assert.equal(second.result.stopReason, null);
    assertExactlyOnce(platform);
    assert.equal(platform.kv.get(SUMMARY_KEY).status, 'succeeded');
    assert.equal(platform.kv.get(SUMMARY_KEY).runSegments, 2);
});

test('migrating: state and OUTPUT are saved, the next segment continues without repeats', async () => {
    const platform = createPlatform();
    let pushes = 0;
    const first = await runSegment(platform, {
        hooks: { afterPush: (_r, proc) => { if ((pushes += 1) === 1) proc.emit('migrating'); } },
    });
    assert.equal(first.result.stopReason, 'migrating');
    assert.equal(platform.kv.get(SUMMARY_KEY).status, 'migrating');
    await runSegment(platform, {});
    assertExactlyOnce(platform);
});

test('timeout: the guard stops before the hard timeout and writes OUTPUT; resurrect completes once', async () => {
    const platform = createPlatform();
    const first = await runSegment(platform, { timeoutAt: Date.now() + 150, ioMs: 10 });
    assert.equal(first.finished, true);
    assert.equal(first.result.stopReason, 'timeout');
    const output = platform.kv.get(SUMMARY_KEY);
    assert.equal(output.status, 'timeout');
    assert.ok(platform.dataset.length < EXPECTED_ROWS, String(platform.dataset.length));
    assert.equal(output.charged, platform.billed);
    assert.equal(output.pushed, platform.dataset.length);

    await runSegment(platform, {});
    assertExactlyOnce(platform);
});

test('a lost charge response fails the run; the resurrect settles it without a second charge', async () => {
    const platform = createPlatform();
    let charges = 0;
    const first = await runSegment(platform, { chargeThrows: () => (charges += 1) === 2 });
    assert.equal(first.finished, true);
    assert.match(first.result.totals.chargeError, /charge response lost/);
    assert.equal(platform.kv.get(STATE_KEY).pending.keys.length, PUSH_BATCH_SIZE);
    const requestsBefore = platform.chargeRequests.length;

    await runSegment(platform, {});
    assertExactlyOnce(platform);
    // The platform count already covered the batch: settled without another charge request for it.
    assert.ok(!platform.chargeRequests.slice(requestsBefore).includes(platform.chargeRequests[requestsBefore - 1]));
});

test('budget limit across a resurrect: never billed beyond it, never billed twice', async () => {
    const platform = createPlatform();
    let pushes = 0;
    await runSegment(platform, { budget: 250, hooks: { afterPush: (_r, proc) => { if ((pushes += 1) === 2) proc.kill(); } } });
    const second = await runSegment(platform, { budget: 250 });
    assert.equal(second.result.totals.chargeLimitReached, true);
    assertExactlyOnce(platform, 250);
});

test('RUN_STATE is persisted right after every charge, without any persistState event', async () => {
    const platform = createPlatform();
    const snapshots = [];
    const billedAfter = [];
    const segment = await runSegment(platform, {
        hooks: {
            afterPlatformCharge: (_k, _p, count) => { billedAfter.push((billedAfter.at(-1) ?? 0) + count); },
            afterSetValue: (key, value) => { if (key === STATE_KEY) snapshots.push({ charges: billedAfter.length, value: clone(value) }); },
        },
    });
    assert.equal(segment.proc.persistStateEvents, 0);
    assert.ok(billedAfter.length >= 5);
    billedAfter.forEach((billed, i) => {
        // The first state write after charge n records it as confirmed (no pending batch).
        const after = snapshots.find((s) => s.charges === i + 1);
        assert.ok(after, `state written after charge ${i + 1}`);
        assert.equal(after.value.pending, null);
        assert.equal(after.value.counters.charged, billed);
    });
});
