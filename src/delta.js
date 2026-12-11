/**
 * Stateful change tracking ("only what changed since the last run").
 *
 * A named key-value store keeps one compact fingerprint per record ever delivered through it:
 * a short hash per tracked field (decision, recall status, class, termination date, reason,
 * distribution, ...). On the next run a record is
 *  - "new"       when its key was never delivered through the store,
 *  - "updated"   when at least one tracked field hash differs (listed in `changedFields`),
 *  - unchanged   otherwise: skipped, never written, never charged.
 *
 * Crash safety: a fingerprint enters the store only for a record that is already in the dataset.
 * Fingerprints of the batch in flight travel inside RUN_STATE's write-ahead `pending` entry, and
 * fingerprints of committed batches in `state.delta.committed` (persisted after every charge), so a
 * resurrected segment re-flushes anything the store missed and never marks an undelivered record
 * as seen. Store writes are read-merge-write per shard, so a concurrent run's keys are kept.
 *
 * Layout of the named store:
 *  - `MANIFEST`               { format, shardCount, trackedFields, trackedKeysTotal, updatedAt, lastRunId }
 *  - `FINGERPRINTS-00`..`-NN` { format, fields: { [recordType]: string[] }, fp: { [dedupeKey]: string } }
 * Each fingerprint string is the concatenation of fixed-width (8 character) field hashes in the
 * order of `fields[recordType]`, so adding a tracked field later never re-flags old records.
 */
import { createHash } from 'node:crypto';
import { dedupeKey } from './normalize.js';
import { createSerialPersister } from './run_state.js';

export const DELTA_FORMAT = 1;
export const DEFAULT_SHARD_COUNT = 16;
export const MANIFEST_KEY = 'MANIFEST';
export const DEFAULT_STATE_STORE_NAME = 'openfda-510k-recall-delta-state';
const HASH_WIDTH = 8;
/** Placeholder for a field whose value is unknown (not in an older fingerprint, or not looked up). */
const UNKNOWN = '~'.repeat(HASH_WIDTH);

/** Fields whose change makes a previously delivered record "updated". Dotted paths into the record. */
export const DELTA_TRACKED_FIELDS = Object.freeze({
    '510k': Object.freeze([
        'status', 'details.decisionCode', 'eventDate', 'companyName', 'deviceOrProduct', 'productCode',
    ]),
    recall: Object.freeze([
        'status', 'recallClass', 'details.dateTerminated', 'decisionOrReason', 'details.distributionPattern',
        'details.rootCause', 'details.productQuantity', 'details.action',
    ]),
    enforcement: Object.freeze([
        'status', 'recallClass', 'details.dateTerminated', 'decisionOrReason', 'details.distributionPattern',
        'details.productQuantity', 'details.voluntaryMandated', 'details.centerClassificationDate',
    ]),
});

export class DeltaStateError extends Error {
    constructor(message) {
        super(message);
        this.name = 'DeltaStateError';
    }
}

export const shardKey = (index) => `FINGERPRINTS-${String(index).padStart(2, '0')}`;

export function shardOf(key, shardCount = DEFAULT_SHARD_COUNT) {
    return createHash('sha256').update(key).digest().readUInt32BE(0) % shardCount;
}

const get = (record, path) => path.split('.').reduce((value, part) => (value == null ? undefined : value[part]), record);

/** Whitespace-insensitive, null-equals-missing canonical form of one field value. */
function canonical(value) {
    if (value === undefined || value === null) return 'null';
    if (Array.isArray(value)) return JSON.stringify(value.map(canonical));
    if (typeof value === 'string') return JSON.stringify(value.replace(/\s+/g, ' ').trim());
    return JSON.stringify(value);
}

const hashValue = (value) => createHash('sha256').update(canonical(value)).digest('base64url').slice(0, HASH_WIDTH);

/** Is the current value of this field unknowable for this record (so it must not count as a change)? */
function isUnknown(record, field) {
    return field === 'recallClass' && record.recordType === 'recall' && record.details?.recallClassLookup === 'unavailable';
}

