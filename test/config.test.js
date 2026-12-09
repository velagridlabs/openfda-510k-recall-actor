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
    assert.equal(properties.applicantNamesText.type, 'string');
    assert.equal(properties.applicantNamesText.editor, 'textarea');
    assert.equal(properties.applicantNamesText.maxLength, LIMITS.applicantNamesTextLength);
    assert.equal(properties.applicantNamesText.default, undefined);
    assert.equal(properties.applicantNamesText.prefill, undefined);
});

test('dataset schema lists every output field and the MCP-ready views', async () => {
    const schema = await json('.actor/dataset_schema.json');
    assert.deepEqual(Object.keys(schema.fields.properties).sort(), Object.keys(normalizeRecord('510k', RAW_510K)).sort());
    assert.deepEqual(Object.keys(schema.views), ['overview', 'class_i_recalls', 'clearances_510k', 'recalls_enforcement']);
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

test('README carries pricing, MCP snippet, canonical links and the new input and views', async () => {
    const readme = await read('README.md');
    for (const link of [
        'https://apify.com/velagrid/openfda-510k-recall-actor',
        'https://github.com/velagridlabs/openfda-510k-recall-actor',
        'https://velagridlabs.com',
        '"url": "https://mcp.apify.com/?actors=velagrid/openfda-510k-recall-actor"',
    ]) assert.ok(readme.includes(link), link);
    assert.match(readme, /\| Search with zero matches \| \*\*\$0\*\*/);
    assert.match(readme, /openFDA or network error \| \*\*\$0\*\*/);
    for (const name of ['applicantNamesText', '`overview`', '`class_i_recalls`', '`clearances_510k`']) assert.ok(readme.includes(name), name);
    // Every ```json block in the README is valid JSON.
    for (const [, block] of readme.matchAll(/```json\n([\s\S]*?)```/g)) assert.doesNotThrow(() => JSON.parse(block));
});

test('no legacy owner or domain references and no synthetic billing event in shipped files', async () => {
    const files = ['README.md', 'package.json', '.actor/actor.json', '.actor/input_schema.json', '.actor/dataset_schema.json',
        '.actor/output_schema.json', 'docs/APIFY_DEPLOY_SPEC.json', 'src/main.js', 'src/pipeline.js', 'src/input.js'];
    for (const file of files) {
        const content = await read(file);
        // Built from fragments so a repo-wide grep for the legacy names stays at zero hits.
        assert.doesNotMatch(content, new RegExp(`${'kko'}rdik|${'deck'}me\\.io`, 'i'), file);
        if (!file.startsWith('docs/') && file !== 'README.md') assert.doesNotMatch(content, /apify-default-dataset-item/, file);
    }
});
