import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

/** Runs the real entry point with local Apify storage and local pay-per-event emulation. */
async function runActor(input, { mode = 'ok', env = {}, dir: sharedDir = null } = {}) {
    const dir = sharedDir ?? await mkdtemp(path.join(tmpdir(), 'openfda-e2e-'));
    const kv = path.join(dir, 'key_value_stores', 'default');
    await mkdir(kv, { recursive: true });
    await writeFile(path.join(kv, 'INPUT.json'), JSON.stringify(input));
    const run = spawnSync(process.execPath, [
        '--import', pathToFileURL(path.join(here, 'fixtures-fetch.js')).href, path.join(here, '..', 'src', 'main.js'),
    ], {
        encoding: 'utf8',
        timeout: 60_000,
        env: {
            PATH: process.env.PATH,
            CRAWLEE_STORAGE_DIR: dir,
            ACTOR_TEST_PAY_PER_EVENT: 'true',
            ACTOR_USE_CHARGING_LOG_DATASET: 'true',
            E2E_MODE: mode,
            ...env,
        },
    });
    const readAll = async (name) => {
        const folder = path.join(dir, 'datasets', name);
        const files = await readdir(folder).catch(() => []);
        return Promise.all(files.filter((f) => !f.startsWith('__')).map(async (f) => JSON.parse(await readFile(path.join(folder, f)))));
    };
    const readKey = (key) => readFile(path.join(kv, `${key}.json`), 'utf8').then(JSON.parse, () => null);
    const result = {
        code: run.status,
        log: `${run.stdout}${run.stderr}`,
        items: await readAll('default'),
        charged: (await readAll('charging_log')).reduce((sum, c) => sum + c.chargedCount, 0),
        output: await readKey('OUTPUT'),
        state: await readKey('RUN_STATE'),
        rollups: await readKey('MANUFACTURER_ROLLUPS'),
    };
    if (!sharedDir) await rm(dir, { recursive: true, force: true });
    return result;
}

const input = { datasets: ['510k'], maxItems: 1000 };

test('end to end: delivers, charges once per record and writes OUTPUT and RUN_STATE', async () => {
    const run = await runActor({ ...input, maxItems: 30 });
    assert.equal(run.code, 0, run.log);
    assert.equal(run.items.length, 30);
    assert.equal(run.charged, 30);
    assert.equal(run.output.charged, 30);
    assert.equal(run.state.counters.pushed, 30);
});

test('end to end: maximum total charge stops the run cleanly', async () => {
    const run = await runActor(input, { env: { ACTOR_MAX_TOTAL_CHARGE_USD: '5' } });
    assert.equal(run.code, 0, run.log);
    assert.equal(run.items.length, 5);
    assert.equal(run.charged, 5);
    assert.ok(run.output.chargeLimitReached);
});

test('end to end: zero matches succeed unbilled', async () => {
    const run = await runActor(input, { mode: 'empty' });
    assert.equal(run.code, 0, run.log);
    assert.equal(run.items.length + run.charged, 0);
});

test('end to end: upstream failure fails the run unbilled', async () => {
    const run = await runActor(input, { mode: 'down' });
    assert.notEqual(run.code, 0);
    assert.equal(run.items.length + run.charged, 0);
    assert.match(run.log, /No records were delivered or charged/);
});

test('end to end: invalid input fails before any request', async () => {
    const run = await runActor({ productCodes: ['nope'] });
    assert.notEqual(run.code, 0);
    assert.equal(run.items.length + run.charged, 0);
    assert.match(run.log, /Invalid product code/);
});

test('end to end: a migrating event saves state and the run resumes as a new segment', async () => {
    const run = await runActor(input, { mode: 'migrating' });
    assert.equal(run.code, 0, run.log);
    assert.equal(run.items.length, 1000);
    assert.equal(new Set(run.items.map((i) => i.recordId)).size, 1000);
    assert.equal(run.charged, 1000);
    assert.equal(run.output.charged, 1000);
    assert.equal(run.output.status, 'succeeded');
    assert.equal(run.output.runSegments, 2);
    assert.equal(run.state.pending, null);
});

test('end to end: an aborting event stops billing and keeps progress', async () => {
    const run = await runActor(input, { mode: 'aborting' });
    assert.equal(run.code, 0, run.log);
    assert.ok(run.items.length > 0 && run.items.length < 1000, String(run.items.length));
    assert.equal(run.charged, run.items.length);
    assert.equal(run.state.counters.pushed, run.items.length);
    assert.equal(run.state.pending, null);
    // The aborting handler drains the batch in flight and writes RUN_STATE and OUTPUT before exit.
    assert.equal(run.output.status, 'aborted');
    assert.equal(run.output.charged, run.items.length);
    assert.equal(run.output.pushed, run.items.length);
});

test('end to end: a charge that throws after debiting keeps the delivered records and fails cleanly', async () => {
    const run = await runActor({ ...input, maxItems: 300 }, { mode: 'chargefail' });
    assert.notEqual(run.code, 0);
    assert.equal(run.items.length, 100);
    assert.equal(run.charged, 100);
    assert.equal(run.output.charged, 100);
    assert.equal(run.output.pushed, 100);
    assert.match(run.output.chargeError, /charge response lost/);
    assert.equal(run.state.counters.pushed, 100);
    assert.match(run.log, /Billing failed after 100 records were delivered/);
});

test('end to end: transient dataset write errors are retried and billed once', async () => {
    const run = await runActor({ ...input, maxItems: 30 }, { mode: 'flakypush' });
    assert.equal(run.code, 0, run.log);
    assert.equal(run.items.length, 30);
    assert.equal(run.charged, 30);
    assert.equal(run.output.charged, 30);
    assert.match(run.log, /attempt 1\/3/);
});

test('end to end: exhausted dataset writes fail the run unbilled', async () => {
    const run = await runActor({ ...input, maxItems: 30 }, { mode: 'pushdown' });
    assert.notEqual(run.code, 0);
    assert.equal(run.items.length + run.charged, 0);
});

test('end to end: delta mode across two runs uses a named store; the second run is $0', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'openfda-e2e-delta-'));
    try {
        const deltaInput = { ...input, maxItems: 40, deltaMode: true, stateStoreName: 'e2e-delta-state' };
        const first = await runActor(deltaInput, { dir });
        assert.equal(first.code, 0, first.log);
        assert.equal(first.items.length, 40);
        assert.ok(first.items.every((i) => i.changeType === 'new'));
        assert.equal(first.charged, 40);
        assert.equal(first.output.delta.newCount, 40);
        assert.equal(first.output.delta.trackedKeysTotal, 40);
        const shards = await readdir(path.join(dir, 'key_value_stores', 'e2e-delta-state'));
        assert.ok(shards.includes('MANIFEST.json'), shards.join());

        const second = await runActor(deltaInput, { dir });
        assert.equal(second.code, 0, second.log);
        assert.equal(second.items.length, 40, 'the next 40 matches are new to the store');
        assert.equal(second.output.deltaSkippedUnchanged, 40);
        assert.equal(second.charged, 40);
        assert.equal(second.output.delta.trackedKeysTotal, 80);
        assert.equal(second.rollups.manufacturers[0].displayName, 'Stub Co');
        assert.equal(second.rollups.manufacturers[0].clearance510kCount, 80);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('end to end: an invalid state store name fails before any request, unbilled', async () => {
    const run = await runActor({ ...input, deltaMode: true, stateStoreName: 'bad_name' });
    assert.notEqual(run.code, 0);
    assert.equal(run.items.length + run.charged, 0);
    assert.match(run.log, /stateStoreName/);
});
