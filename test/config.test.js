import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
    DATASET_NAMES, LIMITS, parseInput, RECALL_CLASSES, STATE_STORE_NAME_RE,
} from '../src/input.js';
import { DEFAULT_STATE_STORE_NAME } from '../src/delta.js';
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
    // T-030: delta mode is opt-in, rollups are on by default, and the store name pattern is the validator's.
    assert.equal(properties.deltaMode.type, 'boolean');
    assert.equal(properties.deltaMode.default, false);
    assert.equal(properties.includeManufacturerRollup.type, 'boolean');
    assert.equal(properties.includeManufacturerRollup.default, true);
    assert.equal(properties.stateStoreName.default, DEFAULT_STATE_STORE_NAME);
    assert.equal(properties.stateStoreName.pattern, STATE_STORE_NAME_RE.source);
    assert.equal(properties.stateStoreName.minLength, LIMITS.stateStoreNameMin);
    assert.equal(properties.stateStoreName.maxLength, LIMITS.stateStoreNameMax);
    assert.match(DEFAULT_STATE_STORE_NAME, STATE_STORE_NAME_RE);
    const defaults = parseInput({});
    assert.equal(defaults.deltaMode, false);
    assert.equal(defaults.includeManufacturerRollup, true);
});

test('dataset schema lists every output field and the MCP-ready views', async () => {
    const schema = await json('.actor/dataset_schema.json');
    assert.deepEqual(Object.keys(schema.fields.properties).sort(), Object.keys(normalizeRecord('510k', RAW_510K)).sort());
    assert.deepEqual(Object.keys(schema.views), ['overview', 'class_i_recalls', 'clearances_510k', 'recalls_enforcement', 'delta_changes']);
    assert.deepEqual(schema.fields.properties.changeType.enum, ['new', 'updated', 'snapshot']);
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
    assert.equal(parseInput(spec.test_input_delta).deltaMode, true);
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
    for (const name of ['applicantNamesText', '`overview`', '`class_i_recalls`', '`clearances_510k`', '`delta_changes`',
        '`deltaMode`', '`stateStoreName`', '`includeManufacturerRollup`', 'MANUFACTURER_ROLLUPS', '`changedFields`',
        'deltaSkippedUnchanged']) assert.ok(readme.includes(name), name);
    // Every ```json block in the README is valid JSON.
    for (const [, block] of readme.matchAll(/```json\n([\s\S]*?)```/g)) assert.doesNotThrow(() => JSON.parse(block));
});

test('no legacy owner or domain references and no synthetic billing event in shipped files', async () => {
    const files = ['README.md', 'package.json', '.actor/actor.json', '.actor/input_schema.json', '.actor/dataset_schema.json',
        '.actor/output_schema.json', 'docs/APIFY_DEPLOY_SPEC.json', 'src/main.js', 'src/pipeline.js', 'src/input.js',
        'src/delta.js', 'src/rollup.js'];
    for (const file of files) {
        const content = await read(file);
        // Built from fragments so a repo-wide grep for the legacy names stays at zero hits.
        assert.doesNotMatch(content, new RegExp(`${'kko'}rdik|${'deck'}me\\.io`, 'i'), file);
        if (!file.startsWith('docs/') && file !== 'README.md') assert.doesNotMatch(content, /apify-default-dataset-item/, file);
    }
});

test('positioning copy: no cheapening wrapper phrasing, delta and rollups lead in README and store metadata', async () => {
    const readme = await read('README.md');
    const spec = await json('docs/APIFY_DEPLOY_SPEC.json');
    const actor = await json('.actor/actor.json');
    const input = await read('.actor/input_schema.json');
    const banned = [/free (?:and )?(?:official )?open API/i, /reads? live from/i, /no browser/i, /no proxies/i,
        /(?:lightweight|thin|simple) wrapper/i];
    for (const [name, content] of [['README.md', readme], ['deploy spec', JSON.stringify(spec)], ['actor.json', JSON.stringify(actor)],
        ['input schema', input]]) {
        for (const re of banned) assert.doesNotMatch(content, re, `${name}: ${re}`);
    }
    const hero = readme.split('\n---')[0];
    assert.match(hero, /only (?:what|records that) changed since (?:the )?last run/i);
    assert.match(hero, /MANUFACTURER_ROLLUPS|risk-history rollup/i);
    for (const text of [spec.description, spec.seoDescription, actor.description]) {
        assert.match(text, /delta|changed/i, text);
        assert.match(text, /rollup/i, text);
        assert.ok(text.length <= (text === spec.seoDescription ? 160 : 300), `${text.length}: ${text}`);
    }
    assert.ok(spec.seoTitle.length <= 60, spec.seoTitle);
});
