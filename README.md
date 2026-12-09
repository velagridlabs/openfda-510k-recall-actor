# openFDA 510(k) Clearances & Medical Device Recall Monitor

**Search FDA 510(k) clearances, medical device recalls and enforcement reports in one normalized format, by VelaGrid Labs.**

Filter by company, product code, 510(k) number, recall class, date or keyword and get clean JSON, CSV or Excel. Data is read live from the official [openFDA](https://open.fda.gov) device API. No browser, no proxies, no FDA login.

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
| `productCodes` | string[] (≤100) | | 3-character FDA product codes, e.g. `FPA`. |
| `kNumbers` | string[] (≤200) | | e.g. `K240001`, `DEN180001`. |
| `recallClasses` | `Class I`, `Class II`, `Class III` | | Recall severity. |
| `dateFrom`, `dateTo` | `YYYY-MM-DD` | | Inclusive window on `eventDate`. |
| `searchQuery` | string (≤100) | | Phrase in device name, product description or recall reason. |
| `maxItems` | integer 1–25000 | `100` | Records delivered, shared in turn between datasets. |
| `maxConcurrency` | integer 1–5 | `2` | Parallel requests. |

Values inside one filter are OR'ed; different filters are AND'ed. Results are newest first. Search text is treated as plain words: operators and wildcards are not interpreted, and accents and unsupported symbols are removed.

### Which filters apply to which dataset

| Filter | `510k` | `recall` | `enforcement` |
| --- | --- | --- | --- |
| `applicants`, dates, `searchQuery` | ✅ | ✅ | ✅ |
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

| Field | `510k` | `recall` | `enforcement` |
| --- | --- | --- | --- |
| `recordId` | K-number | Recall number (Z-…) | Recall number (Z-…) |
| `companyName` | Applicant | Recalling firm | Recalling firm |
| `status` | Decision | Recall status | Report status |
| `eventDate` | Decision date | Initiation date | Initiation date |
| `decisionOrReason` | Decision | Reason for recall | Reason for recall |
| `recallClass` | null | Joined from enforcement | Classification |
| `productCode`, `kNumbers` | yes | yes | not published by FDA |

The dataset has three views: **Overview**, **510(k) clearances** and **Recalls & enforcement**.

---

## Read this before relying on the data

- **`recall` and `enforcement` are two FDA reports about the same recalls.** They share the Z-number. If you select both, you get, and pay for, one record from each.
- **Recall class arrives late.** The newest recalls (about the last one to two weeks) are often not yet in the enforcement report. They have `recallClass: null` and are left out when you filter by class.
- **Dates filter on when the recall started**, and FDA publishes recalls weeks or months afterwards. When monitoring on a schedule, use a window of several months and de-duplicate on `recordType` + `recordId` across runs. Each run bills the records it delivers, including ones an earlier run delivered.
- openFDA returns at most about 25,000 records per query. Split larger exports by date.
- openFDA data is unvalidated and updated roughly weekly. Do not use it to make medical care decisions.

---

## Pay-per-Event pricing

| Event | Price | Charged when |
| --- | --- | --- |
| `fda-record-delivered` | **$0.002 per record** ($2.00 per 1,000 records) | A record is written to the dataset. |

- **$0 for searches with no matches, invalid input and failed requests.**
- Set a maximum total charge on the run; the Actor stops cleanly when it is reached.
- Within a run, each record is delivered and billed once, and progress is saved across platform migrations.

---

## Use with AI agents (MCP)

Connect through the [Apify MCP server](https://mcp.apify.com) from Claude, Cursor or any MCP client:

```json
{
  "mcpServers": {
    "apify": {
      "url": "https://mcp.apify.com/?actors=keratinous_molecule_o2d/openfda-510k-recall-actor",
      "headers": { "Authorization": "Bearer YOUR_APIFY_API_TOKEN" }
    }
  }
}
```

Example prompt: *"List Class I infusion pump recalls started since January 2025 and summarize the reasons."*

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

Built and maintained by **VelaGrid Labs**. Not affiliated with or endorsed by the U.S. Food and Drug Administration.
