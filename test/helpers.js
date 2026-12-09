import { parseInput } from '../src/input.js';

export const input = (raw = {}) => parseInput(raw);

export function jsonResponse(status, body, headers = {}) {
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });
}

export const notFound = () => jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'No matches found!' } });

// Shapes copied from live openFDA responses (December 2026), trimmed.
export const RAW_510K = {
    k_number: 'K991759',
    applicant: 'Maersk Medical A/S',
    device_name: 'MAERSK MEDICAL CONTOUR INFUSION SET',
    product_code: 'FPA',
    decision_date: '1999-06-25',
    decision_code: 'SESE',
    decision_description: 'Substantially Equivalent',
    date_received: '1999-05-24',
    clearance_type: 'Traditional',
    advisory_committee: 'HO',
    advisory_committee_description: 'General Hospital',
    address_1: '12744 San Fernando Rd.',
    address_2: '',
    city: 'Sylmar',
    state: 'CA',
    zip_code: '91342',
    postal_code: '91342',
    country_code: 'US',
    openfda: { device_class: '2', regulation_number: '880.5440', registration_number: ['1', '2', '3'] },
};

export const RAW_RECALL = {
    cfres_id: '223559',
    product_res_number: 'Z-0528-2027',
    event_date_initiated: '2026-09-26',
    event_date_posted: '2026-12-02',
    recall_status: 'Open, Classified',
    res_event_number: '100205',
    product_code: 'BTM',
    k_numbers: ['K243861'],
    product_description: 'ButterflyBVM Single-Use Bag-Valve-Mask Resuscitator',
    recalling_firm: 'COMPACT MEDICAL INC.',
    reason_for_recall: 'A hole may develop in the bellows.',
    root_cause_description: 'Process control',
    openfda: { k_number: ['K961882', 'K923762'], medical_specialty_description: 'Anesthesiology', device_class: '2' },
};

export const RAW_ENFORCEMENT = {
    recall_number: 'Z-2372-2023',
    recalling_firm: 'Covidien LP',
    product_description: 'MAHURKAR 12 Fr High Pressure Triple Lumen Acute Dialysis Catheter',
    reason_for_recall: 'Catheter center lumen was found to have an occlusion.',
    classification: 'Class I',
    status: 'Ongoing',
    recall_initiation_date: '20230628',
    report_date: '20230823',
    center_classification_date: '20230811',
    event_id: '92660',
    product_type: 'Devices',
    address_2: 'N/A',
    country: 'United States',
    openfda: {},
};

export const make510k = (n) => ({ ...RAW_510K, k_number: `K${String(n).padStart(6, '0')}` });
export const makeRecall = (n) => ({ ...RAW_RECALL, product_res_number: `Z-${String(n).padStart(4, '0')}-2026` });
export const makeEnforcement = (n) => ({ ...RAW_ENFORCEMENT, recall_number: `Z-${String(n).padStart(4, '0')}-2026` });

/** In-memory openFDA: honors skip/limit and answers class lookups from `classes`. */
export function fakeClient(rows = {}, { classes = {}, fail = {} } = {}) {
    const calls = [];
    return {
        calls,
        stats: { requests: 0, retries: 0 },
        async search(dataset, params) {
            calls.push({ dataset, ...params });
            const isLookup = params.search?.startsWith('recall_number');
            const failure = fail[isLookup ? 'lookup' : dataset];
            if (failure) throw failure;
            if (isLookup) {
                const results = Object.entries(classes)
                    .filter(([id]) => params.search.includes(`"${id}"`))
                    .map(([recall_number, classification]) => ({ recall_number, classification }));
                return { results, total: results.length };
            }
            const all = rows[dataset] ?? [];
            const skip = params.skip ?? 0;
            return { results: all.slice(skip, skip + params.limit), total: all.length };
        },
    };
}

/**
 * Dataset + PPE budget stand-in. `budget` counts affordable events. Writes and charges are
 * separate calls, like Actor.pushData() and Actor.charge(); charges are deduplicated by
 * idempotency key, like the platform.
 */
export function fakeSink({ budget = Infinity } = {}) {
    const items = [];
    const batches = [];
    const chargeCalls = [];
    const keys = new Set();
    let charged = 0;
    return {
        items,
        batches,
        chargeCalls,
        get charged() { return charged; },
        getRemainingBudget: () => budget - charged,
        pushData: async (records) => {
            if (records.length > budget - charged) throw new Error('pushed beyond budget');
            batches.push(records.length);
            items.push(...structuredClone(records));
        },
        charge: async ({ count, idempotencyKey }) => {
            chargeCalls.push({ count, idempotencyKey });
            if (keys.has(idempotencyKey)) return { chargedCount: 0, eventChargeLimitReached: charged >= budget };
            keys.add(idempotencyKey);
            const chargedCount = Math.min(count, budget - charged);
            charged += chargedCount;
            return { chargedCount, eventChargeLimitReached: charged >= budget };
        },
    };
}
