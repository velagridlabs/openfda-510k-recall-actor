/**
 * openFDA (Elasticsearch / Lucene) query building. See docs/OPENFDA_SCHEMAS.md.
 *
 * Injection safety: user text is reduced to a character allowlist that excludes `"` and `\`,
 * then always sent inside a quoted phrase. It can therefore never close the phrase, add a
 * field, boolean operator, wildcard or regular expression.
 */

/** Characters openFDA accepts inside a phrase (verified live; others return HTTP 400). */
const DISALLOWED_RE = /[^A-Za-z0-9 &.,'\-/()+]+/g;

export function sanitizeTerm(value) {
    return String(value)
        .slice(0, 200)
        .normalize('NFKD')
        .replace(/\p{M}+/gu, '')
        .replace(/[\u2018\u2019]/g, "'")
        .replace(/[\u2013\u2014]/g, '-')
        .replace(DISALLOWED_RE, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        // A term made only of punctuation tokenizes to nothing.
        .replace(/^[^A-Za-z0-9]+$/, '');
}

/** Quote one value. Throws rather than emit anything that could break out of the phrase. */
export function phrase(value) {
    const text = String(value);
    if (!text || /["\\]/.test(text)) throw new Error('Unsafe query term');
    return `"${text}"`;
}

/**
 * `field:("a" "b")` is openFDA's reliable OR. A chain of `field.exact:"a" OR field.exact:"b"`
 * silently returned only the last term in live tests, so it is never used.
 */
export function anyOf(field, values) {
    return values.length === 1
        ? `${field}:${phrase(values[0])}`
        : `${field}:(${values.map(phrase).join(' ')})`;
}

export function toOpenFdaDate(isoDate) {
    const compact = String(isoDate).replaceAll('-', '');
    if (!/^\d{8}$/.test(compact)) throw new Error('Unsafe date');
    return compact;
}

export const DATASET_CONFIG = Object.freeze({
    '510k': Object.freeze({
        path: '/device/510k.json',
        dateField: 'decision_date',
        applicants: 'applicant',
        productCodes: 'product_code',
        kNumbers: 'k_number',
        recallClasses: null,
        text: Object.freeze(['device_name']),
    }),
    recall: Object.freeze({
        path: '/device/recall.json',
        dateField: 'event_date_initiated',
        applicants: 'recalling_firm',
        productCodes: 'product_code',
        kNumbers: 'k_numbers',
        // The recall endpoint has no class field; it is joined from enforcement and filtered here.
        recallClasses: 'join',
        text: Object.freeze(['product_description', 'reason_for_recall']),
    }),
    enforcement: Object.freeze({
        path: '/device/enforcement.json',
        dateField: 'recall_initiation_date',
        applicants: 'recalling_firm',
        productCodes: null,
        kNumbers: null,
        recallClasses: 'classification.exact',
        text: Object.freeze(['product_description', 'reason_for_recall']),
    }),
});

const FILTERS = ['productCodes', 'kNumbers', 'recallClasses'];

/** Split the selected datasets into those that can honor every filter and those that cannot. */
export function planDatasets(input) {
    const active = [];
    const skipped = [];
    for (const dataset of input.datasets) {
        const config = DATASET_CONFIG[dataset];
        const unsupported = FILTERS.filter((name) => input[name].length && !config[name]);
        if (unsupported.length) {
            skipped.push({
                dataset,
                reason: `The ${dataset} endpoint has no field for: ${unsupported.join(', ')}. `
                    + 'It was skipped so you are not billed for unfiltered records.',
            });
        } else active.push(dataset);
    }
    return { active, skipped };
}

export function buildSearch(dataset, input) {
    const config = DATASET_CONFIG[dataset];
    const clauses = [];
    if (input.applicants.length) clauses.push(anyOf(config.applicants, input.applicants));
    if (input.productCodes.length) clauses.push(anyOf(config.productCodes, input.productCodes));
    if (input.kNumbers.length) clauses.push(anyOf(config.kNumbers, input.kNumbers));
    if (input.recallClasses.length && config.recallClasses !== 'join') {
        clauses.push(anyOf(config.recallClasses, input.recallClasses));
    }
    if (input.dateFrom || input.dateTo) {
        const from = toOpenFdaDate(input.dateFrom ?? '1900-01-01');
        const to = toOpenFdaDate(input.dateTo ?? '2999-12-31');
        clauses.push(`${config.dateField}:[${from} TO ${to}]`);
    }
    if (input.searchQuery) {
        const matches = config.text.map((field) => `${field}:${phrase(input.searchQuery)}`);
        clauses.push(matches.length === 1 ? matches[0] : `(${matches.join(' OR ')})`);
    }
    return clauses.length ? clauses.join(' AND ') : null;
}

/** Newest first. */
export function sortFor(dataset) {
    return `${DATASET_CONFIG[dataset].dateField}:desc`;
}

/** Recall numbers come from upstream data; only plain identifiers go back into a query. */
export function isSafeRecallNumber(value) {
    return typeof value === 'string' && /^[A-Za-z0-9/-]{1,30}$/.test(value);
}

export function buildClassLookupSearch(recallNumbers) {
    return anyOf('recall_number', recallNumbers);
}
