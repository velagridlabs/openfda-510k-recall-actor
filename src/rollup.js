/**
 * Manufacturer / applicant risk-history rollups (default KV record `MANUFACTURER_ROLLUPS`).
 *
 * The accumulator lives in RUN_STATE (`state.rollup`) and is updated in the same commit that
 * advances the dataset cursors, so it survives a crash or resurrect exactly like the cursors do.
 * It is keyed by record ID (K-number, Z-number) rather than by count, so applying a record twice
 * (a resurrected segment re-reading a page) never double counts, and a recall present in both the
 * `recall` and `enforcement` datasets (same Z-number) is one recall.
 */

export const ROLLUP_KEY = 'MANUFACTURER_ROLLUPS';
export const TOP_ROOT_CAUSES = 5;
const MAX_NAME_VARIANTS = 5;

/** Legal-form and filler tokens that do not distinguish one company from another. */
const SUFFIX_TOKENS = new Set([
    'INC', 'INCORPORATED', 'CORP', 'CORPORATION', 'CO', 'COMPANY', 'COS', 'LLC', 'LC', 'LTD', 'LIMITED', 'LP', 'LLP',
    'PLC', 'GMBH', 'AG', 'KG', 'SA', 'SAS', 'SPA', 'SRL', 'BV', 'NV', 'AB', 'AS', 'OY', 'OYJ', 'KK', 'PTY', 'PTE',
    'ULC', 'SL', 'SE', 'SARL', 'AND',
]);
/** Multi-letter abbreviations written with dots or slashes ("S.p.A.", "A/S") collapse to one token first. */
const DOTTED_ABBREVIATION_RE = /\b(?:[A-Z][./]){1,3}[A-Z]\b\.?/g;

/** Canonical display form: trimmed and whitespace-collapsed, original case kept. */
export function displayName(name) {
    return typeof name === 'string' ? name.replace(/\s+/g, ' ').trim() : '';
}

/**
 * Grouping key for a company name: accents, case, punctuation and trailing/leading legal-form
 * noise folded away ("Medtronic, Inc." === "MEDTRONIC INC" === "Medtronic Incorporated").
 * Returns null when nothing distinctive remains.
 */
export function normalizeManufacturerName(name) {
    const display = displayName(name);
    if (!display) return null;
    const folded = display
        .normalize('NFKD')
        .replace(/[̀-ͯ]/g, '')
        .toUpperCase()
        .replace(DOTTED_ABBREVIATION_RE, (m) => m.replace(/[./]/g, ''))
        .replace(/&/g, ' AND ')
        .replace(/[^A-Z0-9]+/g, ' ')
        .trim();
    const tokens = folded.split(' ').filter(Boolean);
    const all = [...tokens];
    while (tokens.length > 1 && SUFFIX_TOKENS.has(tokens.at(-1))) tokens.pop();
    while (tokens.length > 1 && tokens[0] === 'THE') tokens.shift();
    const key = tokens.join(' ');
    // A name made only of suffix words ("The Company") keeps its folded form rather than vanishing.
    return key || all.join(' ') || null;
}

/** Root causes are grouped ignoring case and spacing; the first spelling seen is displayed. */
const causeKey = (cause) => displayName(cause).toLowerCase();

const CLASS_CODES = { 'Class I': '1', 'Class II': '2', 'Class III': '3' };
const CLASS_NAMES = { 1: 'Class I', 2: 'Class II', 3: 'Class III' };

export function initRollup(state) {
    state.rollup ??= {};
    state.rollup.entities ??= {};
    state.rollup.unattributed ??= {};
    return state.rollup;
}

const maxDate = (a, b) => (!a ? b ?? null : !b ? a : a > b ? a : b);

/**
 * Apply one processed record. Idempotent per record ID.
 * @param {any} rollup  `state.rollup`
 * @param {any} record  normalized record
 */