/** Per-field hashes of a record, in DELTA_TRACKED_FIELDS order (UNKNOWN where not knowable). */
export function fieldHashes(record) {
    const fields = DELTA_TRACKED_FIELDS[record.recordType] ?? [];
    return fields.map((field) => (isUnknown(record, field) ? UNKNOWN : hashValue(get(record, field))));
}

const split = (encoded) => {
    const out = [];
    for (let i = 0; i < encoded.length; i += HASH_WIDTH) out.push(encoded.slice(i, i + HASH_WIDTH));
    return out;
};

/** Re-encode a stored fingerprint written with `storedFields` into the current field order. */
function realign(encoded, storedFields, currentFields) {
    if (storedFields === currentFields || JSON.stringify(storedFields) === JSON.stringify(currentFields)) return encoded;
    const hashes = split(encoded);
    const byField = new Map(storedFields.map((field, i) => [field, hashes[i] ?? UNKNOWN]));
    return currentFields.map((field) => byField.get(field) ?? UNKNOWN).join('');
}

/**
 * Compare a record with its stored fingerprint.
 * @returns {{ changeType: 'new' | 'updated' | 'unchanged', changedFields: string[], fingerprint: string }}
 */
export function classifyRecord(record, stored) {
    const fields = DELTA_TRACKED_FIELDS[record.recordType] ?? [];
    const current = fieldHashes(record);
    if (typeof stored !== 'string') {
        // A brand-new record is stored as delivered: an unknown value is what the user received (null).
        const fingerprint = current.map((h, i) => (h === UNKNOWN ? hashValue(get(record, fields[i])) : h)).join('');
        return { changeType: 'new', changedFields: [], fingerprint };
    }
    const previous = split(stored);
    const changedFields = [];
    const merged = current.map((hash, i) => {
        const before = previous[i] ?? UNKNOWN;
        if (hash === UNKNOWN) return before; // not knowable now: keep what was delivered
        if (before !== UNKNOWN && before !== hash) changedFields.push(fields[i]);
        return hash;
    });
    return { changeType: changedFields.length ? 'updated' : 'unchanged', changedFields, fingerprint: merged.join('') };
}

/** Validate and decode one stored shard into a Map of current-format fingerprints. */
function decodeShard(value, name) {
    const out = new Map();
    if (value === null || value === undefined) return out;
    if (typeof value !== 'object' || Array.isArray(value) || typeof value.fp !== 'object' || value.fp === null) {
        throw new DeltaStateError(`Delta state store record ${name} is not a fingerprint shard written by this Actor.`);
    }
    if (Number(value.format) > DELTA_FORMAT) {
        throw new DeltaStateError(`Delta state store record ${name} was written by a newer version of this Actor (format ${value.format}).`);
    }
    const storedFields = value.fields ?? DELTA_TRACKED_FIELDS;
    for (const [key, encoded] of Object.entries(value.fp)) {
        if (typeof encoded !== 'string') continue;
        const type = key.slice(0, key.indexOf(':'));
        const current = DELTA_TRACKED_FIELDS[type];
        if (!current) continue;
        out.set(key, realign(encoded, storedFields[type] ?? current, current));
    }
    return out;
}

