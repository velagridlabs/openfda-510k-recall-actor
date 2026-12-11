import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Actor, log } from 'apify';
import { parseInput } from './input.js';
import { createOpenFdaClient } from './client.js';
import { planDatasets } from './queries.js';
import {
    CHARGE_EVENT_NAME, initState, reconcileState, runPipeline, settlePendingBatch,
} from './pipeline.js';
import { dedupeKey } from './normalize.js';
import { DeltaStateError, createDeltaTracker } from './delta.js';
import { ROLLUP_KEY, buildRollupReport, initRollup } from './rollup.js';
import {
    createRunControl, createSerialPersister, registerShutdownHandlers, scheduleTimeoutGuard,
} from './run_state.js';

export const STATE_KEY = 'RUN_STATE';
export const SUMMARY_KEY = 'OUTPUT';
export { ROLLUP_KEY };
const MIGRATION_WAIT_MS = 120_000;

/**
 * The KV `OUTPUT` summary, cumulative across resurrected or migrated run segments. `charged` is the
 * exact count of the Actor's own custom event from the charging manager (loaded from the platform
 * at start, so it survives migrations and resurrects); synthetic `apify-*` events are never merged in.
 */
export function buildSummary({
    totals, isPpe, chargingManager, skipped = [], client, startedAt, now = Date.now, status = 'succeeded', runSegments = 1,
    delta = null, manufacturerRollup = null,
}) {
    const { chargeError, ...rest } = totals;
    return {
        actor: 'openfda-510k-recall-actor',
        vendor: 'VelaGrid Labs',
        chargeEvent: CHARGE_EVENT_NAME,
        status,
        ...rest,
        charged: isPpe ? chargingManager.getChargedEventCount(CHARGE_EVENT_NAME) : 0,
        chargeError: chargeError ?? null,
        skippedDatasets: skipped,
        deltaSkippedUnchanged: rest.deltaSkippedUnchanged ?? 0,
        delta: delta ?? {
            enabled: false,
            stateStoreName: null,
            newCount: 0,
            updatedCount: 0,
            skippedUnchangedCount: 0,
            trackedKeysTotal: null,
            persistError: null,
        },
        manufacturerRollup: manufacturerRollup ?? { enabled: false, key: null, manufacturerCount: 0 },
        runSegments,
        openFdaRequests: client?.stats?.requests ?? 0,
        retries: client?.stats?.retries ?? 0,
        elapsedMs: now() - startedAt,
        updatedAt: new Date(now()).toISOString(),
        finishedAt: status === 'running' ? null : new Date(now()).toISOString(),
    };
}

/** Totals from the persisted RUN_STATE plus this segment's live progress (usable mid-run). */
function liveTotals(state, progress, flags) {
    const { counters } = state;
    return {
        pushed: counters.pushed,
        duplicatesSkipped: counters.duplicatesSkipped,
        filteredOut: counters.filteredOut,
        deltaSkippedUnchanged: counters.deltaSkippedUnchanged ?? 0,
        byType: { ...counters.byType },
        totalMatches: Object.fromEntries((progress.streams ?? []).map((s) => [s.dataset, s.totalMatches])),
        failedDatasets: progress.failedDatasets ?? [],
        truncatedDatasets: progress.truncatedDatasets ?? [],
        chargeLimitReached: false,
        itemLimitReached: false,
        stoppedEarly: flags.stopped,
        awaitingChargeConfirmation: state.pending?.keys?.length ?? 0,
        chargeError: null,
    };
}

async function loadDeliveredKeys() {
    const dataset = await Actor.openDataset();
    const items = [];
    for (;;) {
        const page = await dataset.getData({ offset: items.length, limit: 1000, fields: ['recordType', 'recordId', 'changeType'] });
        items.push(...page.items);
        if (page.items.length < 1000) return items;
    }
}

