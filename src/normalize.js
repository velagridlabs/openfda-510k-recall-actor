/**
 * One output shape for all three endpoints.
 *
 * `openfda` blocks are NOT copied wholesale: in device records they describe the whole product
 * code (hundreds of unrelated k-numbers and registrations), not this record.
 */
import { createHash } from 'node:crypto';
import { DATASET_CONFIG } from './queries.js';

const MAX_TEXT = 20_000;

export function text(value) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed || trimmed === 'N/A') return null;
    return trimmed.length > MAX_TEXT ? `${trimmed.slice(0, MAX_TEXT)}…` : trimmed;
}

/** Accepts YYYY-MM-DD (510k, recall) and YYYYMMDD (enforcement). */
export function isoDate(value) {
    if (typeof value !== 'string') return null;
    const match = /^(\d{4})-?(\d{2})-?(\d{2})$/.exec(value.trim());
    return match ? `${match[1]}-${match[2]}-${match[3]}` : null;
}

/** Some legacy recall rows carry product codes padded with dashes, e.g. "IZL--". */
export function productCode(value) {
    const code = text(value)?.toUpperCase().replace(/-+$/, '');
    return code || null;
}

const list = (value) => (Array.isArray(value) ? value.map(text).filter(Boolean) : []);

function hashId(raw) {
    const basis = [raw.recalling_firm, raw.applicant, raw.product_description, raw.device_name, raw.code_info]
        .map((v) => v ?? '').join('|');
    return createHash('sha256').update(basis).digest('hex').slice(0, 12);
}

export function recordIdFor(dataset, raw) {
    if (dataset === '510k') return text(raw.k_number) ?? `unnumbered-${hashId(raw)}`;
    if (dataset === 'recall') {
        return text(raw.product_res_number)
            ?? (text(raw.cfres_id) ? `cfres-${text(raw.cfres_id)}` : `event-${text(raw.res_event_number)}-${hashId(raw)}`);
    }
    return text(raw.recall_number) ?? `event-${text(raw.event_id)}-${hashId(raw)}`;
}

function address(raw, countryField) {
    return {
        address: [text(raw.address_1), text(raw.address_2)].filter(Boolean).join(', ') || null,
        city: text(raw.city),
        state: text(raw.state),
        postalCode: text(raw.postal_code) ?? text(raw.zip_code),
        country: text(raw[countryField]),
    };
}

function classification(raw) {
    const openfda = raw.openfda ?? {};
    return {
        deviceClass: text(openfda.device_class),
        regulationNumber: text(openfda.regulation_number),
        genericDeviceName: text(openfda.device_name),
    };
}

const MAPPERS = {
    '510k': (raw) => ({
        companyName: text(raw.applicant),
        deviceOrProduct: text(raw.device_name),
        productCode: productCode(raw.product_code),
        kNumbers: list([raw.k_number]),
        recallClass: null,
        status: text(raw.decision_description),
        eventDate: isoDate(raw.decision_date),
        decisionOrReason: text(raw.decision_description),
        advisoryCommittee: text(raw.advisory_committee_description),
        details: {
            decisionCode: text(raw.decision_code),
            clearanceType: text(raw.clearance_type),
            dateReceived: isoDate(raw.date_received),
            statementOrSummary: text(raw.statement_or_summary),
            advisoryCommitteeCode: text(raw.advisory_committee),
            reviewAdvisoryCommittee: text(raw.review_advisory_committee),
            thirdPartyReview: text(raw.third_party_flag),
            expeditedReview: text(raw.expedited_review_flag),
            contact: text(raw.contact),
            ...address(raw, 'country_code'),
            ...classification(raw),
        },
    }),
    recall: (raw) => ({
        companyName: text(raw.recalling_firm),
        deviceOrProduct: text(raw.product_description),
        productCode: productCode(raw.product_code),
        kNumbers: list(raw.k_numbers),
        recallClass: null,
        status: text(raw.recall_status),
        eventDate: isoDate(raw.event_date_initiated),
        decisionOrReason: text(raw.reason_for_recall),
        advisoryCommittee: text(raw.openfda?.medical_specialty_description),
        details: {
            recallEventNumber: text(raw.res_event_number),
            cfresId: text(raw.cfres_id),
            datePosted: isoDate(raw.event_date_posted),
            dateTerminated: isoDate(raw.event_date_terminated),
            rootCause: text(raw.root_cause_description),
            action: text(raw.action),
            productQuantity: text(raw.product_quantity),
            codeInfo: text(raw.code_info),
            distributionPattern: text(raw.distribution_pattern),
            pmaNumbers: list(raw.pma_numbers),
            firmFeiNumber: text(raw.firm_fei_number),
            additionalInfoContact: text(raw.additional_info_contact),
            ...address(raw, 'country'),
            ...classification(raw),
        },
    }),
    enforcement: (raw) => ({
        companyName: text(raw.recalling_firm),
        deviceOrProduct: text(raw.product_description),
        productCode: null,
        kNumbers: [],
        recallClass: text(raw.classification),
        status: text(raw.status),
        eventDate: isoDate(raw.recall_initiation_date),
        decisionOrReason: text(raw.reason_for_recall),
        advisoryCommittee: null,
        details: {
            recallEventNumber: text(raw.event_id),
            reportDate: isoDate(raw.report_date),
            centerClassificationDate: isoDate(raw.center_classification_date),
            dateTerminated: isoDate(raw.termination_date),
            voluntaryMandated: text(raw.voluntary_mandated),
            initialFirmNotification: text(raw.initial_firm_notification),
            productType: text(raw.product_type),
            productQuantity: text(raw.product_quantity),
            codeInfo: text(raw.code_info),
            moreCodeInfo: text(raw.more_code_info),
            distributionPattern: text(raw.distribution_pattern),
            ...address(raw, 'country'),
        },
    }),
};

export function normalizeRecord(dataset, raw, { fetchedAt = new Date().toISOString() } = {}) {
    const mapped = MAPPERS[dataset](raw);
    const { details, ...fields } = mapped;
    return {
        recordType: dataset,
        recordId: recordIdFor(dataset, raw),
        ...fields,
        sourceEndpoint: `https://api.fda.gov${DATASET_CONFIG[dataset].path}`,
        fetchedAt,
        // Set by delta mode to "new" or "updated"; a full (non-delta) run delivers snapshots.
        changeType: 'snapshot',
        changedFields: [],
        details,
    };
}

export const dedupeKey = (record) => `${record.recordType}:${record.recordId}`;
