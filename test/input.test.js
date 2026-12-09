import test from 'node:test';
import assert from 'node:assert/strict';
import { InputError, parseInput } from '../src/input.js';

const rejects = (raw, pattern) => assert.throws(() => parseInput(raw), (err) => {
    assert.ok(err instanceof InputError, err.message);
    assert.match(err.message, pattern);
    return true;
});

test('empty input gets safe defaults', () => {
    const parsed = parseInput({});
    assert.deepEqual(parsed.datasets, ['510k', 'recall']);
    assert.equal(parsed.maxItems, 100);
    assert.equal(parsed.maxConcurrency, 2);
    assert.deepEqual(parsed.applicants, []);
    assert.equal(parsed.searchQuery, null);
    assert.deepEqual(parseInput({ datasets: [] }).datasets, ['510k', 'recall']);
});

test('non-object input and unknown datasets are rejected', () => {
    rejects([], /JSON object/);
    rejects({ datasets: ['drug'] }, /Unknown dataset/);
    rejects({ datasets: '510k' }, /array/);
    rejects({ applicants: [42] }, /only strings/);
});

test('product codes are validated and upper-cased', () => {
    assert.deepEqual(parseInput({ productCodes: ['fpa', ' FPA ', 'DXY'] }).productCodes, ['FPA', 'DXY']);
    for (const bad of ['FP', 'FPAA', 'F-A', 'FP*', 'a" OR', 'ÄBC']) rejects({ productCodes: [bad] }, /product code/);
});

test('510(k) numbers are normalized and validated', () => {
    assert.deepEqual(
        parseInput({ kNumbers: ['k240001', ' K 240001 ', 'den-180001', 'BK200001'] }).kNumbers,
        ['K240001', 'DEN180001', 'BK200001'],
    );
    for (const bad of ['240001', 'K24001', 'K2400011', 'P150001', 'K*', 'K240001" OR "']) {
        rejects({ kNumbers: [bad] }, /510\(k\) number/);
    }
});

test('recall classes accept any case and reject others', () => {
    assert.deepEqual(parseInput({ recallClasses: ['class i', 'Class III'] }).recallClasses, ['Class I', 'Class III']);
    rejects({ recallClasses: ['Class IV'] }, /recall class/);
});

test('dates must be real YYYY-MM-DD dates in order', () => {
    const parsed = parseInput({ dateFrom: '2024-02-29', dateTo: '2024-03-01' });
    assert.equal(parsed.dateFrom, '2024-02-29');
    for (const bad of ['2023-02-29', '2024-13-01', '20240101', '01/02/2024', '2024-1-1', '1700-01-01', 20240101]) {
        rejects({ dateFrom: bad }, /dateFrom/);
    }
    rejects({ dateFrom: '2024-05-01', dateTo: '2024-04-01' }, /must not be after/);
    assert.equal(parseInput({ dateFrom: '' }).dateFrom, null);
});

test('numeric bounds are enforced', () => {
    assert.equal(parseInput({ maxItems: 25000 }).maxItems, 25000);
    for (const bad of [0, 25001, 1.5, '10', -1]) rejects({ maxItems: bad }, /maxItems/);
    for (const bad of [0, 6]) rejects({ maxConcurrency: bad }, /maxConcurrency/);
});

test('a filter can never silently disappear and widen a billed query', () => {
    rejects({ applicants: ['', '  '] }, /only blank/);
    rejects({ applicants: ['"\\*?'] }, /no searchable/);
    rejects({ applicants: ['&&&'] }, /no searchable/);
    rejects({ searchQuery: '株式会社' }, /no searchable/);
    assert.equal(parseInput({ searchQuery: '   ' }).searchQuery, null);
});

test('list and length caps', () => {
    rejects({ applicants: Array(51).fill('x') }, /at most 50/);
    rejects({ applicants: ['x'.repeat(121)] }, /at most 120/);
    rejects({ kNumbers: Array(201).fill('K240001') }, /at most 200/);
    rejects({ searchQuery: 'x'.repeat(101) }, /at most 100/);
});

test('changed search terms are reported', () => {
    const parsed = parseInput({ applicants: ['Dräger'] });
    assert.deepEqual(parsed.applicants, ['Drager']);
    assert.equal(parsed.notes.length, 1);
});
