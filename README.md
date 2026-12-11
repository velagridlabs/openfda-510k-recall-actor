# openFDA 510(k) Clearances & Medical Device Recall Monitor

**Zero-maintenance FDA medical device regulatory monitoring — 510(k) clearances, Class I–III recalls and enforcement reports in one auditable schema, delivered as a stateful delta stream with manufacturer risk-history rollups, by [VelaGrid Labs](https://velagridlabs.com).**

Schedule it once and receive **only what changed since the last run**: new clearances, new recalls, and recalls whose status, class, termination date, reason or distribution changed — with the exact `changedFields`. Unchanged records cost $0. Every run also writes a per-manufacturer risk-history summary (`MANUFACTURER_ROLLUPS`). Every value comes from the U.S. FDA's official openFDA device registries, so each row is traceable to an authoritative federal record: audit-grade provenance and zero LLM hallucinations.

- ✅ **Stateful delta streams for compliance pipelines:** with `deltaMode`, a named state store remembers every record it delivered; later runs deliver and bill only `new` and `updated` records. Built for scheduled runs feeding n8n, Make, webhooks, BI tables and MCP agents — no diffing on your side.
- ✅ **Manufacturer risk-history rollups (no extra charge):** per manufacturer or applicant (names normalized, legal-form suffixes folded) — 510(k) count, recall counts by Class I/II/III, recall-to-clearance ratio, top root causes, latest clearance and recall dates, highest severity.
- ✅ **Three FDA device registries, one normalized schema:** 510(k) clearances, device recalls and enforcement reports share the same top-level fields; recall class is joined from enforcement reports onto device recalls.
- ✅ **Zero maintenance, exactly-once billing:** pagination, retries, rate-limit backoff and upstream schema upkeep are handled for you; each record is billed once even across crashes and resurrects, and empty or failed searches cost $0.
- ✅ **Workflow & AI-agent ready:** dataset views (`overview`, `delta_changes`, `class_i_recalls`, `clearances_510k`), bulk watchlists of up to 50 companies, and one-line [MCP](#use-with-ai-agents-mcp) integration for Claude, Cursor and autonomous agents.

**Links:** [Apify Store](https://apify.com/velagrid/openfda-510k-recall-actor) · [Source on GitHub](https://github.com/velagridlabs/openfda-510k-recall-actor) · [VelaGrid Labs](https://velagridlabs.com)

---

## Use cases

- **Regulatory affairs:** follow new 510(k) clearances in your product codes and look up predicate devices.
- **Quality and post-market surveillance:** watch recalls for your products, suppliers and competitors.
- **Competitive intelligence:** see what a company has had cleared or recalled.
- **Procurement and hospital risk teams:** pull Class I recalls with lot codes and firm instructions.
- **Scheduled compliance feeds:** a weekly `deltaMode` run that pushes only new and changed recalls into your ticketing, Slack or n8n workflow.
- **Supplier and vendor risk reviews:** compare manufacturers by recall-to-clearance ratio and highest recall class from `MANUFACTURER_ROLLUPS`.
- **AI agents:** give an assistant an FDA device lookup and change-monitoring tool through MCP.

---

## Input

Every field is optional. With no input you get the 100 newest 510(k) clearances and recalls.

```json
{
  "datasets": ["510k", "recall"],
  "applicants": ["Medtronic"],
  "dateFrom": "2024-01-01",
  "dateTo": "2024-12-31",
  "maxItems": 50
}
```

Class I recalls mentioning a phrase:

```json
{
  "datasets": ["recall", "enforcement"],
  "recallClasses": ["Class I"],
  "searchQuery": "infusion pump",
  "maxItems": 25
}
```

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `datasets` | `510k`, `recall`, `enforcement` | `["510k","recall"]` | openFDA endpoints to search. |
| `applicants` | string[] (≤50) | | Applicant or recalling firm names, whole words. |
| `applicantNamesText` | string (≤8,000 chars) | | Bulk paste of company names: one per line, or separated by `;` or `,`. Merged with `applicants` and de-duplicated ignoring case (≤50 names in total, ≤120 characters each). |
| `productCodes` | string[] (≤100) | | 3-character FDA product codes, e.g. `FPA`. |
| `kNumbers` | string[] (≤200) | | e.g. `K240001`, `DEN180001`. |
| `recallClasses` | `Class I`, `Class II`, `Class III` | | Recall severity. |
| `dateFrom`, `dateTo` | `YYYY-MM-DD` | | Inclusive window on `eventDate`. |
| `searchQuery` | string (≤100) | | Phrase in device name, product description or recall reason. |
| `maxItems` | integer 1–25000 | `100` | Records delivered, shared in turn between datasets. |
| `maxConcurrency` | integer 1–5 | `2` | Parallel requests. |
| `deltaMode` | boolean | `false` | Deliver and bill only records that are new to the state store or changed since they were last delivered. See [Delta mode](#delta-mode-only-what-changed-since-the-last-run). |
| `stateStoreName` | string (3–63) | `openfda-510k-recall-delta-state` | Named key-value store in your account that keeps delta state between runs. Letters, digits and hyphens; must start and end with a letter or digit. |
| `includeManufacturerRollup` | boolean | `true` | Write `MANUFACTURER_ROLLUPS` to the run's key-value store. No extra charge. |

Watch a whole list of companies by pasting it (spreadsheet columns paste as one name per line):

```json
{
  "datasets": ["510k", "recall"],
  "applicantNamesText": "Medtronic, Inc.\nAbbott\nBoston Scientific; Stryker",
  "dateFrom": "2025-01-01",
  "maxItems": 200
}
```

A comma followed by a legal form (`Inc.`, `LLC`, `Co., Ltd.`, `GmbH`, …) stays part of the name, so `Medtronic, Inc.` is one company. A legal form on its own, control characters and oversized lists are rejected before any request, at no charge.

Values inside one filter are OR'ed; different filters are AND'ed. Results are newest first. Search text is treated as plain words: operators and wildcards are not interpreted, and accents and unsupported symbols are removed.

### Which filters apply to which dataset

| Filter | `510k` | `recall` | `enforcement` |
| --- | --- | --- | --- |
| `applicants` / `applicantNamesText`, dates, `searchQuery` | ✅ | ✅ | ✅ |
| `productCodes`, `kNumbers` | ✅ | ✅ | skipped |
| `recallClasses` | skipped | ✅ | ✅ |

A selected dataset that cannot apply one of your filters is **skipped with a warning**, so you never pay for unfiltered records. If no selected dataset can apply them, the run fails without charge.

---

## Delta mode: only what changed since the last run

Turn on `deltaMode` and schedule the Actor (daily or weekly). The first run delivers every matching record as `"changeType": "new"`. Each later run compares what FDA publishes now with what it already delivered through the same `stateStoreName` and delivers only:

| `changeType` | When | Billed |
| --- | --- | --- |
| `new` | The record was never delivered through this state store. | yes |
| `updated` | A tracked field changed since it was last delivered; `changedFields` lists which. | yes |
| (skipped) | Nothing tracked changed. Counted in `OUTPUT.deltaSkippedUnchanged`. | **$0** |

Tracked fields:

| Record type | Tracked fields |
| --- | --- |
| `510k` | `status` (decision), `details.decisionCode`, `eventDate`, `companyName`, `deviceOrProduct`, `productCode` |
| `recall` | `status`, `recallClass`, `details.dateTerminated`, `decisionOrReason`, `details.distributionPattern`, `details.rootCause`, `details.productQuantity`, `details.action` |
| `enforcement` | `status`, `recallClass`, `details.dateTerminated`, `decisionOrReason`, `details.distributionPattern`, `details.productQuantity`, `details.voluntaryMandated`, `details.centerClassificationDate` |

A weekly Class I and II recall feed for a watchlist:

```json
{
  "datasets": ["recall", "enforcement"],
  "applicantNamesText": "Medtronic\nAbbott\nBoston Scientific",
  "recallClasses": ["Class I", "Class II"],
  "dateFrom": "2025-01-01",
  "maxItems": 1000,
  "deltaMode": true,
  "stateStoreName": "weekly-supplier-recalls"
}
```

An updated record, as delivered:

```json
{
  "recordType": "recall",
  "recordId": "Z-0528-2027",
  "status": "Terminated",
  "changeType": "updated",
  "changedFields": ["status", "details.dateTerminated"],
  "details": { "dateTerminated": "2026-12-10" }
}
```

- **One state store per pipeline.** A record delivered through a store is not delivered through it again unless it changes. Two different monitoring pipelines should use two names. Full (non-delta) runs never read or change a store.
- **Fit the date window to your schedule.** Delta runs still read every matching record (unchanged ones are free), and `maxItems` caps deliveries per run; records beyond it are delivered by the next run.
- **Crash-safe.** A record is marked as delivered in the state store only after it is in your dataset. A crashed, timed-out or resurrected run never marks an undelivered record as seen and never bills a record twice.
- **Readable state.** The store holds a `MANIFEST` and `FINGERPRINTS-00`…`FINGERPRINTS-15` records (short per-field hashes, no record contents). Delete the store to start over; an unreadable store fails the run before anything is delivered or charged.
- `OUTPUT.delta` reports `enabled`, `stateStoreName`, `newCount`, `updatedCount`, `skippedUnchangedCount` and `trackedKeysTotal`.

---

## Manufacturer risk-history rollups

Each run (with `includeManufacturerRollup`, on by default) writes `MANUFACTURER_ROLLUPS` to its key-value store, at no extra charge. It covers every record the run processed — delivered records and, in delta mode, unchanged records it skipped — so a `deltaMode` run that delivers nothing still returns the full picture. Company names are grouped by a normalized key (case, accents, punctuation and legal-form suffixes such as `Inc.`, `LLC`, `GmbH`, `Co., Ltd.` folded), while the most frequent spelling is kept for display. A recall present in both the `recall` and the `enforcement` dataset (same Z-number) counts once. Manufacturers are sorted by highest recall class, then recall count.

```json
{
  "manufacturerCount": 1,
  "unattributedRecords": 0,
  "manufacturers": [
    {
      "manufacturerKey": "MEDTRONIC",
      "displayName": "Medtronic, Inc.",
      "nameVariants": ["Medtronic, Inc.", "MEDTRONIC INC"],
      "clearance510kCount": 4,
      "recallCounts": { "total": 5, "classI": 1, "classII": 2, "classIII": 1, "unclassified": 1 },
      "recallToClearanceRatio": 1.25,
      "topRootCauses": [{ "cause": "Device Design", "count": 2 }, { "cause": "Process control", "count": 1 }],
      "latestClearanceDate": "2024-07-09",
      "latestEnforcementDate": "2025-06-30",
      "highestSeverityClass": "Class I"
    }
  ]
}
```

`recallToClearanceRatio` is `null` when the run processed no 510(k) clearance for that manufacturer (for example with `datasets: ["recall"]`). Counts describe the records the run processed, so set `datasets`, dates and `maxItems` to the history you want summarized.

Fetch it: `https://api.apify.com/v2/key-value-stores/<storeId>/records/MANUFACTURER_ROLLUPS`.

---

## Output

One record per clearance, recalled product or enforcement report, with the same top-level fields for all three. Example (long text shortened):

```json
{
  "recordType": "recall",
  "recordId": "Z-0528-2027",
  "companyName": "COMPACT MEDICAL INC.",
  "deviceOrProduct": "ButterflyBVM Single-Use Bag-Valve-Mask Resuscitator …",
  "productCode": "BTM",
  "kNumbers": ["K243861"],
  "recallClass": null,
  "status": "Open, Classified",
  "eventDate": "2026-09-26",
  "decisionOrReason": "A hole may develop in the bellows. …",
  "advisoryCommittee": "Anesthesiology",
  "sourceEndpoint": "https://api.fda.gov/device/recall.json",
  "fetchedAt": "2026-12-08T23:18:03.068Z",
  "details": {
    "recallEventNumber": "100205",
    "datePosted": "2026-12-02",
    "rootCause": "Process control",
    "productQuantity": "8448 total",
    "deviceClass": "2",
    "regulationNumber": "868.5915",
    "recallClassLookup": "not_listed"
  }
}
```

A Class I enforcement report and a 510(k) clearance (from live openFDA responses, trimmed):

```json
[
  {
    "recordType": "enforcement",
    "recordId": "Z-2372-2023",
    "companyName": "Covidien LP",
    "deviceOrProduct": "MAHURKAR 12 Fr High Pressure Triple Lumen Acute Dialysis Catheter …",
    "productCode": null,
    "kNumbers": [],
    "recallClass": "Class I",
    "status": "Ongoing",
    "eventDate": "2023-06-28",
    "decisionOrReason": "Catheter center lumen was found to have an occlusion.",
    "advisoryCommittee": null,
    "sourceEndpoint": "https://api.fda.gov/device/enforcement.json",
    "fetchedAt": "2026-12-08T23:18:03.512Z",
    "details": {
      "recallEventNumber": "92660",
      "reportDate": "2023-08-23",
      "centerClassificationDate": "2023-08-11",
      "productType": "Devices",
      "country": "United States"
    }
  },
  {
    "recordType": "510k",
    "recordId": "K991759",
    "companyName": "Maersk Medical A/S",
    "deviceOrProduct": "MAERSK MEDICAL CONTOUR INFUSION SET",
    "productCode": "FPA",
    "kNumbers": ["K991759"],
    "recallClass": null,
    "status": "Substantially Equivalent",
    "eventDate": "1999-06-25",
    "decisionOrReason": "Substantially Equivalent",
    "advisoryCommittee": "General Hospital",
    "sourceEndpoint": "https://api.fda.gov/device/510k.json",
    "fetchedAt": "2026-12-08T23:18:02.904Z",
    "details": {
      "decisionCode": "SESE",
      "clearanceType": "Traditional",
      "dateReceived": "1999-05-24",
      "deviceClass": "2",
      "regulationNumber": "880.5440",
      "city": "Sylmar",
      "state": "CA",
      "country": "US"
    }
  }
]
```

| Field | `510k` | `recall` | `enforcement` |
| --- | --- | --- | --- |
| `recordId` | K-number | Recall number (Z-…) | Recall number (Z-…) |
| `companyName` | Applicant | Recalling firm | Recalling firm |
| `status` | Decision | Recall status | Report status |
| `eventDate` | Decision date | Initiation date | Initiation date |
| `decisionOrReason` | Decision | Reason for recall | Reason for recall |
| `recallClass` | null | Joined from enforcement | Classification |
| `productCode`, `kNumbers` | yes | yes | not published by FDA |
| `changeType`, `changedFields` | `new` / `updated` in delta mode, `snapshot` otherwise | same | same |

### Dataset views

| View | Best for | Key columns |
| --- | --- | --- |
| `overview` | Everything at a glance | Type, ID, date, company, device, product code, recall class, status, decision or reason |
| `class_i_recalls` | High-severity recall monitoring (run with `recallClasses: ["Class I"]`) | Recall class first, reason, root cause, firm action, quantity, lot codes, distribution, report and classification dates |
| `clearances_510k` | 510(k) clearance tracking (run with `datasets: ["510k"]`) | K-number, decision and decision code, clearance type, received and decision dates, device class, regulation number, review panel |
| `recalls_enforcement` | Full recall column set | Recall class, status, reason, root cause, action, quantity, distribution |
| `delta_changes` | Scheduled `deltaMode` feeds | Change type and changed fields first, then type, ID, company, device, class, status, reason, termination date, distribution |

Fetch a view directly: `https://api.apify.com/v2/datasets/<datasetId>/items?view=class_i_recalls`. The run summary (delivered and charged counts, failed or skipped datasets, `delta` counts) is stored as `OUTPUT` and the manufacturer summary as `MANUFACTURER_ROLLUPS` in the run's key-value store.

---

## Read this before relying on the data

- **`recall` and `enforcement` are two FDA reports about the same recalls.** They share the Z-number. If you select both, you get, and pay for, one record from each.
- **Recall class arrives late.** The newest recalls (about the last one to two weeks) are often not yet in the enforcement report. They have `recallClass: null` and are left out when you filter by class.
- **Dates filter on when the recall started**, and FDA publishes recalls weeks or months afterwards. When monitoring on a schedule, use a window of several months and turn on `deltaMode`, so records an earlier run delivered are skipped for free unless they changed. Without `deltaMode`, each run bills every record it delivers, including ones an earlier run delivered.
- openFDA returns at most about 25,000 records per query. Split larger exports by date.
- openFDA data is unvalidated and updated roughly weekly. Do not use it to make medical care decisions.

---

## Pay-per-Event pricing

One event, nothing else. Apify's generic per-dataset-item charge is not used.

| Event / outcome | Price | Charged when |
| --- | --- | --- |
| `fda-record-delivered` | **$0.002 per record** ($2.00 per 1,000 records) | A record has been written to your dataset. |
| Search with zero matches | **$0** | Never. |
| Invalid input (bad product code, hostile text, …) | **$0** | Never: rejected before any request. |
| openFDA or network error | **$0** | Never. |
| Filtered-out or duplicate rows | **$0** | Never: they are not written. |
| Unchanged records in `deltaMode` | **$0** | Never: skipped and counted in `OUTPUT.deltaSkippedUnchanged`. |
| `MANUFACTURER_ROLLUPS` summary | **$0** | Never: included in every run. |

| Records | Cost |
| --- | --- |
| 100 | $0.20 |
| 1,000 | $2.00 |
| 10,000 | $20.00 |

- Set a **maximum total charge** on the run; the Actor stops cleanly when it is reached and never writes a record it cannot bill.
- Records are written **before** they are charged, so you are never billed for a record that is missing from your dataset. Short storage hiccups are retried (up to 3 attempts with short backoff); if a write still fails, that batch is not charged.
- Each charge carries an idempotency key, so a retried charge is never billed twice. If a charge call itself fails, the already delivered records are kept and the run stops cleanly.
- Within a run, each record is delivered and billed once, even across a crash, timeout, abort, migration or resurrect: progress (`RUN_STATE`) is saved before every write and right after every charge, not only on periodic checkpoints. A resurrected run continues where it stopped and never re-bills or re-writes a record.
- `OUTPUT` is kept up to date during the run and written on abort, migration and shortly before the run timeout. Its totals are cumulative across resurrects, `OUTPUT.status` says how the run ended (`succeeded`, `aborted`, `timeout`, `failed`), and `OUTPUT.charged` is the exact number of `fda-record-delivered` events.

---

## Use with AI agents (MCP)

Connect through the [Apify MCP server](https://mcp.apify.com) from Claude, Cursor or any MCP client. Copy and paste, then replace the token with yours from [Apify Console → Integrations](https://console.apify.com/settings/integrations):

```json
{
  "mcpServers": {
    "apify": {
      "url": "https://mcp.apify.com/?actors=velagrid/openfda-510k-recall-actor",
      "headers": { "Authorization": "Bearer YOUR_APIFY_API_TOKEN" }
    }
  }
}
```

Example prompts:

- *"List Class I infusion pump recalls started since January 2025 and summarize the reasons."*
- *"Which 510(k) clearances did Medtronic, Abbott and Stryker get in product code DXY this year?"*
- *"Check these 20 suppliers for any device recall in the last 90 days."*
- *"Run the weekly recall feed in delta mode and tell me only what changed since last week."*
- *"Which of these manufacturers has the highest recall-to-clearance ratio and any Class I recall?"*

The agent sees the input schema, so it can fill `applicantNamesText`, `recallClasses`, `deltaMode` and `maxItems` itself and read results through the `overview`, `delta_changes`, `class_i_recalls` or `clearances_510k` view.

---

## Local development

```bash
npm ci --omit=optional
npm test
npm start          # reads storage/key_value_stores/default/INPUT.json
```

`OPENFDA_API_KEY` (optional, [free](https://open.fda.gov/apis/authentication/)) raises the openFDA limit from 1,000 to 120,000 requests per day. Endpoint schemas and quirks are in `docs/OPENFDA_SCHEMAS.md`.

---

## Security and reliability

- Requests go only to `api.fda.gov` over HTTPS, with redirects refused, a 15-second timeout, a response size cap and jittered retries on 429/5xx.
- Search text is reduced to a character allowlist and always sent as a quoted phrase, so it cannot change the query.
- The API key is read from the environment, sent only as a header and never logged.

---

## Links

- Apify Store: https://apify.com/velagrid/openfda-510k-recall-actor
- Source code: https://github.com/velagridlabs/openfda-510k-recall-actor
- MCP endpoint: https://mcp.apify.com/?actors=velagrid/openfda-510k-recall-actor
- VelaGrid Labs: https://velagridlabs.com

Built and maintained by **[VelaGrid Labs](https://velagridlabs.com)**. Not affiliated with or endorsed by the U.S. Food and Drug Administration.
