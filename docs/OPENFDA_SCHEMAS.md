# openFDA device endpoints: verified behavior

Verified against live `https://api.fda.gov` on **2026-12-09**. Everything below was observed, except where marked *(documented)*, which comes from [open.fda.gov](https://open.fda.gov/apis/).

| Endpoint | Records | `meta.last_updated` |
| --- | --- | --- |
| `/device/510k.json` | 176,902 | 2026-11-30 |
| `/device/recall.json` | 59,937 | 2026-12-05 |
| `/device/enforcement.json` | 40,740 | 2026-12-02 |

Response envelope: `{ meta: { disclaimer, terms, license, last_updated, results: { skip, limit, total } }, results: [...] }`.

## `/device/510k.json`

All fields are strings (empty string when blank) except `openfda` (object).

`k_number`, `applicant`, `contact`, `address_1`, `address_2`, `city`, `state`, `zip_code`, `postal_code`, `country_code`, `device_name`, `product_code`, `clearance_type`, `decision_code`, `decision_description`, `decision_date`, `date_received`, `advisory_committee`, `advisory_committee_description`, `review_advisory_committee`, `expedited_review_flag`, `third_party_flag`, `statement_or_summary`, `openfda`

- Dates are returned as **`YYYY-MM-DD`**.
- `k_number` is `K` + 6 digits, or `DEN` + 6 digits for De Novo (495 `DEN*` rows). No `BK*` rows were found.
- `product_code` search is **case-sensitive**: `"FPA"` matches 1,178 rows, `"fpa"` returns 404.

## `/device/recall.json`

`cfres_id`, `product_res_number`, `res_event_number`, `event_date_initiated`, `event_date_posted`, `event_date_created`, `event_date_terminated`, `recall_status`, `product_code`, `k_numbers` (array), `pma_numbers` (array), `product_description`, `code_info`, `product_quantity`, `distribution_pattern`, `reason_for_recall`, `root_cause_description`, `action`, `recalling_firm`, `firm_fei_number`, `address_1`, `address_2`, `city`, `state`, `postal_code`, `country`, `additional_info_contact`, `openfda`

- Dates are returned as **`YYYY-MM-DD`**.
- **There is no recall class field.** `openfda.device_class` is the device's regulatory class (1/2/3), not the recall class. `classification:"Class I"` returns 404.
- Class is joined from enforcement: `recall.product_res_number` = `enforcement.recall_number`.
  - Posted August and October 2026: 535 of 535 had an enforcement row. November 2026: 247 of 260. December 1–9: 0 of 16.
  - Very old recalls (e.g. `Z-0001-04`) have no enforcement row at all.
- `event_date_initiated` is always present. `event_date_posted` is **missing on 13,575 rows**, so it is not used for filtering or sorting.
- `product_res_number` was unique across a 6,000-row sample. Legacy formats exist (`Z-650/51-03`).
- Some legacy `product_code` values are dash-padded (`IZL--`).
- `openfda.k_number`, `openfda.registration_number` and friends describe **every device under the product code**, not this recall. Only the top-level `k_numbers` belongs to the record.
- Pages are large: 1,000 rows is about 23 MB of JSON.

## `/device/enforcement.json`

`recall_number`, `event_id`, `classification`, `status`, `recalling_firm`, `product_description`, `product_type`, `product_quantity`, `code_info`, `more_code_info`, `reason_for_recall`, `voluntary_mandated`, `initial_firm_notification`, `distribution_pattern`, `recall_initiation_date`, `center_classification_date`, `termination_date`, `report_date`, `address_1`, `address_2`, `city`, `state`, `postal_code`, `country`, `openfda`

- Dates are returned as **`YYYYMMDD`** (unlike the other two endpoints).
- `classification` values: `Class I` (3,716), `Class II` (35,981), `Class III` (1,042), `Not Yet Classified` (1).
- **No `product_code` and no `k_numbers`**; `openfda` is empty in sampled rows.
- One row has an empty `recall_number`.
- Blank values are sometimes the text `N/A`.

## Query syntax

| Behavior | Observed |
| --- | --- |
| Date range | `field:[20240101 TO 20240131]` and `field:[2024-01-01 TO 2024-01-31]` both work on all three endpoints |
| Phrase | `applicant:"medtronic"` matches `Medtronic, Inc.` (analyzed, case-insensitive) |
| OR within a field | `field:("a" "b")` works, including `.exact` fields |
| AND / OR across fields | `x:"a" AND (y:"b" OR z:"b")` returns correct counts |
| **Trap** | `recall_number.exact:"A" OR recall_number.exact:"B"` returned **only one of the two** rows; use the grouped form |
| Unquoted input | Wildcards (`medtron*`) and regular expressions (`/med.*/`) are executed, so user text is never sent unquoted |
| Unbalanced quote or parenthesis | **HTTP 500** `SERVER_ERROR` with a Lucene parse trace |
| Unsupported characters in a phrase | **HTTP 400** `Search not supported` for `\| ! ^ ~ ? # ; $` and backtick, and for non-ASCII (`é`, `’`, `–`, `®`) |
| Accepted punctuation in a phrase | `& . , ' - / ( ) +` (and `= < > { } [ ] * : % @ _`, which this Actor still strips) |
| Unknown search field | HTTP 404, same as zero matches |
| Sorting | `sort=<date_field>:desc`; sorting on analyzed text is HTTP 400 |

## Zero results

HTTP **404** with `{"error":{"code":"NOT_FOUND","message":"No matches found!"}}`. The client treats only this exact error code as an empty result.

## Pagination

- `limit` maximum is **1000**; 1001 returns HTTP 400.
- `skip` maximum is **25000**; 25001 returns HTTP 400.
- *(documented)* Beyond that window openFDA offers `search_after` through the `Link` response header. This Actor does not use it: it stays within `skip + limit <= 25000` per dataset per query, and warns when more matches exist.
- Results sorted by date have ties; records are de-duplicated by ID to absorb any page overlap.

## Rate limits and API key

*(documented, [authentication](https://open.fda.gov/apis/authentication/))*

| | Per minute | Per day |
| --- | --- | --- |
| No key (per IP address) | 240 | 1,000 |
| With key (per key) | 240 | 120,000 |

- The key may be sent as `?api_key=` or as the **Basic auth username**. This Actor uses the header so the key never appears in a URL.
- An invalid key returns HTTP 403 `{"error":{"code":"API_KEY_INVALID"}}`; the Actor warns once and continues without a key.
- No rate-limit or `Retry-After` headers were present on successful responses. The Actor paces requests 260 ms apart, honors `Retry-After` if sent, and backs off with jitter on 429 and 5xx.

Set the optional key in the `OPENFDA_API_KEY` environment variable. Never commit it.
