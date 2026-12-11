import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { normalizeRecord } from '../src/normalize.js';
import { RAW_510K, RAW_ENFORCEMENT, RAW_RECALL } from './helpers.js';

const json = async (path) => JSON.parse(await readFile(new URL(`../${path}`, import.meta.url), 'utf8'));

const records = {
    '510k': normalizeRecord('510k', RAW_510K),
    recall: normalizeRecord('recall', RAW_RECALL),
    enforcement: normalizeRecord('enforcement', RAW_ENFORCEMENT),
};
const topFields = new Set(Object.keys(records['510k']));
const detailFields = new Set(Object.values(records).flatMap((r) => Object.keys(r.details)));

/** Every view column must be a real output field or a real flattened `details.*` field. */
function assertRealFields(view, name) {
    const { fields, flatten = [] } = view.transformation;
    for (const field of fields) {
        if (field.startsWith('details.')) {
            assert.ok(flatten.includes('details'), `${name}: ${field} needs details flattened`);
            assert.ok(detailFields.has(field.slice(8)), `${name}: unknown details field ${field}`);
        } else {
            assert.ok(topFields.has(field), `${name}: unknown field ${field}`);
        }
    }
    assert.deepEqual(Object.keys(view.display.properties).sort(), [...fields].sort(), `${name}: display labels match fields`);
    assert.equal(view.display.component, 'table');
    assert.ok(view.title && view.description, `${name}: title and description`);
    for (const [field, props] of Object.entries(view.display.properties)) assert.ok(props.label, `${name}: ${field} label`);
}

test('dataset views overview, class_i_recalls and clearances_510k exist and use only real fields', async () => {
    const { views } = await json('.actor/dataset_schema.json');
    for (const name of ['overview', 'class_i_recalls', 'clearances_510k', 'recalls_enforcement', 'delta_changes']) {
        assert.ok(views[name], `missing view ${name}`);
        assertRealFields(views[name], name);
    }
});

test('overview summarizes every record type with the shared columns', async () => {
    const { views } = await json('.actor/dataset_schema.json');
    const { fields } = views.overview.transformation;
    for (const field of ['recordType', 'recordId', 'eventDate', 'companyName', 'deviceOrProduct', 'productCode', 'recallClass', 'status', 'decisionOrReason']) {
        assert.ok(fields.includes(field), field);
    }
    assert.ok(!fields.includes('details'), 'overview stays flat');
});

test('class_i_recalls leads with severity and carries recall focus fields', async () => {
    const { views } = await json('.actor/dataset_schema.json');
    const { fields } = views.class_i_recalls.transformation;
    assert.equal(fields[0], 'recallClass');
    for (const field of ['decisionOrReason', 'details.rootCause', 'details.action', 'details.productQuantity', 'details.codeInfo',
        'details.distributionPattern', 'details.reportDate', 'details.centerClassificationDate']) {
        assert.ok(fields.includes(field), field);
    }
    assert.match(views.class_i_recalls.description, /Class I/);
});

test('clearances_510k carries decision and device classification fields', async () => {
    const { views } = await json('.actor/dataset_schema.json');
    const { fields } = views.clearances_510k.transformation;
    for (const field of ['recordId', 'eventDate', 'status', 'details.decisionCode', 'details.clearanceType', 'details.dateReceived',
        'details.deviceClass', 'details.regulationNumber', 'productCode', 'advisoryCommittee']) {
        assert.ok(fields.includes(field), field);
    }
});

test('output schema is registered in actor.json and exposes the views and KV OUTPUT', async () => {
    const actor = await json('.actor/actor.json');
    assert.equal(actor.output, './output_schema.json');
    assert.equal(actor.storages.dataset, './dataset_schema.json');
    assert.equal(actor.input, './input_schema.json');

    const output = await json('.actor/output_schema.json');
    assert.equal(output.actorOutputSchemaVersion, 1);
    const { views } = await json('.actor/dataset_schema.json');
    const templates = Object.values(output.properties).map((p) => p.template);
    for (const view of Object.keys(views)) {
        assert.ok(templates.includes(`{{links.apiDefaultDatasetUrl}}/items?view=${view}`), `output schema links view ${view}`);
    }
    assert.equal(output.properties.summary.template, '{{links.apiDefaultKeyValueStoreUrl}}/records/OUTPUT');
    assert.equal(output.properties.manufacturerRollups.template, '{{links.apiDefaultKeyValueStoreUrl}}/records/MANUFACTURER_ROLLUPS');
    for (const prop of Object.values(output.properties)) {
        assert.equal(prop.type, 'string');
        assert.ok(prop.title && prop.description);
    }
});

test('delta_changes leads with the change type and changed fields', async () => {
    const { views } = await json('.actor/dataset_schema.json');
    const { fields } = views.delta_changes.transformation;
    assert.deepEqual(fields.slice(0, 2), ['changeType', 'changedFields']);
    for (const field of ['recordType', 'recordId', 'status', 'recallClass', 'details.dateTerminated', 'details.distributionPattern']) {
        assert.ok(fields.includes(field), field);
    }
    assert.ok(views.overview.transformation.fields.includes('changeType'));
});
