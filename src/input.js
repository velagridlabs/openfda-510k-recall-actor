/**
 * Strict input validation. Anything that would silently widen a query (and therefore bill for
 * records the user did not ask for) is rejected instead of ignored.
 */
import { sanitizeTerm } from './queries.js';
import { DEFAULT_STATE_STORE_NAME } from './delta.js';

export const DATASET_NAMES = Object.freeze(['510k', 'recall', 'enforcement']);
export const RECALL_CLASSES = Object.freeze(['Class I', 'Class II', 'Class III']);
export const DEFAULT_DATASETS = Object.freeze(['510k', 'recall']);

export const LIMITS = Object.freeze({
    applicants: 50,
    productCodes: 100,
    kNumbers: 200,
    applicantLength: 120,
    applicantNamesTextLength: 8000,
    searchQueryLength: 100,
    maxItemsDefault: 100,
    maxItemsMax: 25_000,
    maxConcurrencyDefault: 2,
    maxConcurrencyMax: 5,
    stateStoreNameMin: 3,
    stateStoreNameMax: 63,
});

/** Apify storage names: letters, digits and hyphens, starting and ending with a letter or digit. */
export const STATE_STORE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9-]{1,61}[a-zA-Z0-9]$/;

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

function parseBoolean(raw, name, fallback) {
    const value = raw[name];
    if (value === undefined || value === null) return fallback;
    if (typeof value !== 'boolean') throw new InputError(`"${name}" must be true or false.`);
    return value;
}

/**
 * Name of the named key-value store that keeps delta fingerprints between runs. Strict, because it
 * becomes a storage name on the platform: anything else is rejected rather than rewritten.
 */
export function parseStateStoreName(value) {
    if (value === undefined || value === null || value === '') return DEFAULT_STATE_STORE_NAME;
    if (typeof value !== 'string') throw new InputError('"stateStoreName" must be a string.');
    const name = value.trim();
    if (!STATE_STORE_NAME_RE.test(name)) {
        throw new InputError(`"stateStoreName" ${quote(value)} must be ${LIMITS.stateStoreNameMin}-${LIMITS.stateStoreNameMax} `
            + 'characters of letters, digits and hyphens, starting and ending with a letter or digit.');
    }
    if (name.toLowerCase() === 'default') {
        throw new InputError('"stateStoreName" must not be "default": the run\'s default store does not survive between runs.');
    }
    return name;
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

/** Legal-form suffixes that follow a comma inside one company name ("Medtronic, Inc.", "Acme, Pty Ltd"). */
const SUFFIX_WORD = String.raw`(?:inc|incorporated|corp|corporation|co|company|llc|l\.l\.c|ltd|limited|lp|l\.p|llp|plc|gmbh|ag|kg|sa|s\.a|sas|spa|s\.p\.a|srl|s\.r\.l|bv|b\.v|nv|n\.v|ab|as|a\/s|oy|kk|k\.k|pty|pte|ulc|sl|s\.l)\.?`;
const COMPANY_SUFFIX_RE = new RegExp(`^${SUFFIX_WORD}(?:\\s+${SUFFIX_WORD})*$`, 'i');
/** C0/C1 control characters other than tab, CR and LF, plus bidi overrides and zero-width marks. */
const HOSTILE_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/;

/**
 * Bulk company names pasted as text: one per line, or separated by ";" or ",".
 * A comma followed by a legal-form suffix stays inside the name, so "Medtronic, Inc." is one
 * company, not "Medtronic" plus a match-everything "Inc.".
 */
export function splitApplicantNamesText(value) {
    if (value === undefined || value === null) return [];
    if (typeof value !== 'string') throw new InputError('"applicantNamesText" must be a string.');
    if (value.length > LIMITS.applicantNamesTextLength) {
        throw new InputError(`"applicantNamesText" must be at most ${LIMITS.applicantNamesTextLength} characters.`);
    }
    if (HOSTILE_CHARS_RE.test(value)) {
        throw new InputError('"applicantNamesText" contains control or invisible formatting characters.');
    }
    if (!value.trim()) return [];
    const names = [];
    for (const segment of value.split(/[\r\n;]+/)) {
        const parts = segment.split(',').map((part) => part.replace(/\s+/g, ' ').trim());
        for (const part of parts) {
            if (!part) continue;
            if (COMPANY_SUFFIX_RE.test(part)) {
                // On its own a suffix would match nearly every company and widen a billed query.
                if (!names.length || names.at(-1).segment !== segment) {
                    throw new InputError(`"applicantNamesText": ${quote(part)} is a legal-form suffix, not a company name.`);
                }
                names.at(-1).name += `, ${part}`;
            } else {
                names.push({ name: part, segment });
            }
        }
    }
    const out = names.map((n) => n.name);
    if (!out.length) {
        throw new InputError('"applicantNamesText" contains only separators. Remove it to run without this filter.');
    }
    if (out.length > LIMITS.applicants) {
        throw new InputError(`"applicantNamesText" accepts at most ${LIMITS.applicants} company names.`);
    }
    for (const name of out) {
        if (name.length > LIMITS.applicantLength) {
            throw new InputError(`"applicantNamesText" names must be at most ${LIMITS.applicantLength} characters: ${quote(name)}.`);
        }
    }
    return out;
}

/** Keep the first spelling of each value, comparing without regard to case. */
function uniqueIgnoreCase(values) {
    const seen = new Set();
    return values.filter((value) => {
        const key = value.toLowerCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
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

    // applicants[] and the bulk applicantNamesText are merged; together they share the 50-name cap.
    const applicants = uniqueIgnoreCase([
        ...stringList(raw, 'applicants', { max: LIMITS.applicants, maxLength: LIMITS.applicantLength })
            .map((v) => clean(v, 'applicants')),
        ...splitApplicantNamesText(raw.applicantNamesText).map((v) => clean(v, 'applicantNamesText')),
    ]);
    if (applicants.length > LIMITS.applicants) {
        throw new InputError(`"applicants" and "applicantNamesText" together accept at most ${LIMITS.applicants} `
            + `distinct company names (got ${applicants.length}).`);
    }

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
        deltaMode: parseBoolean(raw, 'deltaMode', false),
        stateStoreName: parseStateStoreName(raw.stateStoreName),
        includeManufacturerRollup: parseBoolean(raw, 'includeManufacturerRollup', true),
        notes,
    };
}
