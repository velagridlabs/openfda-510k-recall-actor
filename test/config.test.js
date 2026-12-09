import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DATASET_NAMES, LIMITS, parseInput, RECALL_CLASSES } from '../src/input.js';
import { CHARGE_EVENT_NAME } from '../src/pipeline.js';
import { normalizeRecord } from '../src/normalize.js';
import { RAW_510K } from './helpers.js';

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');
const json = async (path) => JSON.parse(await read(path));

test('input schema matches the validator', async () => {
    const { properties } = await json('.actor/input_schema.json');
    assert.deepEqual(properties.datasets.items.enum, [...DATASET_NAMES]);
    assert.deepEqual(properties.recallClasses.items.enum, [...RECALL_CLASSES]);
    assert.equal(properties.maxItems.maximum, LIMITS.maxItemsMax);
    assert.equal(properties.maxItems.default, LIMITS.maxItemsDefault);
    assert.equal(properties.maxConcurrency.maximum, LIMITS.maxConcurrencyMax);
    assert.equal(properties.searchQuery.maxLength, LIMITS.searchQueryLength);
});

test('dataset schema lists every output field and the three views', async () => {
    const schema = await json('.actor/dataset_schema.json');
    assert.deepEqual(Object.keys(schema.fields.properties).sort(), Object.keys(normalizeRecord('510k', RAW_510K)).sort());
    assert.deepEqual(Object.keys(schema.views), ['overview', 'clearances_510k', 'recalls_enforcement']);
});

test('deploy spec, README pricing and charge event agree', async () => {
    const spec = await json('docs/APIFY_DEPLOY_SPEC.json');
    const readme = await read('README.md');
    assert.deepEqual(Object.keys(spec.ppe_event), [CHARGE_EVENT_NAME]);
    const price = spec.ppe_event[CHARGE_EVENT_NAME].eventPriceUsd;
    assert.ok(readme.includes(`$${price} per record`));
    assert.ok(readme.includes(`$${(price * 1000).toFixed(2)} per 1,000 records`));
    assert.equal(spec.github_repo, 'velagridlabs/openfda-510k-recall-actor');
    assert.doesNotThrow(() => parseInput(spec.test_input));
    assert.match(spec.monetization_notes.join(), /apify-default-dataset-item/);
});
