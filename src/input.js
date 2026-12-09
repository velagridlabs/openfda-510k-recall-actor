/**
 * Strict input validation. Anything that would silently widen a query (and therefore bill for
 * records the user did not ask for) is rejected instead of ignored.
 */
import { sanitizeTerm } from './queries.js';

export const DATASET_NAMES = Object.freeze(['510k', 'recall', 'enforcement']);
export const RECALL_CLASSES = Object.freeze(['Class I', 'Class II', 'Class III']);
export const DEFAULT_DATASETS = Object.freeze(['510k', 'recall']);

export const LIMITS = Object.freeze({
    applicants: 50,
    productCodes: 100,
    kNumbers: 200,
    applicantLength: 120,
    searchQueryLength: 100,
    maxItemsDefault: 100,
    maxItemsMax: 25_000,
    maxConcurrencyDefault: 2,
    maxConcurrencyMax: 5,
});

const PRODUCT_CODE_RE = /^[A-Za-z0-9]{3}$/;
const K_NUMBER_RE = /^(?:K|BK|DEN)\d{6}$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export class InputError extends Error {
    constructor(message) {
        super(message);
        this.name = 'InputError';
    }
}

/** Short, single-line echo of a user value for error messages. */
const quote = (value) => JSON.stringify(String(value).slice(0, 40));

/** A list of non-blank strings. Returns [] when the field is absent or an empty array. */
function stringList(raw, name, { max, maxLength }) {
    const value = raw[name];
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw new InputError(`"${name}" must be an array of strings.`);
    if (value.length > max) throw new InputError(`"${name}" accepts at most ${max} values.`);
    const out = [];
    for (const entry of value) {
        if (typeof entry !== 'string') throw new InputError(`"${name}" must contain only strings.`);
        if (entry.length > maxLength) throw new InputError(`"${name}" values must be at most ${maxLength} characters.`);
        const trimmed = entry.trim();
        if (trimmed) out.push(trimmed);
    }
    if (value.length && !out.length) {
        throw new InputError(`"${name}" contains only blank values. Remove the field to run without this filter.`);
    }
    return out;
}

function boundedInteger(raw, name, fallback, max) {
    const value = raw[name];
    if (value === undefined || value === null) return fallback;
    if (!Number.isInteger(value) || value < 1 || value > max) {
        throw new InputError(`"${name}" must be an integer from 1 to ${max}.`);
    }
    return value;
}

function parseDate(raw, name) {
    const value = raw[name];
    if (value === undefined || value === null || value === '') return null;
    const match = typeof value === 'string' && value.length <= 20 ? DATE_RE.exec(value.trim()) : null;
    if (!match) throw new InputError(`"${name}" must be a date in YYYY-MM-DD format.`);
    const [text, year, month, day] = match;
    const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
    if (Number(year) < 1900 || date.getUTCMonth() !== Number(month) - 1 || date.getUTCDate() !== Number(day)) {
        throw new InputError(`"${name}" is not a valid calendar date: ${quote(text)}.`);
    }
    return text;
}

function unique(values) {
    return [...new Set(values)];
}

export function parseInput(raw = {}) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new InputError('Input must be a JSON object.');
    }
    const notes = [];

    let datasets = unique(stringList(raw, 'datasets', { max: 10, maxLength: 20 }).map((v) => v.toLowerCase()));
    for (const name of datasets) {
        if (!DATASET_NAMES.includes(name)) {
            throw new InputError(`Unknown dataset ${quote(name)}. Use any of: ${DATASET_NAMES.join(', ')}.`);
        }
    }
    if (!datasets.length) datasets = [...DEFAULT_DATASETS];

    const clean = (value, name) => {
        const term = sanitizeTerm(value);
        if (!term) throw new InputError(`"${name}" value ${quote(value)} has no searchable letters or digits.`);
        if (term !== value.replace(/\s+/g, ' ')) notes.push(`${name}: ${quote(value)} is searched as ${quote(term)}.`);
        return term;
    };

    const applicants = unique(
        stringList(raw, 'applicants', { max: LIMITS.applicants, maxLength: LIMITS.applicantLength })
            .map((v) => clean(v, 'applicants')),
    );

    const productCodes = unique(
        stringList(raw, 'productCodes', { max: LIMITS.productCodes, maxLength: 10 }).map((v) => {
            if (!PRODUCT_CODE_RE.test(v)) {
                throw new InputError(`Invalid product code ${quote(v)}: expected 3 letters or digits, e.g. "FPA".`);
            }
            return v.toUpperCase();
        }),
    );

    const kNumbers = unique(
        stringList(raw, 'kNumbers', { max: LIMITS.kNumbers, maxLength: 20 }).map((v) => {
            const normalized = v.toUpperCase().replace(/[\s-]/g, '');
            if (!K_NUMBER_RE.test(normalized)) {
                throw new InputError(`Invalid 510(k) number ${quote(v)}: expected e.g. "K240001" or "DEN180001".`);
            }
            return normalized;
        }),
    );

    const recallClasses = unique(
        stringList(raw, 'recallClasses', { max: 10, maxLength: 20 }).map((v) => {
            const found = RECALL_CLASSES.find((c) => c.toLowerCase() === v.replace(/\s+/g, ' ').toLowerCase());
            if (!found) throw new InputError(`Invalid recall class ${quote(v)}. Use: ${RECALL_CLASSES.join(', ')}.`);
            return found;
        }),
    );

    const dateFrom = parseDate(raw, 'dateFrom');
    const dateTo = parseDate(raw, 'dateTo');
    if (dateFrom && dateTo && dateFrom > dateTo) throw new InputError('"dateFrom" must not be after "dateTo".');

    let searchQuery = null;
    if (raw.searchQuery !== undefined && raw.searchQuery !== null) {
        if (typeof raw.searchQuery !== 'string') throw new InputError('"searchQuery" must be a string.');
        if (raw.searchQuery.length > LIMITS.searchQueryLength) {
            throw new InputError(`"searchQuery" must be at most ${LIMITS.searchQueryLength} characters.`);
        }
        if (raw.searchQuery.trim()) searchQuery = clean(raw.searchQuery.trim(), 'searchQuery');
    }

    return {
        datasets,
        applicants,
        productCodes,
        kNumbers,
        recallClasses,
        dateFrom,
        dateTo,
        searchQuery,
        maxItems: boundedInteger(raw, 'maxItems', LIMITS.maxItemsDefault, LIMITS.maxItemsMax),
        maxConcurrency: boundedInteger(raw, 'maxConcurrency', LIMITS.maxConcurrencyDefault, LIMITS.maxConcurrencyMax),
        notes,
    };
}
