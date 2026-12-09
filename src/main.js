import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Actor, log } from 'apify';
import { parseInput } from './input.js';
import { createOpenFdaClient } from './client.js';
import { planDatasets } from './queries.js';
import { CHARGE_EVENT_NAME, initState, reconcileState, runPipeline } from './pipeline.js';

export const STATE_KEY = 'RUN_STATE';
const PERSIST_INTERVAL_MS = 2000;

/** Throttled RUN_STATE writer. Writes never overlap, so an older snapshot cannot land last. */
export function createStatePersister(state, setValue, { intervalMs = PERSIST_INTERVAL_MS, now = Date.now } = {}) {
    let lastSaved = 0;
    let chain = Promise.resolve();
    return ({ force = false } = {}) => {
        if (!force && now() - lastSaved < intervalMs) return chain;
        lastSaved = now();
        chain = chain.catch(() => {}).then(() => setValue(STATE_KEY, structuredClone(state)));
        return chain;
    };
}

/**
 * The KV `OUTPUT` summary. `charged` is the exact count of the Actor's own custom event from the
 * charging manager (it survives migrations); synthetic `apify-*` events are never merged in.
 */
export function buildSummary({ totals, isPpe, chargingManager, skipped = [], client, startedAt, now = Date.now }) {
    const { chargeError, ...rest } = totals;
    return {
        actor: 'openfda-510k-recall-actor',
        vendor: 'VelaGrid Labs',
        chargeEvent: CHARGE_EVENT_NAME,
        ...rest,
        charged: isPpe ? chargingManager.getChargedEventCount(CHARGE_EVENT_NAME) : 0,
        chargeError: chargeError ?? null,
        skippedDatasets: skipped,
        openFdaRequests: client?.stats?.requests ?? 0,
        retries: client?.stats?.retries ?? 0,
        elapsedMs: now() - startedAt,
        finishedAt: new Date(now()).toISOString(),
    };
}

async function loadDeliveredKeys() {
    const dataset = await Actor.openDataset();
    const items = [];
    for (;;) {
        const page = await dataset.getData({ offset: items.length, limit: 1000, fields: ['recordType', 'recordId'] });
        items.push(...page.items);
        if (page.items.length < 1000) return items;
    }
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

    const state = initState((await Actor.getValue(STATE_KEY)) ?? {});
    // After a migration or resurrection the dataset can be ahead of the last saved state.
    reconcileState(state, await loadDeliveredKeys());
    const persist = createStatePersister(state, (key, value) => Actor.setValue(key, value));
    const persistNow = () => persist({ force: true }).catch((err) => log.warning(`Could not save state: ${err.message}`));
    let aborting = false;
    // The SDK itself calls Actor.reboot() on migrating and Actor.exit() on aborting; these save progress first.
    Actor.on('persistState', persistNow);
    Actor.on('migrating', persistNow);
    Actor.on('aborting', () => {
        aborting = true;
        return persistNow();
    });

    const chargingManager = Actor.getChargingManager();
    const isPpe = Boolean(chargingManager.getPricingInfo()?.isPayPerEvent);
    const apiKey = process.env.OPENFDA_API_KEY;
    const client = createOpenFdaClient({ apiKey, maxConcurrency: input.maxConcurrency, logger: log });

    const { notes, ...options } = input;
    log.info('Starting openFDA 510(k) Clearances & Medical Device Recall Monitor (VelaGrid Labs)', {
        ...options,
        datasets: active,
        authenticated: Boolean(apiKey),
        payPerEvent: isPpe,
        resumedRecords: state.counters.pushed,
    });

    const startedAt = Date.now();
    const totals = await runPipeline({
        input,
        datasets: active,
        state,
        client,
        isPpe,
        getRemainingBudget: () => chargingManager.calculateMaxEventChargeCountWithinLimit(CHARGE_EVENT_NAME),
        // Write and charge are separate calls: records are written (with retry) before they are
        // charged, and each charge carries an idempotency key.
        pushData: (records) => Actor.pushData(records),
        charge: ({ count, idempotencyKey }) => Actor.charge({ eventName: CHARGE_EVENT_NAME, count, idempotencyKey }),
        runId: Actor.getEnv().actorRunId ?? 'local',
        persist: (_state, opts) => persist(opts),
        shouldStop: () => aborting,
        logger: log,
    });

    const summary = buildSummary({
        totals, isPpe, chargingManager, skipped, client, startedAt,
    });
    await Actor.setValue('OUTPUT', summary);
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
        + `${totals.itemLimitReached ? '; stopped at maxItems' : ''}.`;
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