export function addToRollup(rollup, record) {
    const key = normalizeManufacturerName(record.companyName);
    if (!key) {
        rollup.unattributed[`${record.recordType}:${record.recordId}`] = 1;
        return;
    }
    const entity = (rollup.entities[key] ??= { n: {}, c: {}, r: {} });
    const name = displayName(record.companyName);
    if (Object.hasOwn(entity.n, name) || Object.keys(entity.n).length < MAX_NAME_VARIANTS) {
        entity.n[name] = (entity.n[name] ?? 0) + 1;
    }
    if (record.recordType === '510k') {
        entity.c[record.recordId] = record.eventDate ?? '';
        return;
    }
    // recall + enforcement: one entry per Z-number, merged across both reports.
    const [cls, cause, date] = entity.r[record.recordId] ?? ['', '', ''];
    const nextClass = CLASS_CODES[record.recallClass] ?? '';
    const nextCause = displayName(record.details?.rootCause ?? '');
    entity.r[record.recordId] = [
        cls && nextClass ? String(Math.min(Number(cls), Number(nextClass))) : cls || nextClass,
        cause || nextCause,
        maxDate(date || null, record.eventDate ?? null) ?? '',
    ];
}

/** Severity first (Class I before II before III), then recall volume, then name. */
function compareRisk(a, b) {
    const rank = (m) => (m.highestSeverityClass ? Number(CLASS_CODES[m.highestSeverityClass]) : 9);
    return rank(a) - rank(b)
        || b.recallCounts.total - a.recallCounts.total
        || b.clearance510kCount - a.clearance510kCount
        || (a.manufacturerKey < b.manufacturerKey ? -1 : a.manufacturerKey > b.manufacturerKey ? 1 : 0);
}

function summarizeEntity(manufacturerKey, entity) {
    const variants = Object.entries(entity.n).sort(([a, x], [b, y]) => y - x || (a < b ? -1 : a > b ? 1 : 0));
    const clearanceDates = Object.values(entity.c).filter(Boolean);
    const recalls = Object.values(entity.r);
    const recallCounts = { total: recalls.length, classI: 0, classII: 0, classIII: 0, unclassified: 0 };
    const causes = new Map();
    let latestEnforcementDate = null;
    for (const [cls, cause, date] of recalls) {
        if (cls === '1') recallCounts.classI += 1;
        else if (cls === '2') recallCounts.classII += 1;
        else if (cls === '3') recallCounts.classIII += 1;
        else recallCounts.unclassified += 1;
        if (cause) {
            const k = causeKey(cause);
            const entry = causes.get(k) ?? { cause, count: 0 };
            entry.count += 1;
            causes.set(k, entry);
        }
        latestEnforcementDate = maxDate(latestEnforcementDate, date || null);
    }
    const clearance510kCount = Object.keys(entity.c).length;
    const highest = ['1', '2', '3'].find((code) => recalls.some(([cls]) => cls === code));
    return {
        manufacturerKey,
        displayName: variants[0]?.[0] ?? manufacturerKey,
        nameVariants: variants.map(([name]) => name),
        clearance510kCount,
        recallCounts,
        recallToClearanceRatio: clearance510kCount === 0
            ? null
            : Math.round((recallCounts.total / clearance510kCount) * 10_000) / 10_000,
        topRootCauses: [...causes.values()]
            .sort((a, b) => b.count - a.count || (a.cause < b.cause ? -1 : a.cause > b.cause ? 1 : 0))
            .slice(0, TOP_ROOT_CAUSES),
        latestClearanceDate: clearanceDates.reduce((acc, d) => maxDate(acc, d), null),
        latestEnforcementDate,
        highestSeverityClass: highest ? CLASS_NAMES[highest] : null,
    };
}

/** The JSON document stored under MANUFACTURER_ROLLUPS. */
export function buildRollupReport(rollup, { datasets = [], deltaMode = false, now = Date.now, status = 'succeeded' } = {}) {
    const manufacturers = Object.entries(rollup?.entities ?? {})
        .map(([key, entity]) => summarizeEntity(key, entity))
        .sort(compareRisk);
    const totals = manufacturers.reduce((acc, m) => {
        acc.clearances510k += m.clearance510kCount;
        acc.recalls += m.recallCounts.total;
        acc.classIRecalls += m.recallCounts.classI;
        return acc;
    }, { clearances510k: 0, recalls: 0, classIRecalls: 0 });
    return {
        actor: 'openfda-510k-recall-actor',
        vendor: 'VelaGrid Labs',
        description: 'Per-manufacturer 510(k) clearance and recall risk history across every record this run processed '
            + '(delivered records plus, in delta mode, unchanged records skipped at no charge). Recalls are counted once '
            + 'per recall number even when both the recall and the enforcement report were processed.',
        status,
        datasets,
        deltaMode,
        manufacturerCount: manufacturers.length,
        unattributedRecords: Object.keys(rollup?.unattributed ?? {}).length,
        totals,
        generatedAt: new Date(now()).toISOString(),
        manufacturers,
    };
}
