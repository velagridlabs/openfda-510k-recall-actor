import test from 'node:test';
import assert from 'node:assert/strict';
import { dedupeKey, isoDate, normalizeRecord, productCode } from '../src/normalize.js';
import { RAW_510K, RAW_ENFORCEMENT, RAW_RECALL } from './helpers.js';

const FIELDS = [
    'recordType', 'recordId', 'companyName', 'deviceOrProduct', 'productCode', 'kNumbers', 'recallClass',
    'status', 'eventDate', 'decisionOrReason', 'advisoryCommittee', 'sourceEndpoint', 'fetchedAt', 'changeType',
    'changedFields', 'details',
];
const at = { fetchedAt: '2026-12-09T00:00:00.000Z' };

test('all three endpoints share one top-level shape', () => {
    for (const [dataset, raw] of [['510k', RAW_510K], ['recall', RAW_RECALL], ['enforcement', RAW_ENFORCEMENT]]) {
        assert.deepEqual(Object.keys(normalizeRecord(dataset, raw, at)).sort(), [...FIELDS].sort(), dataset);
    }
});

test('510(k) mapping', () => {
    const r = normalizeRecord('510k', RAW_510K, at);
    assert.equal(dedupeKey(r), '510k:K991759');
    assert.equal(r.companyName, 'Maersk Medical A/S');
    assert.deepEqual(r.kNumbers, ['K991759']);
    assert.equal(r.eventDate, '1999-06-25');
    assert.equal(r.recallClass, null);
    assert.equal(r.advisoryCommittee, 'General Hospital');
    assert.equal(r.details.deviceClass, '2');
    assert.equal(r.details.address, '12744 San Fernando Rd.');
    assert.equal(r.sourceEndpoint, 'https://api.fda.gov/device/510k.json');
});

test('recall mapping ignores openfda k-numbers, which describe the whole product code', () => {
    const r = normalizeRecord('recall', RAW_RECALL, at);
    assert.equal(r.recordId, 'Z-0528-2027');
    assert.deepEqual(r.kNumbers, ['K243861']);
    assert.equal(r.advisoryCommittee, 'Anesthesiology');
    assert.equal(r.status, 'Open, Classified');
    assert.equal(r.decisionOrReason, 'A hole may develop in the bellows.');
    assert.equal(r.details.datePosted, '2026-12-02');
    assert.doesNotMatch(JSON.stringify(r), /K961882/);
    assert.deepEqual(normalizeRecord('recall', { ...RAW_RECALL, k_numbers: undefined }, at).kNumbers, []);
});

test('enforcement mapping converts YYYYMMDD and drops N/A', () => {
    const r = normalizeRecord('enforcement', RAW_ENFORCEMENT, at);
    assert.equal(r.recordId, 'Z-2372-2023');
    assert.equal(r.eventDate, '2023-06-28');
    assert.equal(r.recallClass, 'Class I');
    assert.equal(r.productCode, null);
    assert.equal(r.details.reportDate, '2023-08-23');
    assert.equal(r.details.address, null);
});

test('rows without an ID get a stable fallback', () => {
    const blank = { ...RAW_ENFORCEMENT, recall_number: '' };
    const id = normalizeRecord('enforcement', blank, at).recordId;
    assert.match(id, /^event-92660-[0-9a-f]{12}$/);
    assert.equal(normalizeRecord('enforcement', { ...blank }, at).recordId, id);
    assert.equal(normalizeRecord('recall', { ...RAW_RECALL, product_res_number: '' }, at).recordId, 'cfres-223559');
});

test('date and product code quirks', () => {
    assert.equal(isoDate('20230628'), '2023-06-28');
    assert.equal(isoDate('2023-06-28'), '2023-06-28');
    assert.equal(isoDate(''), null);
    assert.equal(isoDate(undefined), null);
    assert.equal(productCode('IZL--'), 'IZL');
    assert.equal(productCode(''), null);
});

test('huge text fields are truncated', () => {
    const r = normalizeRecord('recall', { ...RAW_RECALL, code_info: 'x'.repeat(50_000) }, at);
    assert.equal(r.details.codeInfo.length, 20_001);
});
