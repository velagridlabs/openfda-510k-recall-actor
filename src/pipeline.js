/**
 * Round-robin delivery across datasets with Pay-per-Event billing and restart-safe progress.
 *
 * Invariants:
 *  - only real records are pushed, and only pushed records are charged;
 *  - records are written BEFORE they are charged, so a billed record can never be missing from
 *    the dataset; a transient write error is retried (bounded) and an exhausted write bills nothing;
 *  - every charge carries a deterministic idempotency key, so a repeated charge is not billed twice;
 *  - a charge error after a successful write keeps the delivered records and stops the run cleanly;
 *  - the remaining budget is checked before every push, so nothing is pushed or fetched beyond it;
 *  - a dataset cursor advances only after its records were written;
 *  - progress can be rebuilt from the dataset, so a stale RUN_STATE cannot cause a duplicate;
 *  - crash safety (T-036): every billable batch is announced in RUN_STATE (`pending`) and persisted
 *    BEFORE it is written, and RUN_STATE is persisted again right after its charge. Batches are
 *    serialized, so after a kill at most one batch is unconfirmed; the next run segment settles it
 *    against the dataset and the platform's charged count (see settlePendingBatch), so a resurrect
 *    never charges or writes a record twice and never leaves a delivered record unbilled.
 *  - delta mode (T-030): unchanged records are skipped before the batch is formed, so they are never
 *    written or charged. A batch's fingerprints ride in the write-ahead `pending` entry and are
 *    committed to the change tracker only after the rows are in the dataset (or, after a kill, only
 *    for the rows the next segment finds in the dataset), so an undelivered record is never marked
 *    as seen in the delta store.
 *  - manufacturer rollups are applied in the same commit that advances the cursors, idempotently
 *    per record ID, so they stay exact across a resurrect.
 */
import { createHash } from 'node:crypto';
import { MAX_RESULT_WINDOW, UpstreamError } from './client.js';
import {
    buildClassLookupSearch, buildSearch, isSafeRecallNumber, sortFor,
} from './queries.js';
import { dedupeKey, normalizeRecord, text } from './normalize.js';
import { settlePendingCommit } from './run_state.js';
import { addToRollup, initRollup } from './rollup.js';

export const CHARGE_EVENT_NAME = 'fda-record-delivered';
export const PAGE_SIZE = 500;
export const PUSH_BATCH_SIZE = 100;
const CLASS_LOOKUP_CHUNK = 100;
/** Total attempts for one dataset write (the first try plus two retries). */
export const PUSH_MAX_ATTEMPTS = 3;
export const PUSH_RETRY_BASE_MS = 250;
const PUSH_RETRY_MAX_MS = 2000;

const defaultSleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Errors worth another write attempt: network failures, timeouts, 408/429 and 5xx. */
export function isTransientStorageError(err) {
    const status = Number(err?.statusCode ?? err?.status ?? err?.response?.status);
    if (Number.isInteger(status) && status >= 400 && status < 500) return status === 408 || status === 429;
    // A rejected item (schema validation, oversize payload) would fail the same way again.
    if (err?.name === 'ArgumentError' || err?.name === 'TypeError') return false;
    return true;
}

/**
 * Deterministic idempotency key for charging one batch: the same records always produce the
 * same key, so the platform ignores a repeated charge for them within the run.
 */
export function chargeIdempotencyKey(records, runId = 'local') {
    return chargeIdempotencyKeyForKeys(records.map(dedupeKey), runId);
}

/** Same key, from the records' dedupe keys (what RUN_STATE keeps for an unconfirmed batch). */
export function chargeIdempotencyKeyForKeys(keys, runId = 'local') {
    const digest = createHash('sha256').update([...keys].sort().join('\n')).digest('hex').slice(0, 32);
    return `${runId}-${CHARGE_EVENT_NAME}-${keys.length}-${digest}`;
}

