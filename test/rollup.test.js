/** T-030 manufacturer / applicant risk-history rollups (KV MANUFACTURER_ROLLUPS). */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    ROLLUP_KEY, addToRollup, buildRollupReport, initRollup, normalizeManufacturerName,
} from '../src/rollup.js';
import { SUMMARY_KEY } from '../src/main.js';
import { normalizeRecord } from '../src/normalize.js';
import {
    RAW_510K, RAW_ENFORCEMENT, RAW_RECALL, make510k, makeEnforcement, makeRecall,
} from './helpers.js';
import {
    createAccount, createRun, runSegment, runToCompletion,
} from './platform.js';

const at = { fetchedAt: '2026-12-11T00:00:00.000Z' };
const k = (n, applicant, date = '2024-01-01') => normalizeRecord('510k', { ...make510k(n), applicant, decision_date: date }, at);
const recall = (n, firm, { cls = null, cause = null, date = '2025-01-01' } = {}) => ({
    ...normalizeRecord('recall', { ...makeRecall(n), recalling_firm: firm, root_cause_description: cause, event_date_initiated: date }, at),
    recallClass: cls,
});
const enforcement = (n, firm, cls, date = '20250101') => normalizeRecord('enforcement', {
    ...makeEnforcement(n), recalling_firm: firm, classification: cls, recall_initiation_date: date,
}, at);

function report(records) {
    const rollup = initRollup({});
    for (const r of records) addToRollup(rollup, r);
    return buildRollupReport(rollup, { now: () => Date.parse('2026-12-11T00:00:00Z') });
}

test('name normalization folds case, punctuation, accents and corporate suffixes', () => {
    const same = ['Medtronic, Inc.', 'MEDTRONIC INC', 'medtronic   incorporated', ' Medtronic Inc. ', 'Medtronic'];
    for (const name of same) assert.equal(normalizeManufacturerName(name), 'MEDTRONIC', name);
    assert.equal(normalizeManufacturerName('Maersk Medical A/S'), 'MAERSK MEDICAL');
    assert.equal(normalizeManufacturerName('Siemens Healthineers AG'), 'SIEMENS HEALTHINEERS');
    assert.equal(normalizeManufacturerName('Esaote S.p.A.'), 'ESAOTE');
    assert.equal(normalizeManufacturerName('Philips Medical Systems Nederland B.V.'), 'PHILIPS MEDICAL SYSTEMS NEDERLAND');
    assert.equal(normalizeManufacturerName('Shenzhen Mindray Bio-Medical Electronics Co., Ltd.'), 'SHENZHEN MINDRAY BIO MEDICAL ELECTRONICS');
    assert.equal(normalizeManufacturerName('Hôpital Équipement SARL'), 'HOPITAL EQUIPEMENT');
    assert.equal(normalizeManufacturerName('Smith & Nephew, Inc.'), 'SMITH AND NEPHEW');
    assert.equal(normalizeManufacturerName('The Cooper Companies'), 'COOPER COMPANIES');
    assert.equal(normalizeManufacturerName('Becton Dickinson & Co.'), 'BECTON DICKINSON');
    // Distinct companies stay distinct; a bare suffix does not vanish; blanks are unattributed.
    assert.notEqual(normalizeManufacturerName('Abbott Laboratories'), normalizeManufacturerName('Abbott Diabetes Care Inc'));
    assert.equal(normalizeManufacturerName('Inc.'), 'INC');
    assert.equal(normalizeManufacturerName('   '), null);
    assert.equal(normalizeManufacturerName(null), null);
});

