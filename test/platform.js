/**
 * Fake Apify platform for multi-run and kill/resurrect tests (same model as test/resurrect.test.js):
 * - a run has its own default key-value store, dataset and charge ledger, which survive a kill;
 * - named key-value stores belong to the account and survive across runs;
 * - a dead process completes no further I/O; the platform deduplicates charges by idempotency key.
 */
import { CHARGE_EVENT_NAME } from '../src/pipeline.js';
import { executeRun } from '../src/main.js';
import { fakeClient, input as parse } from './helpers.js';

export const quiet = { info() {}, warning() {}, error() {}, debug() {} };
const clone = (v) => (v === undefined || v === null ? null : JSON.parse(JSON.stringify(v)));
const hang = () => new Promise(() => {});

/** Account-level storage shared by every run. */
export function createAccount() {
    return { namedStores: new Map(), runs: 0 };
}

export function namedStore(account, name) {
    if (!account.namedStores.has(name)) account.namedStores.set(name, new Map());
    return account.namedStores.get(name);
}

/** One Actor run (kept across its resurrected segments). */
export function createRun(account, runId = `Rz9DeltaRun${String((account.runs += 1)).padStart(6, '0')}`) {
    return {
        account,
        runId,
        kv: new Map(),
        dataset: [],
        ledger: new Map(),
        chargeRequests: [],
        get billed() { return [...this.ledger.values()].reduce((a, b) => a + b, 0); },
    };
}

/**
 * Start one run segment. `killAt` kills the process at the n-th I/O step; hooks can kill or emit
 * events at named points (`afterStoreSet` fires after a named-store write landed).
 */
export function startSegment(run, {
    raw, rows, classes = {}, killAt = Infinity, hooks = {}, budget = Infinity, isPpe = true, deltaFlushIntervalMs = 0,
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
        async emit(event) {
            await Promise.all((handlers.get(event) ?? []).map((h) => h({})));
        },
    };
    const step = async () => {
        if (proc.dead) return hang();
        steps += 1;
        if (steps === killAt) proc.kill();
        if (proc.dead) return hang();
        return undefined;
    };
    let localCharged = run.billed;
    const chargingManager = { getChargedEventCount: (name) => (name === CHARGE_EVENT_NAME ? localCharged : 0) };
    const parsed = parse(raw);

    const done = executeRun({
        input: parsed,
        datasets: parsed.datasets,
        client: fakeClient(rows, { classes }),
        isPpe,
        getValue: async (key) => { await step(); return clone(run.kv.get(key)); },
        setValue: async (key, value) => {
            await step();
            run.kv.set(key, clone(value));
            hooks.afterSetValue?.(key, value, proc);
            await step();
        },
        openStateStore: async (name) => {
            await step();
            const store = namedStore(run.account, name);
            return {
                getValue: async (key) => { await step(); return clone(store.get(key)); },
                setValue: async (key, value) => {
                    await step();
                    store.set(key, clone(value));
                    hooks.afterStoreSet?.(key, value, proc);
                    await step();
                },
            };
        },
        loadDeliveredItems: async () => { await step(); return clone(run.dataset); },
        pushData: async (records) => {
            await step();
            run.dataset.push(...clone(records));
            hooks.afterPush?.(records, proc);
            await step();
        },
        charge: async ({ count, idempotencyKey }) => {
            await step();
            localCharged += Math.min(count, budget - localCharged);
            run.chargeRequests.push(idempotencyKey);
            if (!run.ledger.has(idempotencyKey)) run.ledger.set(idempotencyKey, count);
            hooks.afterPlatformCharge?.(idempotencyKey, proc, count);
            await step();
            return { chargedCount: count, eventChargeLimitReached: budget - localCharged <= 0 };
        },
        getRemainingBudget: () => budget - localCharged,
        chargingManager,
        on: (event, handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
        off: (event, handler) => handlers.set(event, (handlers.get(event) ?? []).filter((h) => h !== handler)),
        runId: run.runId,
        logger: quiet,
        sleep: async () => {},
        deltaFlushIntervalMs,
    });
    return { proc, done };
}

/** Run a segment to its end or to its death. */
export async function runSegment(run, options) {
    const segment = startSegment(run, options);
    const outcome = await Promise.race([
        segment.done.then((r) => ({ finished: true, result: r }), (error) => ({ finished: true, error })),
        segment.proc.killed.then(() => ({ finished: false })),
    ]);
    return { ...segment, ...outcome };
}

/** Run segments (resurrecting after a kill or stop) until the run completes. */
export async function runToCompletion(run, firstOptions, options = firstOptions) {
    let last = await runSegment(run, firstOptions);
    const segments = [last];
    while (!last.finished || last.error || last.result?.stopReason) {
        if (last.error) throw last.error;
        if (segments.length >= 6) throw new Error('run did not converge');
        const { killAt, hooks, ...rest } = options;
        last = await runSegment(run, rest);
        segments.push(last);
    }
    return { last, segments };
}

/** Every fingerprint currently in a named store, as { dedupeKey: fingerprint }. */
export function storedFingerprints(account, name) {
    const store = namedStore(account, name);
    const out = {};
    for (const [key, value] of store) {
        if (key.startsWith('FINGERPRINTS-')) Object.assign(out, value.fp);
    }
    return out;
}