const encodeShard = (map) => ({
    format: DELTA_FORMAT,
    fields: DELTA_TRACKED_FIELDS,
    fp: Object.fromEntries([...map.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
});

/**
 * Change tracker bound to one named key-value store and the run's RUN_STATE.
 *
 * @param {{
 *   store: { getValue: (key: string) => Promise<any>, setValue: (key: string, value: any) => Promise<unknown> },
 *   storeName: string,
 *   state: any,
 *   runId?: string,
 *   logger?: { info: Function, warning: Function, error: Function },
 *   now?: () => number,
 * }} options
 */
export function createDeltaTracker({
    store, storeName, state, runId = 'local', logger = { info() {}, warning() {}, error() {} }, now = Date.now,
}) {
    state.delta ??= {};
    state.delta.committed ??= {};
    const { committed } = state.delta;
    /** Fingerprints known before this run segment (plus this run's committed ones). */
    const baseline = new Map();
    const dirty = new Set();
    let shardCount = DEFAULT_SHARD_COUNT;
    let shardSizes = [];
    let lastError = null;
    let loaded = false;

    async function load() {
        const manifest = await store.getValue(MANIFEST_KEY);
        if (manifest !== null && manifest !== undefined) {
            if (typeof manifest !== 'object' || Array.isArray(manifest)) {
                throw new DeltaStateError(`Delta state store "${storeName}" has an unreadable ${MANIFEST_KEY} record.`);
            }
            if (Number(manifest.format) > DELTA_FORMAT) {
                throw new DeltaStateError(`Delta state store "${storeName}" was written by a newer version of this Actor.`);
            }
            if (Number.isInteger(manifest.shardCount) && manifest.shardCount > 0 && manifest.shardCount <= 256) {
                shardCount = manifest.shardCount;
            }
        }
        shardSizes = new Array(shardCount).fill(0);
        for (let i = 0; i < shardCount; i += 1) {
            const shard = decodeShard(await store.getValue(shardKey(i)), shardKey(i));
            shardSizes[i] = shard.size;
            for (const [key, encoded] of shard) baseline.set(key, encoded);
        }
        // A resurrected segment re-flushes what the previous segment delivered (it may not have landed).
        for (const [key, encoded] of Object.entries(committed)) {
            if (!baseline.has(key)) shardSizes[shardOf(key, shardCount)] += 1;
            baseline.set(key, encoded);
            dirty.add(shardOf(key, shardCount));
        }
        loaded = true;
        return { trackedKeys: baseline.size };
    }

    /** @returns {{ changeType: 'new' | 'updated' | 'unchanged', changedFields: string[], fingerprint: string }} */
    function classify(record) {
        if (!loaded) throw new Error('Delta tracker used before load().');
        return classifyRecord(record, baseline.get(dedupeKey(record)));
    }

    /** Record a fingerprint for a record that is already in the dataset. */
    function commit(key, fingerprint) {
        if (typeof fingerprint !== 'string') return;
        if (!baseline.has(key)) shardSizes[shardOf(key, shardCount)] += 1;
        committed[key] = fingerprint;
        baseline.set(key, fingerprint);
        dirty.add(shardOf(key, shardCount));
    }

    const trackedKeysTotal = () => shardSizes.reduce((a, b) => a + b, 0);

    async function writeDirty() {
        if (!dirty.size) return;
        const shards = [...dirty].sort((a, b) => a - b);
        dirty.clear();
        // Group synchronously: anything committed from now on marks its shard dirty again.
        const byShard = new Map(shards.map((i) => [i, []]));
        for (const [key, encoded] of Object.entries(committed)) byShard.get(shardOf(key, shardCount))?.push([key, encoded]);
        try {
            for (const index of shards) {
                const current = decodeShard(await store.getValue(shardKey(index)), shardKey(index));
                for (const [key, encoded] of byShard.get(index)) current.set(key, encoded);
                await store.setValue(shardKey(index), encodeShard(current));
                shardSizes[index] = Math.max(shardSizes[index], current.size);
            }
            await store.setValue(MANIFEST_KEY, {
                format: DELTA_FORMAT,
                actor: 'openfda-510k-recall-actor',
                shardCount,
                trackedFields: DELTA_TRACKED_FIELDS,
                trackedKeysTotal: trackedKeysTotal(),
                updatedAt: new Date(now()).toISOString(),
                lastRunId: runId,
            });
            lastError = null;
        } catch (err) {
            for (const index of shards) dirty.add(index);
            lastError = err?.message ?? String(err);
            throw err;
        }
    }

    const persister = createSerialPersister({
        write: () => writeDirty(),
        snapshot: () => null,
        logger,
        label: `delta state store "${storeName}"`,
    });

    return {
        load,
        classify,
        commit,
        /** Write every shard with fingerprints not yet stored. Rejects on failure. */
        flush: () => persister.flush(),
        /** Same, but logs instead of rejecting (RUN_STATE keeps the fingerprints for a retry). */
        flushSafe: () => persister.flushSafe(),
        get pendingShards() { return dirty.size; },
        summary: () => ({
            stateStoreName: storeName,
            trackedKeysTotal: trackedKeysTotal(),
            persistError: dirty.size ? lastError : null,
        }),
    };
}