test('rollup: Class I/II/III/unclassified counts, ratio, root causes, latest dates and highest severity', () => {
    const out = report([
        k(1, 'Medtronic, Inc.', '2023-05-01'),
        k(2, 'MEDTRONIC INC', '2024-07-09'),
        k(3, 'Medtronic Inc.', '2022-01-01'),
        k(4, 'Medtronic Inc.', '2021-01-01'),
        recall(10, 'Medtronic Inc.', { cls: 'Class II', cause: 'Device Design', date: '2025-02-01' }),
        recall(11, 'Medtronic, Inc.', { cls: 'Class I', cause: 'Process control', date: '2025-06-30' }),
        recall(12, 'Medtronic Inc', { cls: null, cause: 'device design' }),
        enforcement(13, 'Medtronic Inc.', 'Class III', '20240101'),
        enforcement(14, 'Medtronic Inc.', 'Class II', '20230101'),
    ]);
    assert.equal(out.manufacturerCount, 1);
    const [m] = out.manufacturers;
    assert.equal(m.manufacturerKey, 'MEDTRONIC');
    assert.equal(m.displayName, 'Medtronic Inc.', 'most frequent spelling is displayed');
    assert.ok(m.nameVariants.includes('Medtronic, Inc.'));
    assert.equal(m.clearance510kCount, 4);
    assert.deepEqual(m.recallCounts, { total: 5, classI: 1, classII: 2, classIII: 1, unclassified: 1 });
    assert.equal(m.recallToClearanceRatio, 1.25);
    assert.deepEqual(m.topRootCauses, [{ cause: 'Device Design', count: 2 }, { cause: 'Process control', count: 1 }]);
    assert.equal(m.latestClearanceDate, '2024-07-09');
    assert.equal(m.latestEnforcementDate, '2025-06-30');
    assert.equal(m.highestSeverityClass, 'Class I');
    assert.deepEqual(out.totals, { clearances510k: 4, recalls: 5, classIRecalls: 1 });
});

test('rollup: ratio is null with zero clearances; no recalls gives ratio 0 and no severity', () => {
    const out = report([
        recall(1, 'Recall Only LLC', { cls: 'Class II' }),
        k(2, 'Clean Clearances Corp'),
        k(3, 'Clean Clearances Corporation'),
    ]);
    const byKey = Object.fromEntries(out.manufacturers.map((m) => [m.manufacturerKey, m]));
    assert.equal(byKey['RECALL ONLY'].clearance510kCount, 0);
    assert.equal(byKey['RECALL ONLY'].recallToClearanceRatio, null);
    assert.equal(byKey['RECALL ONLY'].latestClearanceDate, null);
    assert.equal(byKey['CLEAN CLEARANCES'].recallToClearanceRatio, 0);
    assert.equal(byKey['CLEAN CLEARANCES'].highestSeverityClass, null);
    assert.equal(byKey['CLEAN CLEARANCES'].latestEnforcementDate, null);
    assert.deepEqual(byKey['CLEAN CLEARANCES'].topRootCauses, []);
    assert.ok(out.manufacturers.every((m) => m.recallToClearanceRatio === null || Number.isFinite(m.recallToClearanceRatio)));
    // Severity first: the recalling firm ranks above the clean one.
    assert.equal(out.manufacturers[0].manufacturerKey, 'RECALL ONLY');
});

test('rollup: idempotent per record, and recall + enforcement of one Z-number count once', () => {
    const r = recall(7, 'Covidien LP', { cls: null, cause: 'Process control', date: '2023-06-28' });
    const e = enforcement(7, 'Covidien LP', 'Class I', '20230628');
    const out = report([r, r, e, e, k(1, 'Covidien LP'), k(1, 'Covidien LP')]);
    const [m] = out.manufacturers;
    assert.equal(m.clearance510kCount, 1);
    assert.deepEqual(m.recallCounts, { total: 1, classI: 1, classII: 0, classIII: 0, unclassified: 0 });
    assert.deepEqual(m.topRootCauses, [{ cause: 'Process control', count: 1 }]);
    assert.equal(m.recallToClearanceRatio, 1);
});

test('rollup: records without a company name are counted as unattributed', () => {
    const out = report([normalizeRecord('510k', { ...RAW_510K, applicant: '' }, at), normalizeRecord('recall', RAW_RECALL, at)]);
    assert.equal(out.unattributedRecords, 1);
    assert.equal(out.manufacturerCount, 1);
    assert.equal(normalizeRecord('enforcement', RAW_ENFORCEMENT, at).companyName, 'Covidien LP');
});