/**
 * One run segment (a fresh start, a resurrect or a post-migration restart) with every platform
 * dependency injected. Loads RUN_STATE, reconciles it with the dataset, settles a batch left
 * unconfirmed by a killed segment, registers the aborting/migrating/persistState handlers and the
 * timeout guard, runs the pipeline, and always leaves a durable RUN_STATE and a cumulative OUTPUT.
 */
export async function executeRun({
    input,
    datasets,
    skipped = [],
    client,
    isPpe,
    getValue,
    setValue,
    openStateStore = null,
    loadDeliveredItems,
    pushData,
    charge,
    getRemainingBudget = () => Infinity,
    chargingManager,
    on = () => {},
    off = () => {},
    runId = 'local',
    timeoutAt = null,
    logger = log,
    now = Date.now,
    summaryIntervalMs = 5000,
    deltaFlushIntervalMs = 5000,
    sleep,
}) {
    const startedAt = now();
    const state = initState((await getValue(STATE_KEY)) ?? {});
    state.segments = (Number.isFinite(state.segments) ? state.segments : 0) + 1;
    // After a migration or resurrection the dataset can be ahead of the last saved state.
    const deliveredItems = await loadDeliveredItems();
    reconcileState(state, deliveredItems);
    // The platform's count for this run, loaded by the SDK at start (before this segment charges).
    const platformChargedCount = isPpe ? chargingManager.getChargedEventCount(CHARGE_EVENT_NAME) : null;

    const control = createRunControl();
    const progress = {};
    let totals = null;
    let status = 'running';

    // Delta mode: a named store that outlives the run keeps the fingerprints of delivered records.
    // Opened inside the try block below, so a failure still leaves RUN_STATE and OUTPUT behind.
    let delta = null;
    const rollup = input.includeManufacturerRollup ? initRollup(state) : null;
    const deltaSummary = () => (input.deltaMode ? {
        enabled: true,
        stateStoreName: input.stateStoreName,
        newCount: state.counters.deltaNew,
        updatedCount: state.counters.deltaUpdated,
        skippedUnchangedCount: state.counters.deltaSkippedUnchanged,
        // Until the state store is loaded (or if it could not be), the tracked total is unknown.
        ...(delta ? delta.summary() : { trackedKeysTotal: null, persistError: null }),
    } : null);
    const rollupReport = () => buildRollupReport(rollup, {
        datasets, deltaMode: Boolean(delta), now, status: control.stopReason ?? status,
    });

    const statePersister = createSerialPersister({
        write: (snapshot) => setValue(STATE_KEY, snapshot),
        snapshot: () => state,
        logger,
        label: STATE_KEY,
    });
    const currentSummary = () => buildSummary({
        totals: totals ?? liveTotals(state, progress, { stopped: control.stopped }),
        isPpe,
        chargingManager,
        skipped,
        client,
        startedAt,
        now,
        status: control.stopReason ?? status,
        runSegments: state.segments,
        delta: deltaSummary(),
        manufacturerRollup: rollup
            ? { enabled: true, key: ROLLUP_KEY, manufacturerCount: Object.keys(rollup.entities).length }
            : null,
    });
    const rollupPersister = rollup ? createSerialPersister({
        write: (snapshot) => setValue(ROLLUP_KEY, snapshot),
        snapshot: rollupReport,
        logger,
        label: ROLLUP_KEY,
    }) : null;
    // Delta fingerprints first (so OUTPUT reports the stored key count), then rollups, then OUTPUT.
    const flushExtras = async () => {
        if (delta) await delta.flushSafe();
        if (rollupPersister) await rollupPersister.flushSafe();
    };
    const summaryPersister = createSerialPersister({
        write: (snapshot) => setValue(SUMMARY_KEY, snapshot),
        snapshot: currentSummary,
        logger,
        label: SUMMARY_KEY,
    });

    const handlers = registerShutdownHandlers({
        on,
        control,
        flushState: statePersister.flush,
        flushSummary: async () => {
            await flushExtras();
            await summaryPersister.flush();
        },
        logger,
    });
    const cancelTimeoutGuard = scheduleTimeoutGuard({
        timeoutAt,
        control,
        logger,
        now,
        onHardStop: async () => {
            await control.drain();
            await statePersister.flushSafe();
            await flushExtras();
            await summaryPersister.flushSafe();
        },
    });

    // RUN_STATE on every call (write-ahead and after every charge); OUTPUT at most every few seconds,
    // so even a hard kill leaves a recent cumulative summary behind.
    // Delta fingerprints: throttled too. Until a flush lands they are kept in RUN_STATE
    // (state.delta.committed), so a resurrect re-flushes them.
    let lastSummaryAt = now();
    let lastDeltaFlushAt = now();
    const background = new Set();
    const inBackground = (promise) => {
        background.add(promise);
        promise.finally(() => background.delete(promise));
    };
    const persist = async () => {
        await statePersister.flush();
        if (delta && now() - lastDeltaFlushAt >= deltaFlushIntervalMs) {
            lastDeltaFlushAt = now();
            inBackground(delta.flushSafe());
        }
        if (now() - lastSummaryAt >= summaryIntervalMs) {
            lastSummaryAt = now();
            inBackground(rollupPersister ? rollupPersister.flushSafe() : Promise.resolve());
            inBackground(summaryPersister.flushSafe());
        }
    };

    try {
        // Record this segment before anything else can happen in it.
        await statePersister.flush();
        await settlePendingBatch({
            state,
            deliveredKeys: new Set(deliveredItems.map(dedupeKey)),
            isPpe,
            charge,
            platformChargedCount,
            persist: statePersister.flush,
            runId,
            logger,
        });
        await statePersister.flush();
        if (input.deltaMode) {
            if (!openStateStore) throw new Error('deltaMode needs a state store.');
            const tracker = createDeltaTracker({
                store: await openStateStore(input.stateStoreName),
                storeName: input.stateStoreName,
                state,
                runId,
                logger,
                now,
            });
            const { trackedKeys } = await tracker.load();
            delta = tracker;
            logger.info(`Delta mode: ${trackedKeys} previously delivered records tracked in state store "${input.stateStoreName}".`);
        }
        await summaryPersister.flushSafe();
        logger.info('Starting openFDA 510(k) Clearances & Medical Device Recall Monitor (VelaGrid Labs)', {
            ...Object.fromEntries(Object.entries(input).filter(([k]) => k !== 'notes')),
            datasets,
            payPerEvent: isPpe,
            runSegment: state.segments,
            resumedRecords: state.counters.pushed,
        });

        totals = await runPipeline({
            input,
            datasets,
            state,
            client,
            isPpe,
            getRemainingBudget,
            // Write and charge are separate calls: records are written (with retry) before they are
            // charged, and each charge carries an idempotency key.
            pushData,
            charge,
            runId,
            persist,
            control,
            track: (promise) => control.track(promise),
            logger,
            progress,
            delta,
            ...(sleep ? { sleep } : {}),
        });
        status = totals.chargeError ? 'failed' : 'succeeded';
    } catch (err) {
        status = 'failed';
        throw err;
    } finally {
        cancelTimeoutGuard();
        await statePersister.flushSafe();
        await Promise.allSettled([...background]);
        await flushExtras();
        await summaryPersister.flushSafe();
        // A later segment in this process registers its own handlers; this one's state is final.
        for (const [event, handler] of Object.entries(handlers)) off(event, handler);
    }
    return { totals, summary: currentSummary(), stopReason: control.stopReason };
}

