/**
 * Round-robin delivery across datasets with Pay-per-Event billing and restart-safe progress.
 *
 * Invariants:
 *  - only real records are pushed, and only pushed records are charged;
 *  - the remaining budget is checked before every push, so nothing is pushed or fetched beyond it;
 *  - a dataset cursor advances only after its records were written;
 *  - progress can be rebuilt from the dataset, so a stale RUN_STATE cannot cause a duplicate.
 */
import { MAX_RESULT_WINDOW, UpstreamError } from './client.js';
import {
    buildClassLookupSearch, buildSearch, isSafeRecallNumber, sortFor,
} from './queries.js';
import { dedupeKey, normalizeRecord, text } from './normalize.js';

export const CHARGE_EVENT_NAME = 'fda-record-delivered';
export const PAGE_SIZE = 500;
export const PUSH_BATCH_SIZE = 100;
const CLASS_LOOKUP_CHUNK = 100;

export function initState(state) {
    const target = state && typeof state === 'object' ? state : {};
    target.seen ??= {};
    target.cursors ??= {};
    target.counters ??= {};
    for (const name of ['pushed', 'charged', 'duplicatesSkipped', 'filteredOut']) target.counters[name] ??= 0;
    target.counters.byType ??= {};
    return target;
}

/** Re-apply rows already in the dataset (written after the last RUN_STATE save). */
export function reconcileState(state, datasetItems) {
    initState(state);
    const byType = {};
    for (const item of datasetItems) {
        state.seen[dedupeKey(item)] = 1;
        byType[item.recordType] = (byType[item.recordType] ?? 0) + 1;
    }
    const { counters } = state;
    counters.pushed = Math.max(counters.pushed, datasetItems.length);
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
    persist = async () => {},
    shouldStop = () => false,
    logger = { info: () => {}, warning: () => {} },
    now = () => new Date().toISOString(),
}) {
    initState(state);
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
    let chargeLimitReached = false;
    let itemLimitReached = false;
    let stoppedEarly = false;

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
    for (;;) {
        if (shouldStop()) {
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
        let duplicates = 0;
        let filtered = 0;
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
                    else duplicates += 1;
                } else {
                    batchKeys.add(key);
                    batch.push(record);
                    turn += 1;
                    break;
                }
            }
        }

        let delivered = batch.length;
        if (batch.length) {
            const result = await pushData(batch);
            if (isPpe) {
                counters.charged += result?.chargedCount ?? 0;
                if (result?.eventChargeLimitReached) {
                    chargeLimitReached = true;
                    delivered = Math.min(batch.length, result.chargedCount ?? batch.length);
                }
            }
        }

        for (const record of batch.slice(0, delivered)) {
            seen[dedupeKey(record)] = 1;
            counters.pushed += 1;
            counters.byType[record.recordType] = (counters.byType[record.recordType] ?? 0) + 1;
        }
        counters.duplicatesSkipped += duplicates;
        counters.filteredOut += filtered;
        if (delivered === batch.length) {
            for (const [stream, count] of taken) {
                stream.queue.splice(0, count);
                cursors[stream.dataset].skip += count;
                if (!stream.queue.length && stream.noMorePages && !failed.some((f) => f.dataset === stream.dataset)) {
                    cursors[stream.dataset].done = stream.fetchSkip < MAX_RESULT_WINDOW;
                }
            }
        }
        await persist(state, { force: chargeLimitReached });
        if (chargeLimitReached) break;
    }
    if (remainingItems() <= 0) itemLimitReached = true;
    await persist(state, { force: true });

    if (chargeLimitReached) logger.info('Maximum total charge reached; stopped.');
    if (itemLimitReached) logger.info(`Reached maxItems=${input.maxItems}; stopped.`);

    return {
        pushed: counters.pushed,
        charged: counters.charged,
        duplicatesSkipped: counters.duplicatesSkipped,
        filteredOut: counters.filteredOut,
        byType: { ...counters.byType },
        totalMatches: Object.fromEntries(streams.map((s) => [s.dataset, s.totalMatches])),
        failedDatasets: failed,
        truncatedDatasets: truncated,
        chargeLimitReached,
        itemLimitReached,
        stoppedEarly,
    };
}