/** Write with bounded, jittered exponential backoff on transient errors. */
export async function pushWithRetry(pushData, records, {
    attempts = PUSH_MAX_ATTEMPTS, baseMs = PUSH_RETRY_BASE_MS, sleep = defaultSleep, logger, random = Math.random,
} = {}) {
    for (let attempt = 1; ; attempt += 1) {
        try {
            return await pushData(records);
        } catch (err) {
            if (attempt >= attempts || !isTransientStorageError(err)) throw err;
            const delay = Math.min(PUSH_RETRY_MAX_MS, baseMs * 2 ** (attempt - 1)) * (0.75 + random() / 2);
            logger?.warning(`Dataset write failed (attempt ${attempt}/${attempts}): ${err.message}. Retrying.`);
            await sleep(Math.round(delay));
        }
    }
}

export function initState(state) {
    const target = state && typeof state === 'object' ? state : {};
    target.seen ??= {};
    target.cursors ??= {};
    target.counters ??= {};
    for (const name of ['pushed', 'charged', 'duplicatesSkipped', 'filteredOut', 'deltaNew', 'deltaUpdated',
        'deltaSkippedUnchanged']) target.counters[name] ??= 0;
    target.counters.byType ??= {};
    target.pending ??= null;
    return target;
}

/**
 * Settle the batch that was between "announced" and "charge confirmed" when the previous run
 * segment died. Its records are already marked delivered by reconcileState() if they reached the
 * dataset; here they are billed exactly once (see settlePendingCommit).
 *
 * @param {{
 *   state: any,
 *   deliveredKeys: Set<string>,
 *   isPpe: boolean,
 *   charge: (opts: { count: number, idempotencyKey: string }) => Promise<any>,
 *   platformChargedCount: number | null,
 *   persist: () => Promise<unknown>,
 *   runId?: string,
 *   logger?: { info: Function, warning: Function },
 * }} options
 */
export async function settlePendingBatch({
    state, deliveredKeys, isPpe, charge, platformChargedCount, persist, runId = 'local', logger, commitFingerprint,
}) {
    initState(state);
    const { pending } = state;
    if (!pending) return { outcome: 'none', chargedCount: 0, eventChargeLimitReached: false };
    const landed = pending.keys.filter((key) => deliveredKeys.has(key));
    const unconfirmedCharges = Number.isFinite(platformChargedCount)
        ? platformChargedCount - state.counters.charged
        : 0;
    const result = await settlePendingCommit({
        pending,
        landedCount: landed.length,
        unconfirmedCharges,
        isPpe,
        charge,
        partialIdempotencyKey: chargeIdempotencyKeyForKeys(landed, runId),
    });
    state.counters.charged += result.chargedCount;
    // Delta mode: only rows that reached the dataset count as delivered for change tracking.
    if (pending.fingerprints) {
        state.delta ??= {};
        state.delta.committed ??= {};
        for (const key of landed) {
            const fingerprint = pending.fingerprints[key];
            if (typeof fingerprint !== 'string') continue;
            if (commitFingerprint) commitFingerprint(key, fingerprint);
            else state.delta.committed[key] = fingerprint;
        }
    }
    state.pending = null;
    await persist();
    logger?.info(`Resumed batch of ${pending.keys.length} records from the previous run segment: ${landed.length} were `
        + `delivered (${result.outcome.replace('_', ' ')}${result.chargedCount ? `, ${result.chargedCount} billed once` : ''}).`);
    return result;
}

/** Re-apply rows already in the dataset (written after the last RUN_STATE save). */
export function reconcileState(state, datasetItems) {
    initState(state);
    const byType = {};
    const byChange = { new: 0, updated: 0 };
    for (const item of datasetItems) {
        state.seen[dedupeKey(item)] = 1;
        byType[item.recordType] = (byType[item.recordType] ?? 0) + 1;
        if (Object.hasOwn(byChange, item.changeType)) byChange[item.changeType] += 1;
    }
    const { counters } = state;
    counters.pushed = Math.max(counters.pushed, datasetItems.length);
    // Delta counters of a batch written but not yet recorded in RUN_STATE when the segment died.
    counters.deltaNew = Math.max(counters.deltaNew, byChange.new);
    counters.deltaUpdated = Math.max(counters.deltaUpdated, byChange.updated);
    for (const [type, count] of Object.entries(byType)) {
        counters.byType[type] = Math.max(counters.byType[type] ?? 0, count);
    }
    return state;
}