export async function main() {
    await Actor.init();

    let input;
    try {
        input = parseInput((await Actor.getInput()) ?? {});
    } catch (err) {
        if (err.name !== 'InputError') throw err;
        await Actor.fail(err.message);
        return;
    }

    const { active, skipped } = planDatasets(input);
    for (const note of input.notes) log.info(note);
    for (const entry of skipped) log.warning(entry.reason);
    if (!active.length) {
        await Actor.fail(`None of the selected datasets supports these filters. ${skipped.map((s) => s.reason).join(' ')}`);
        return;
    }

    const chargingManager = Actor.getChargingManager();
    const isPpe = Boolean(chargingManager.getPricingInfo()?.isPayPerEvent);
    const apiKey = process.env.OPENFDA_API_KEY;
    const client = createOpenFdaClient({ apiKey, maxConcurrency: input.maxConcurrency, logger: log });
    const env = Actor.getEnv();
    if (apiKey) log.info('Using an openFDA API key.');

    const runSegment = () => executeRun({
        input,
        datasets: active,
        skipped,
        client,
        isPpe,
        getValue: (key) => Actor.getValue(key),
        setValue: (key, value) => Actor.setValue(key, value),
        openStateStore: (name) => Actor.openKeyValueStore(name),
        loadDeliveredItems: loadDeliveredKeys,
        pushData: (records) => Actor.pushData(records),
        charge: ({ count, idempotencyKey }) => Actor.charge({ eventName: CHARGE_EVENT_NAME, count, idempotencyKey }),
        getRemainingBudget: () => chargingManager.calculateMaxEventChargeCountWithinLimit(CHARGE_EVENT_NAME),
        chargingManager,
        // The SDK itself calls Actor.reboot() on migrating and Actor.exit() on aborting; these handlers
        // stop new work, let the batch in flight finish, and save RUN_STATE and OUTPUT first.
        on: (event, handler) => Actor.on(event, handler),
        off: (event, handler) => Actor.off(event, handler),
        runId: env.actorRunId ?? 'local',
        timeoutAt: env.timeoutAt ?? null,
        logger: log,
    });
    let totals;
    let summary;
    let stopReason;
    try {
        ({ totals, summary, stopReason } = await runSegment());
        while (stopReason === 'migrating') {
            // Never report a migrated run as finished: on the platform the SDK's Actor.reboot() replaces
            // this container (RUN_STATE and OUTPUT are already saved). If it is still alive after the
            // wait, or when running locally, where reboot is a no-op, resume here as a new segment.
            if (Actor.isAtHome()) await new Promise((resolve) => { setTimeout(resolve, MIGRATION_WAIT_MS); });
            log.info('Resuming after the migration event.');
            ({ totals, summary, stopReason } = await runSegment());
        }
    } catch (err) {
        if (!(err instanceof DeltaStateError)) throw err;
        await Actor.fail(`${err.message} Use another stateStoreName, or delete that store to start over. `
            + 'No records were delivered or charged by this run segment.');
        return;
    }
    log.info('Run finished', summary);

    if (totals.chargeError) {
        await Actor.fail(`Billing failed after ${totals.pushed} records were delivered; the delivered records `
            + 'are kept in the dataset and the run stopped to avoid unbilled deliveries. Please retry later.');
        return;
    }

    const failedNames = totals.failedDatasets.map((f) => f.dataset).join(', ');
    if (failedNames && totals.pushed === 0) {
        await Actor.fail(`openFDA requests failed (${failedNames}). No records were delivered or charged.`);
        return;
    }

    const message = `${totals.pushed} FDA records delivered`
        + `${failedNames ? `; INCOMPLETE, failed datasets: ${failedNames}` : ''}`
        + `${skipped.length ? `; skipped datasets: ${skipped.map((s) => s.dataset).join(', ')}` : ''}`
        + `${totals.truncatedDatasets.length ? '; paging window reached, narrow your filters' : ''}`
        + `${totals.chargeLimitReached ? '; stopped at your maximum total charge' : ''}`
        + `${totals.itemLimitReached ? '; stopped at maxItems' : ''}`
        + `${stopReason === 'timeout' ? '; stopped before the run timeout, resurrect the run to continue' : ''}.`;
    await Actor.exit(message);
}

const isEntryPoint = Boolean(process.argv[1])
    && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isEntryPoint) {
    main().catch(async (err) => {
        log.exception(err, 'Fatal Actor error');
        await Actor.fail('Fatal Actor error. See the log for details.');
    });
}
