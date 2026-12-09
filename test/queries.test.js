import test from 'node:test';
import assert from 'node:assert/strict';
import {
    anyOf, buildSearch, isSafeRecallNumber, phrase, planDatasets, sanitizeTerm, sortFor,
} from '../src/queries.js';
import { input } from './helpers.js';

const HOSTILE = [
    'x" OR applicant:"medtronic',
    'x\\" OR k_number:*',
    'a") AND _exists_:k_number OR ("',
    '/.*(a+)+$/',
    'foo~2 bar^10 *?',
    'x\n\r\t" TO ]',
    '＂ OR ＂', // full-width quotes normalize to ASCII quotes under NFKD
    'a＼＂ OR b',
];

test('hostile strings cannot leave the quoted phrase', () => {
    for (const hostile of HOSTILE) {
        const term = sanitizeTerm(hostile);
        assert.doesNotMatch(term, /["\\*?~^!|\n]/, hostile);
        const search = buildSearch('510k', input({ applicants: [hostile] }));
        assert.match(search, /^applicant:"[^"\\]*"$/, hostile);
    }
});

test('operators typed by a user stay literal text inside the phrase', () => {
    const search = buildSearch('recall', input({ searchQuery: 'pump" OR recall_status:"x' }));
    const phrases = search.match(/"[^"]*"/g);
    assert.equal(phrases.length, 2);
    assert.equal(search.replace(/"[^"]*"/g, '"_"'), '(product_description:"_" OR reason_for_recall:"_")');
});

test('real company punctuation survives sanitizing', () => {
    for (const name of ['Johnson & Johnson', 'Becton, Dickinson and Company', "O'Brien (USA) Co./Ltd.", '3M + Co-op']) {
        assert.equal(sanitizeTerm(name), name);
    }
    assert.equal(sanitizeTerm('O’Brien – Labs™'), "O'Brien - LabsTM");
});

test('sanitizing is fast on adversarial input', () => {
    const started = performance.now();
    sanitizeTerm('a!'.repeat(1_000_000));
    sanitizeTerm(' '.repeat(1_000_000));
    assert.ok(performance.now() - started < 500);
});

test('a value made only of full-width quote characters is empty', () => {
    assert.equal(sanitizeTerm('＼＂'), '');
});

test('phrase() refuses anything that could break out', () => {
    assert.throws(() => phrase('a"b'));
    assert.throws(() => phrase('a\\'));
    assert.throws(() => phrase(''));
});

test('multiple values use grouped OR', () => {
    assert.equal(anyOf('product_code', ['FPA']), 'product_code:"FPA"');
    assert.equal(anyOf('product_code', ['FPA', 'DXY']), 'product_code:("FPA" "DXY")');
});

test('date windows use each endpoint\'s date field and YYYYMMDD', () => {
    const both = input({ dateFrom: '2024-01-01', dateTo: '2024-01-31' });
    assert.equal(buildSearch('510k', both), 'decision_date:[20240101 TO 20240131]');
    assert.equal(buildSearch('recall', both), 'event_date_initiated:[20240101 TO 20240131]');
    assert.equal(buildSearch('enforcement', both), 'recall_initiation_date:[20240101 TO 20240131]');
    assert.equal(buildSearch('510k', input({ dateFrom: '2024-01-01' })), 'decision_date:[20240101 TO 29991231]');
    assert.equal(buildSearch('510k', input({ dateTo: '2024-01-01' })), 'decision_date:[19000101 TO 20240101]');
    assert.equal(sortFor('enforcement'), 'recall_initiation_date:desc');
});

test('filters are ANDed with per-endpoint field names', () => {
    const all = input({ applicants: ['Medtronic'], productCodes: ['DXY'], kNumbers: ['K240001'] });
    assert.equal(buildSearch('510k', all), 'applicant:"Medtronic" AND product_code:"DXY" AND k_number:"K240001"');
    assert.equal(buildSearch('recall', all), 'recalling_firm:"Medtronic" AND product_code:"DXY" AND k_numbers:"K240001"');
    assert.equal(buildSearch('510k', input({})), null);
});

test('recall class is filtered upstream for enforcement and after the join for recall', () => {
    const classes = input({ recallClasses: ['Class I', 'Class II'] });
    assert.equal(buildSearch('enforcement', classes), 'classification.exact:("Class I" "Class II")');
    assert.equal(buildSearch('recall', classes), null);
});

test('datasets that cannot honor a filter are skipped, never queried unfiltered', () => {
    const all = ['510k', 'recall', 'enforcement'];
    assert.deepEqual(planDatasets(input({ datasets: all, productCodes: ['FPA'] })).active, ['510k', 'recall']);
    assert.deepEqual(planDatasets(input({ datasets: all, kNumbers: ['K240001'] })).active, ['510k', 'recall']);
    assert.deepEqual(planDatasets(input({ datasets: all, recallClasses: ['Class I'] })).active, ['recall', 'enforcement']);
    const none = planDatasets(input({ datasets: ['enforcement'], productCodes: ['FPA'] }));
    assert.deepEqual(none.active, []);
    assert.match(none.skipped[0].reason, /productCodes/);
});

test('only plain recall numbers go back into a lookup query', () => {
    assert.ok(isSafeRecallNumber('Z-650/51-03'));
    assert.ok(!isSafeRecallNumber('Z-1" OR "'));
});
