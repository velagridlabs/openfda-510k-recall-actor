# openFDA 510(k) Clearances & Medical Device Recall Monitor

**Unified, zero-maintenance FDA medical device intelligence pipeline — 510(k) clearances, Class I–III recalls, and enforcement reports normalized for workflows and AI agents, by [VelaGrid Labs](https://velagridlabs.com).**

Connect in 30 seconds via scheduled runs, webhooks, REST API, n8n/Make, or MCP and export clean JSON, CSV, or Excel. Grounded directly in authoritative U.S. FDA regulatory registries for auditable compliance data with zero LLM hallucinations — without building or maintaining pagination, rate-limit backoff, or cross-dataset joins yourself.

- ✅ **Three FDA device registries, one normalized schema:** 510(k) clearances, device recalls, and enforcement reports share consistent top-level fields ready for BI, spreadsheets, and automations.
- ✅ **Zero-maintenance cross-dataset joins:** Recall severity (`Class I` / `II` / `III`) is automatically joined from FDA enforcement reports onto device recalls, with pagination, retries, and rate-limit handling managed for you.
- ✅ **Bulk watchlists at predictable per-record pricing:** Paste up to 50 competitor or supplier names in one run at $0.002/record; empty searches, invalid input, and upstream errors cost $0.
- ✅ **Workflow & AI-agent ready:** Pre-built dataset views (`overview`, `class_i_recalls`, `clearances_510k`), scheduled runs, webhooks, and one-line [MCP](#use-with-ai-agents-mcp) integration for Claude, Cursor, and autonomous agents.

**Links:** [Apify Store](https://apify.com/velagrid/openfda-510k-recall-actor) · [Source on GitHub](https://github.com/velagridlabs/openfda-510k-recall-actor) · [VelaGrid Labs](https://velagridlabs.com)

---

## Use cases

- **Regulatory affairs:** follow new 510(k) clearances in your product codes and look up predicate devices.
- **Quality and post-market surveillance:** watch recalls for your products, suppliers and competitors.
- **Competitive intelligence:** see what a company has had cleared or recalled.
- **Procurement and hospital risk teams:** pull Class I recalls with lot codes and firm instructions.
- **AI agents:** give an assistant an FDA device lookup tool through MCP.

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

### Dataset views

| View | Best for | Key columns |
| --- | --- | --- |
| `overview` | Everything at a glance | Type, ID, date, company, device, product code, recall class, status, decision or reason |
| `class_i_recalls` | High-severity recall monitoring (run with `recallClasses: ["Class I"]`) | Recall class first, reason, root cause, firm action, quantity, lot codes, distribution, report and classification dates |
| `clearances_510k` | 510(k) clearance tracking (run with `datasets: ["510k"]`) | K-number, decision and decision code, clearance type, received and decision dates, device class, regulation number, review panel |
| `recalls_enforcement` | Full recall column set | Recall class, status, reason, root cause, action, quantity, distribution |

Fetch a view directly: `https://api.apify.com/v2/datasets/<datasetId>/items?view=class_i_recalls`. The run summary (delivered and charged counts, failed or skipped datasets) is stored as `OUTPUT` in the run's key-value store.

---

## Read this before relying on the data

- **`recall` and `enforcement` are two FDA reports about the same recalls.** They share the Z-number. If you select both, you get, and pay for, one record from each.
- **Recall class arrives late.** The newest recalls (about the last one to two weeks) are often not yet in the enforcement report. They have `recallClass: null` and are left out when you filter by class.
- **Dates filter on when the recall started**, and FDA publishes recalls weeks or months afterwards. When monitoring on a schedule, use a window of several months and de-duplicate on `recordType` + `recordId` across runs. Each run bills the records it delivers, including ones an earlier run delivered.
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

The agent sees the input schema, so it can fill `applicantNamesText`, `recallClasses` and `maxItems` itself and read results through the `overview`, `class_i_recalls` or `clearances_510k` view.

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
