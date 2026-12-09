/** Preloaded with --import in the end-to-end test: a stubbed openFDA plus platform events. */
import { Actor } from 'apify';

const mode = process.env.E2E_MODE;
let requests = 0;

globalThis.fetch = async (input) => {
    const url = new URL(input);
    if (url.hostname !== 'api.fda.gov') throw new Error(`unexpected host ${url.hostname}`);
    requests += 1;
    const json = (status, body) => new Response(JSON.stringify(body), { status });
    if (mode === 'empty') return json(404, { error: { code: 'NOT_FOUND' } });
    if (mode === 'down') return json(400, { error: { code: 'BAD_REQUEST' } });
    // The platform raises these while a run is in progress.
    if ((mode === 'migrating' || mode === 'aborting') && requests === 2) {
        Actor.config.getEventManager().emit(mode);
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const skip = Number(url.searchParams.get('skip'));
    const limit = Number(url.searchParams.get('limit'));
    const results = Array.from({ length: Math.min(limit, 1200 - skip) }, (_, i) => ({
        k_number: `K${String(skip + i).padStart(6, '0')}`,
        applicant: 'Stub Co',
        decision_date: '2024-01-01',
    }));
    return json(200, { meta: { results: { total: 1200 } }, results });
};