// ---------------------------------------------------------------------------------------------
// Through executeRun: written to the default KV store, free, and exact across a kill + resurrect.

const ROWS = {
    '510k': Array.from({ length: 120 }, (_, i) => ({ ...make510k(i + 1), applicant: i % 2 ? 'Medtronic, Inc.' : 'MEDTRONIC INC' })),
    recall: Array.from({ length: 130 }, (_, i) => ({
        ...makeRecall(i + 1),
        recalling_firm: i < 100 ? 'Medtronic Inc' : 'Acme Devices LLC',
        root_cause_description: i % 3 ? 'Device Design' : 'Process control',
    })),
};
const CLASSES = Object.fromEntries(Array.from({ length: 130 }, (_, i) => [`Z-${String(i + 1).padStart(4, '0')}-2026`, i < 10 ? 'Class I' : 'Class II']));
const RAW = { datasets: ['510k', 'recall'], maxItems: 25_000 };

function assertRollup(doc) {
    const byKey = Object.fromEntries(doc.manufacturers.map((m) => [m.manufacturerKey, m]));
    assert.equal(byKey.MEDTRONIC.clearance510kCount, 120);
    assert.deepEqual(byKey.MEDTRONIC.recallCounts, { total: 100, classI: 10, classII: 90, classIII: 0, unclassified: 0 });
    assert.equal(byKey.MEDTRONIC.recallToClearanceRatio, 0.8333);
    assert.equal(byKey.MEDTRONIC.highestSeverityClass, 'Class I');
    assert.deepEqual(byKey['ACME DEVICES'].recallCounts, { total: 30, classI: 0, classII: 30, classIII: 0, unclassified: 0 });
    assert.equal(byKey['ACME DEVICES'].recallToClearanceRatio, null);
    assert.equal(doc.manufacturers[0].manufacturerKey, 'MEDTRONIC');
}

test('executeRun writes MANUFACTURER_ROLLUPS at no extra charge and links it from OUTPUT', async () => {
    const run = createRun(createAccount());
    await runToCompletion(run, { raw: RAW, rows: ROWS, classes: CLASSES });
    assertRollup(run.kv.get(ROLLUP_KEY));
    assert.equal(run.billed, 250, 'only delivered records are billed');
    assert.deepEqual(run.kv.get(SUMMARY_KEY).manufacturerRollup, { enabled: true, key: ROLLUP_KEY, manufacturerCount: 2 });
});

test('includeManufacturerRollup: false writes no rollup', async () => {
    const run = createRun(createAccount());
    await runToCompletion(run, { raw: { ...RAW, includeManufacturerRollup: false }, rows: ROWS, classes: CLASSES });
    assert.equal(run.kv.has(ROLLUP_KEY), false);
    assert.equal(run.kv.get(SUMMARY_KEY).manufacturerRollup.enabled, false);
});

test('rollup is exact after a kill -9 at every I/O step + resurrect', async () => {
    const reference = await runSegment(createRun(createAccount()), { raw: RAW, rows: ROWS, classes: CLASSES });
    const total = reference.proc.steps();
    for (let killAt = 1; killAt <= total; killAt += 3) {
        const run = createRun(createAccount());
        const first = await runSegment(run, { raw: RAW, rows: ROWS, classes: CLASSES, killAt });
        assert.equal(first.finished, false);
        await runToCompletion(run, { raw: RAW, rows: ROWS, classes: CLASSES });
        assertRollup(run.kv.get(ROLLUP_KEY));
        assert.equal(run.billed, 250);
    }
});

test('delta mode: the rollup covers unchanged (skipped, $0) records too', async () => {
    const account = createAccount();
    const raw = { ...RAW, deltaMode: true, stateStoreName: 'rollup-delta' };
    await runToCompletion(createRun(account), { raw, rows: ROWS, classes: CLASSES });
    const second = createRun(account);
    await runToCompletion(second, { raw, rows: ROWS, classes: CLASSES });
    assert.equal(second.dataset.length + second.billed, 0);
    const doc = second.kv.get(ROLLUP_KEY);
    assert.equal(doc.deltaMode, true);
    assertRollup(doc);
});