/** Cursors are only valid for the query that produced them. */
export function queryFingerprint(input, datasets) {
    return JSON.stringify(datasets.map((dataset) => [dataset, buildSearch(dataset, input), input.recallClasses]));
}

/** Join recall classes from the enforcement endpoint (same Z-number). */
async function lookupRecallClasses(client, recallNumbers) {
    const classes = new Map();
    for (let i = 0; i < recallNumbers.length; i += CLASS_LOOKUP_CHUNK) {
        const chunk = recallNumbers.slice(i, i + CLASS_LOOKUP_CHUNK);
        const { results } = await client.search('enforcement', {
            search: buildClassLookupSearch(chunk),
            limit: 1000,
        });
        for (const row of results) {
            if (text(row.recall_number) && text(row.classification)) {
                classes.set(text(row.recall_number), text(row.classification));
            }
        }
    }
    return classes;
}

export async function runPipeline({
    input,
    datasets,
    state,
    client,
    isPpe = false,
    getRemainingBudget = () => Infinity,
    pushData,
    charge = async ({ count }) => ({ chargedCount: count, eventChargeLimitReached: false }),
    runId = 'local',
    sleep = defaultSleep,
    persist = async () => {},
    shouldStop = () => false,
    control = null,
    track = (promise) => promise,
    logger = { info: () => {}, warning: () => {} },
    now = () => new Date().toISOString(),
    progress = {},
    delta = null,
}) {
    initState(state);
    const rollup = input.includeManufacturerRollup ? initRollup(state) : null;
    const fingerprint = queryFingerprint(input, datasets);
    if (state.fingerprint !== fingerprint) {
        state.cursors = {};
        state.fingerprint = fingerprint;
    }
    const { counters, seen, cursors } = state;

    const streams = datasets.map((dataset) => {
        cursors[dataset] ??= { skip: 0, done: false };
        return {
            dataset,
            queue: [],
            fetchSkip: cursors[dataset].skip,
            noMorePages: cursors[dataset].done,
            totalMatches: null,
            // Set once rows are skipped: then small pages would only waste the daily request limit.
            sparse: false,
        };
    });
    const failed = [];
    const truncated = [];
    // Live view for the OUTPUT summary, which may be written by a shutdown handler mid-run.
    Object.assign(progress, { failedDatasets: failed, truncatedDatasets: truncated, streams });
    let chargeLimitReached = false;
    let itemLimitReached = false;
    let stoppedEarly = false;
    let chargeError = null;

    const remainingItems = () => input.maxItems - counters.pushed;
    const budget = () => (isPpe ? getRemainingBudget() : Infinity);
    const live = () => streams.filter((s) => s.queue.length || !s.noMorePages);

    async function refill(stream) {
        const { dataset } = stream;
        const room = MAX_RESULT_WINDOW - stream.fetchSkip;
        if (room <= 0) {
            stream.noMorePages = true;
            truncated.push(dataset);
            logger.warning(`${dataset}: reached openFDA's ${MAX_RESULT_WINDOW}-record paging window. `
                + 'Narrow the date range or filters to reach older records.');
            return;
        }
        const postFiltered = dataset === 'recall' && input.recallClasses.length > 0;
        const share = Math.ceil(Math.min(remainingItems(), budget()) / live().length);
        const wanted = stream.sparse ? PAGE_SIZE : Math.max(postFiltered ? 100 : 1, share);
        const limit = Math.min(room, PAGE_SIZE, wanted);

        try {
            const { results, total } = await client.search(dataset, {
                search: buildSearch(dataset, input),
                sort: sortFor(dataset),
                skip: stream.fetchSkip,
                limit,
            });
            stream.totalMatches = total;
            const fetchedAt = now();
            const records = results.map((raw) => normalizeRecord(dataset, raw, { fetchedAt }));
            if (dataset === 'recall' && records.length) await addRecallClasses(records);

            stream.queue = records.map((record) => ({
                record,
                excluded: postFiltered && !input.recallClasses.includes(record.recallClass),
            }));
            stream.fetchSkip += results.length;
            if (results.length < limit || stream.fetchSkip >= total) stream.noMorePages = true;
            if (!results.length) cursors[dataset].done = true;
        } catch (err) {
            if (!(err instanceof UpstreamError)) throw err;
            logger.warning(`${dataset}: ${err.message}`);
            failed.push({ dataset, error: err.message });
            stream.noMorePages = true;
            stream.queue = [];
        }
    }

    async function addRecallClasses(records) {
        const ids = records.map((r) => r.recordId).filter(isSafeRecallNumber);
        try {
            const classes = await lookupRecallClasses(client, ids);
            for (const record of records) {
                record.recallClass = classes.get(record.recordId) ?? null;
                record.details.recallClassLookup = record.recallClass ? 'enforcement' : 'not_listed';
            }
        } catch (err) {
            // Without classes a class filter cannot be applied; otherwise the record is still real.
            if (!(err instanceof UpstreamError) || input.recallClasses.length) throw err;
            logger.warning(`Recall class lookup failed: ${err.message}`);
            for (const record of records) record.details.recallClassLookup = 'unavailable';
        }
    }

    let turn = 0;
    const stopRequested = () => shouldStop() || Boolean(control?.stopped);
    // RUN_STATE must be durable after every charge; a failed write is retried by the next one.
    const persistSafe = () => Promise.resolve(persist(state)).catch((err) => {
        logger.warning(`Could not save RUN_STATE: ${err?.message ?? err}`);
    });
    for (;;) {
        if (stopRequested()) {
            stoppedEarly = true;
            break;
        }
        if (remainingItems() <= 0) {
            itemLimitReached = true;
            break;
        }
        if (!live().length) break;
        if (budget() <= 0) {
            chargeLimitReached = true;
            break;
        }

        const empty = streams.filter((s) => !s.queue.length && !s.noMorePages);
        await Promise.all(empty.map(refill));

        const ready = streams.filter((s) => s.queue.length);
        if (!ready.length) continue;

        // Take records in turn so one large dataset cannot use up maxItems on its own.
        const size = Math.min(PUSH_BATCH_SIZE, remainingItems(), budget());
        const batch = [];
        const taken = new Map(ready.map((s) => [s, 0]));
        const batchKeys = new Set();
        const fingerprints = {};
        /** Every non-excluded record looked at (delivered, duplicate or unchanged): feeds the rollup. */
        const processed = [];
        let duplicates = 0;
        let filtered = 0;
        let unchanged = 0;
        while (batch.length < size) {
            const open = ready.filter((s) => taken.get(s) < s.queue.length);
            // Refill before continuing, unless the exhausted stream has no further pages.
            if (!open.length || ready.some((s) => taken.get(s) >= s.queue.length && !s.noMorePages)) break;
            const stream = open[turn % open.length];
            // A turn ends with a deliverable record: filtered and duplicate rows cost nothing.
            while (taken.get(stream) < stream.queue.length) {
                const { record, excluded } = stream.queue[taken.get(stream)];
                taken.set(stream, taken.get(stream) + 1);
                const key = dedupeKey(record);
                if (excluded || Object.hasOwn(seen, key) || batchKeys.has(key)) {
                    stream.sparse = true;
                    if (excluded) filtered += 1;
                    else {
                        duplicates += 1;
                        processed.push(record);
                    }
                    continue;
                }
                batchKeys.add(key);
                processed.push(record);
                const verdict = delta ? delta.classify(record) : null;
                if (verdict?.changeType === 'unchanged') {
                    // Delivered before through this state store and nothing tracked changed: $0.
                    stream.sparse = true;
                    unchanged += 1;
                    continue;
                }
                if (verdict) {
                    record.changeType = verdict.changeType;
                    record.changedFields = verdict.changedFields;
                    fingerprints[key] = verdict.fingerprint;
                }
                batch.push(record);
                turn += 1;
                break;
            }
        }

        if (control?.hardStopped) {
            // Shutdown in progress: nothing of this batch is written or billed; a resume refetches it.
            stoppedEarly = true;
            break;
        }

        // Write, charge and persist run to completion once entered (a shutdown handler drains it).
        await track((async () => {
            const keys = batch.map(dedupeKey);
            const idempotencyKey = chargeIdempotencyKeyForKeys(keys, runId);
            if (batch.length && (isPpe || delta)) {
                // Write-ahead: announce the batch durably before writing it. A failure here throws
                // with nothing written or charged. In delta mode it also carries the fingerprints,
                // which are committed only for rows that reach the dataset.
                state.pending = { keys, idempotencyKey, ...(delta ? { fingerprints } : {}) };
                await persist(state);
            }
            if (batch.length) {
                // Write first: a record is never billed unless it is in the dataset. An exhausted or
                // permanent write error propagates with nothing charged and nothing marked delivered
                // (the announced batch is settled against the dataset on resume).
                await pushWithRetry(pushData, batch, { sleep, logger });
            }

            for (const record of batch) {
                const key = dedupeKey(record);
                seen[key] = 1;
                counters.pushed += 1;
                counters.byType[record.recordType] = (counters.byType[record.recordType] ?? 0) + 1;
                if (delta) {
                    // The row is in the dataset: from now on it counts as delivered for change tracking.
                    delta.commit(key, fingerprints[key]);
                    if (record.changeType === 'updated') counters.deltaUpdated += 1;
                    else counters.deltaNew += 1;
                }
            }
            counters.duplicatesSkipped += duplicates;
            counters.filteredOut += filtered;
            counters.deltaSkippedUnchanged += unchanged;
            if (rollup) for (const record of processed) addToRollup(rollup, record);
            if (batch.length && !isPpe) state.pending = null;
            for (const [stream, count] of taken) {
                stream.queue.splice(0, count);
                cursors[stream.dataset].skip += count;
                if (!stream.queue.length && stream.noMorePages && !failed.some((f) => f.dataset === stream.dataset)) {
                    cursors[stream.dataset].done = stream.fetchSkip < MAX_RESULT_WINDOW;
                }
            }

            if (batch.length && isPpe) {
                try {
                    const result = await charge({ count: batch.length, idempotencyKey });
                    counters.charged += result?.chargedCount ?? 0;
                    state.pending = null;
                    if (result?.eventChargeLimitReached) chargeLimitReached = true;
                } catch (err) {
                    // The charge may or may not have reached the platform. The records are already
                    // delivered and kept; the batch stays pending so a resume settles it with the same
                    // idempotency key. Stop instead of delivering more records we may not bill.
                    chargeError = err.message;
                    logger.warning(`Charging failed after ${batch.length} records were delivered: ${err.message}`);
                }
            }
            // Immediately after every charge, never only on the periodic persistState event.
            await persistSafe();
        })());
        if (chargeLimitReached || chargeError) break;
    }
    if (remainingItems() <= 0) itemLimitReached = true;
    await persistSafe();

    if (chargeLimitReached) logger.info('Maximum total charge reached; stopped.');
    if (itemLimitReached) logger.info(`Reached maxItems=${input.maxItems}; stopped.`);

    return {
        pushed: counters.pushed,
        charged: counters.charged,
        duplicatesSkipped: counters.duplicatesSkipped,
        filteredOut: counters.filteredOut,
        deltaSkippedUnchanged: counters.deltaSkippedUnchanged,
        byType: { ...counters.byType },
        totalMatches: Object.fromEntries(streams.map((s) => [s.dataset, s.totalMatches])),
        failedDatasets: failed,
        truncatedDatasets: truncated,
        chargeLimitReached,
        itemLimitReached,
        stoppedEarly,
        chargeError,
    };
}
