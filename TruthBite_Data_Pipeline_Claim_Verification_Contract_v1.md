# TruthBite: data pipeline → claim verification integration contract

Version: 1.0 proposed | Prepared: 9 December 2026

Audience: the developers and Codex agents working on `module-data-pipeline` and `module-claim-verification-system`.

**This is a design and implementation handoff, not an implemented feature.** SQL and pseudocode below are proposed specifications. No database objects, workers, API routes, or application dependencies were added when this document was prepared. The user requested analysis and a shareable contract only. A future instruction to implement a module authorizes that module's work; reading this file alone does not authorize changes.

## 1. Decision summary

Use one shared PostgreSQL database, with three new tables:

1. `public.product_extractions`: immutable completed extraction snapshots, including the exact extraction JSON as `JSONB` and separate provenance metadata.
2. `public.claim_verification_jobs`: a durable queue containing one initial verification job per extraction.
3. `public.claim_verification_results`: one aggregate report per initial job, containing all observed claims and their individual results.

The pipeline inserts a validated final extraction. An `AFTER INSERT` database trigger inserts its verification job **in the same transaction**. A separate Node.js worker owned by the claim module polls and processes committed jobs. The pipeline makes **no HTTP callback and no manual queue insert** for normal operation.

This means “storage triggers verification” as an asynchronous workflow: successful commit guarantees durable work is queued; evaluation starts when a worker is available. It does not mean that the insert waits for the claim verdict.

Keep the variable-length `nutrition.nutriments` array inside JSONB. Do not create a fixed nutrient column for each possible nutrient. Do not store extraction records in the existing `claims` table: that table is regulatory reference data.

These names and behaviors form the proposed v1 contract for parallel development. Database deployment and worker implementation must occur before the end-to-end feature can run.

## 2. Actual baseline on integration-mainline

Inspected branch: `integration-mainline`.

Inspected commit: `62b4a52300b3265332f37450cb9a70612b35b5bd`.

| Existing file / component | Verified behavior |
| --- | --- |
| `src/server.js`, `src/app.js` | Demo HTTP API: `GET /health`, `GET /api/demo-input`, `POST /api/claims/verify`. Default port 3001, overridden by process `PORT`. |
| `src/verify-claim.js` | `evaluate(input)` accepts one claim, ingredient objects and evidence objects. It does not accept the extraction JSON directly or read stored extractions. |
| `src/claim-catalog.js` | In-code No Added Sugar fixture. Exact normalized aliases: `no added sugar`, `no added sugars`. |
| `src/db-claims-server.js`, `src/db-claims-app.js` | Separate PostgreSQL catalogue CRUD API; default port 3002; loads `.env`. |
| `src/claims/claim-service.js`, `src/claims/claim-routes.js` | Catalogue creation, reads, updates and logical retirement. |
| `migrations/202610060001_create_claim_catalog.sql` | Existing `claims`, `claim_aliases`, `claim_rule_versions` tables. |
| `scripts/import-claims.js` | Draft catalogue validation/import. Importing reference data does not connect the demo evaluator to PostgreSQL. |
| `scripts/db-migrate.js` | Applies migrations with `node-pg-migrate`, tracking them in `pgmigrations`. |
| `src/db/connection-config.js` | Uses `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`. |
| `test/claim-verification.test.js` | Six existing tests covering the demo and source limitations. |

The frontend implementation previously discussed is not tracked on this branch. No extraction storage tables, automatic verification trigger, worker, JSON-to-evaluator adapter or numerical nutrient evaluator exist here. A leftover local directory is not evidence of a tracked module.

Important correction from the earlier branch review: the 60-entry draft catalogue file and CRUD tooling do not mean this branch's running verification endpoint resolves all 60 claims. This branch still invokes the single in-code fixture.

Current claim status strings are `contradicted_by_available_evidence`, `not_verified`, and a declared but not presently reachable positive path `supported_by_available_evidence`. Preserve existing public contracts. Job status is a different concept from claim verdict.

The pre-existing local deletion of `.env.example` was observed and left untouched. Do not assume that file is available when giving setup instructions.

## 3. Deployment assumptions and module ownership

Both backends must connect to the **same database instance, database name and schema**. Identical `DB_NAME` values on two laptops do not share data. Use an agreed reachable development PostgreSQL service, or run both modules against one developer's local database during integration. `localhost` means the machine or container running the process.

Reuse an agreed existing database; this design does not require dropping or recreating it. The database name is deployment configuration, not part of the logical contract. `fssai_claim_db` appears in existing documentation but was not independently verified as the running database.

| Work item | Owner |
| --- | --- |
| Capture/upload, protected image references, Gemini invocation, raw output validation | Data pipeline |
| Producer persistence adapter and stable retry identifiers | Data pipeline |
| Shared-table migration, trigger, grants and database-level invariants | Claim module / designated schema owner |
| Queue polling, leases, retries, extraction adapter, evaluator integration | Claim module |
| Stored reports, rule/evaluator provenance and future result read API | Claim module |
| Contract fixtures and integration tests | Both, using the same versioned fixtures |

The claim repository owns the single migration lineage for these shared objects. The pipeline must not independently create alternative versions of these tables or run competing migrations against them. Share this document in the pipeline repository; keep its version aligned when the contract changes.

Suggested future migration name: `migrations/<new_timestamp>_create_extraction_verification_handoff.sql`. Do not edit the already-applied catalogue migration. The pipeline can develop its validation and persistence adapter against a mocked repository while that migration is being built.

## 4. Producer record contract

The extraction payload remains the JSON shape supplied by the user. Put transport and provenance fields in table columns beside `payload`; do not add them inside the raw extraction object.

### 4.1 Envelope columns supplied by the pipeline

| Column | Type | Meaning |
| --- | --- | --- |
| `extraction_id` | UUID | Identity of this immutable completed snapshot, generated with `crypto.randomUUID()` before first persistence attempt. Reuse on transport/database retry. |
| `scan_id` | UUID | Stable application scan identity. A new capture session gets a new scan ID. No barcode or product name substitution. |
| `attempt_id` | UUID | Identity of the actual extraction attempt. A genuinely new model invocation/correction gets a new attempt and extraction ID. |
| `producer` | text | Exactly `module-data-pipeline` for v1. |
| `schema_version` | text | Exactly `truthbite.extraction.v1`. |
| `market` | text | `IN` for this integration. This is explicit scan context, not an LLM-inferred fact. |
| `payload` | JSONB object | Validated extraction JSON. |
| `image_evidence` | JSONB array | Protected source image references described below. |
| `extraction_metadata` | JSONB object | Provider/model/prompt provenance described below. |
| `completed_at` | timestamptz | Actual extraction completion time, ISO 8601 with timezone when submitted. |

`created_at` is assigned by PostgreSQL. Do not use timestamps as unique IDs or alter them to force a retry.

Image evidence item contract:

```json
{
  "image_id": "f62e020b-954f-4bea-89c7-725bc74bfc13",
  "side": "back",
  "storage_ref": "internal-storage-object-reference",
  "sha256": "64 lowercase hexadecimal characters representing the actual image bytes sent for extraction"
}
```

`image_id` is UUID; `side` is `front`, `back`, or `detail`; references are opaque backend-authorized object references, not public or expiring signed URLs. Preserve the exact image version used by the model. At least one real image reference is required for a production-ready record, but a missing front/back panel must remain possible. Store coverage as `unknown` unless independently established. Do not invent image hashes, image regions, bounding boxes or calibrated confidence.

Minimum metadata keys:

```json
{
  "provider": "google",
  "model_id": "actual API model identifier used",
  "prompt_version": "actual version or content hash used",
  "extractor_version": "actual deployed code version",
  "source_kind": "package_image",
  "coverage": "unknown",
  "warnings": [],
  "raw_response_ref": null
}
```

`coverage`: `unknown`, `partial`, or `complete`; only assign `complete` using a defined validation process. `warnings` is an array of strings. `raw_response_ref` is null or a protected reference to the unmodified provider response. Required version fields must contain real recorded values, not the explanatory placeholders above. OFF enrichment must remain a separate source snapshot; do not mix it into a payload presented as package-image extraction.

### 4.2 Extraction payload field contract

Every key below is required in v1; nullable fields represent missing observations. Reject unknown keys at each level for this version so drift is detected. Additions require a coordinated version change.

| JSON path | Accepted type |
| --- | --- |
| `product_name`, `brand`, `quantity_unit`, `ingredients_raw_text` | string or null |
| `quantity` | finite JSON number or null |
| `allergens_raw`, `additives_raw`, `labels_raw`, `claims` | array of strings; empty permitted; never null |
| `nutrition` | object; never null |
| `nutrition.basis_raw`, `nutrition.serving_unit` | string or null |
| `nutrition.serving_size` | finite JSON number or null |
| `nutrition.nutriments` | array of row objects; zero or more rows |
| row `name_raw`, `unit` | string or null |
| row `per_100g`, `per_serving`, `rda_percent` | finite JSON number or null |
| row `raw_values` | object; never null |
| raw `per_100g`, `per_serving`, `rda_percent` | string or null |
| raw `arithmetic_operator` | exactly `==` or `<` |

Strings representing observed claims must be nonblank. Preserve duplicate printed claims and original order: the consumer identifies observations by their array indexes. Empty strings in other scalar observation fields should be rejected rather than silently reinterpreted. Numeric strings such as `"8"` are not valid for computational numeric fields. Never coerce null or an empty string into zero. JSON cannot encode NaN or Infinity; reject nonfinite values before serialization as well.

Keep raw text, decimal representations, nutrient order and visible units. Do not add missing rows, sort rows to fabricate a standard panel, convert nutrients, canonicalize claims or infer allergens during raw extraction. JSONB preserves the JSON data model but not original whitespace or object-key ordering; retain the original response separately if byte-level reproduction is needed.

Structural acceptance is not factual validation. Preserve plausible but inconsistent extracted observations and attach warnings; the claim consumer must flag affected evidence as ineligible. Negative nutrients, duplicate/conflicting rows, inconsistent bases and added sugars greater than total sugars must never become silently corrected values or automatic positive evidence. A failed model call, invalid JSON or schema failure must remain in the pipeline's own failed-attempt storage, not this final-record table.

`claims: []`, an empty nutrient array, or unreadable ingredients represented as null are valid partial extractions. They do not imply absence of claims, nutrients or ingredients on the physical package.

The legacy key `per_100g` does not establish mass basis by itself. Preserve `basis_raw`, including liquid labels, serving units, and prepared/as-sold wording. Unquantified `TRACE`, `N/A`, etc. represented as compatibility zero remain unknown for regulatory comparisons. An RDA `<` threshold is a bound, not exact zero and not nutrient mass.

### 4.3 User-supplied example payload

This is a synthetic integration fixture supplied by the user, not a validated real product record or research result. It intentionally contains a claim requiring unresolved handling by today's evaluator.

```json
{
  "product_name": "SEA SALT PEANUTS",
  "brand": "NIMBLO",
  "quantity": 100,
  "quantity_unit": "g",
  "ingredients_raw_text": "Roasted peanuts (95%), sugar (4%), sea salt (1%).",
  "allergens_raw": ["PEANUTS", "MILK"],
  "additives_raw": [],
  "labels_raw": ["Vegetarian"],
  "claims": ["NO SUGAR"],
  "nutrition": {
    "basis_raw": "Per 100 g",
    "serving_size": 25,
    "serving_unit": "g",
    "nutriments": [
      {"name_raw":"Energy","unit":"kcal","per_100g":590,"per_serving":148,"rda_percent":null,"raw_values":{"per_100g":"590","per_serving":"148","rda_percent":null,"arithmetic_operator":"=="}},
      {"name_raw":"Protein","unit":"g","per_100g":25,"per_serving":6.3,"rda_percent":null,"raw_values":{"per_100g":"25","per_serving":"6.3","rda_percent":null,"arithmetic_operator":"=="}},
      {"name_raw":"Carbohydrate","unit":"g","per_100g":16,"per_serving":4,"rda_percent":null,"raw_values":{"per_100g":"16","per_serving":"4","rda_percent":null,"arithmetic_operator":"=="}},
      {"name_raw":"Total sugars","unit":"g","per_100g":8,"per_serving":2,"rda_percent":null,"raw_values":{"per_100g":"8","per_serving":"2","rda_percent":null,"arithmetic_operator":"=="}},
      {"name_raw":"Added sugars","unit":"g","per_100g":4,"per_serving":1,"rda_percent":null,"raw_values":{"per_100g":"4","per_serving":"1","rda_percent":null,"arithmetic_operator":"=="}},
      {"name_raw":"Total fat","unit":"g","per_100g":47,"per_serving":11.8,"rda_percent":null,"raw_values":{"per_100g":"47","per_serving":"11.8","rda_percent":null,"arithmetic_operator":"=="}},
      {"name_raw":"Sodium","unit":"mg","per_100g":400,"per_serving":100,"rda_percent":null,"raw_values":{"per_100g":"400","per_serving":"100","rda_percent":null,"arithmetic_operator":"=="}}
    ]
  }
}
```

## 5. Proposed PostgreSQL tables

The following is reference DDL for a future migration, **not a command to run during this analysis task**. It intentionally does not depend on PostgreSQL UUID extensions: the producer supplies extraction UUIDs and the initial job uses that same UUID as its identity.

```sql
CREATE TABLE public.product_extractions (
  extraction_id uuid PRIMARY KEY,
  scan_id uuid NOT NULL,
  attempt_id uuid NOT NULL,
  producer text NOT NULL CHECK (producer = 'module-data-pipeline'),
  schema_version text NOT NULL CHECK (schema_version = 'truthbite.extraction.v1'),
  market text NOT NULL CHECK (market = 'IN'),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  image_evidence jsonb NOT NULL CHECK (
    jsonb_typeof(image_evidence) = 'array'
    AND jsonb_array_length(image_evidence) > 0
  ),
  extraction_metadata jsonb NOT NULL CHECK (jsonb_typeof(extraction_metadata) = 'object'),
  completed_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (producer, attempt_id)
);
CREATE INDEX product_extractions_scan_idx
  ON public.product_extractions (scan_id, created_at, extraction_id);

CREATE TABLE public.claim_verification_jobs (
  job_id uuid PRIMARY KEY,
  extraction_id uuid NOT NULL UNIQUE
    REFERENCES public.product_extractions(extraction_id),
  event_type text NOT NULL DEFAULT 'truthbite.extraction.ready'
    CHECK (event_type = 'truthbite.extraction.ready'),
  event_version integer NOT NULL DEFAULT 1 CHECK (event_version = 1),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'retry_wait',
                      'succeeded', 'skipped', 'failed')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts integer NOT NULL DEFAULT 5 CHECK (max_attempts > 0),
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_token uuid,
  locked_until timestamptz,
  last_error_code text,
  last_error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  CHECK (job_id = extraction_id),
  CHECK (
    (status = 'processing' AND lease_token IS NOT NULL AND locked_until IS NOT NULL)
    OR
    (status <> 'processing' AND lease_token IS NULL AND locked_until IS NULL)
  )
);
CREATE INDEX claim_verification_jobs_due_idx
  ON public.claim_verification_jobs (available_at, created_at)
  WHERE status IN ('pending', 'retry_wait');
CREATE INDEX claim_verification_jobs_expired_idx
  ON public.claim_verification_jobs (locked_until)
  WHERE status = 'processing';

CREATE TABLE public.claim_verification_results (
  job_id uuid PRIMARY KEY REFERENCES public.claim_verification_jobs(job_id),
  result_schema_version text NOT NULL
    CHECK (result_schema_version = 'truthbite.claim-report.v1'),
  evaluator_version text NOT NULL CHECK (length(btrim(evaluator_version)) > 0),
  outcome text NOT NULL CHECK (outcome IN ('evaluated', 'skipped_no_claims')),
  report jsonb NOT NULL CHECK (jsonb_typeof(report) = 'object'),
  evaluated_at timestamptz NOT NULL DEFAULT now()
);
```

Only the final extraction belongs in `product_extractions`: insert signals readiness. Do not insert a draft and later update its payload. New model outputs or corrections create new snapshots; multiple attempts can share a scan ID. Do not call the newest arrival the definitive scan result automatically: attempt ordering/user selection needs an explicit later policy. Jobs are independent of arrival order.

The result links to its extraction through its job, so duplicate extraction/scan fields need not be independently maintained in relational columns. They remain included in the report for consumers, checked against the job on write.

These DDL checks cover basic storage shapes, not the full nested contract. Both the producer and the consumer must use the same versioned structural validator. The migration implementer should add required-key and field-type checks where practical; direct SQL bypass of application validation must never produce trusted evidence. No JSON-schema extension is assumed or required.

## 6. Automatic event contract: what the pipeline triggers

**Business event:** `truthbite.extraction.ready`.

**Version:** integer `1`.

**Emitter:** database trigger on insertion of `public.product_extractions`.

**Durable delivery mechanism:** `public.claim_verification_jobs` row.

**Consumer:** claim module worker.

**Identity:** `event_id = job_id = extraction_id` for initial verification. This equality applies to v1 initial jobs only, not a future rule re-evaluation API.

Logical event envelope, reconstructed from the job and extraction (not another stored copy of the payload):

```json
{
  "event_id": "7c1427af-b395-490f-9a2b-1a83ab9f19d2",
  "event_type": "truthbite.extraction.ready",
  "event_version": 1,
  "extraction_id": "7c1427af-b395-490f-9a2b-1a83ab9f19d2",
  "scan_id": "ff2eeded-77fd-4093-8539-582f9ba04c17",
  "schema_version": "truthbite.extraction.v1"
}
```

Reference trigger specification:

```sql
CREATE FUNCTION public.enqueue_extraction_verification()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  INSERT INTO public.claim_verification_jobs (job_id, extraction_id)
  VALUES (NEW.extraction_id, NEW.extraction_id);
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.enqueue_extraction_verification() FROM PUBLIC;

CREATE TRIGGER product_extraction_ready
AFTER INSERT ON public.product_extractions
FOR EACH ROW EXECUTE FUNCTION public.enqueue_extraction_verification();
```

The designated database owner must own this function and have the necessary table rights; use a controlled non-login ownership role when deploying. Fully qualified table references and the fixed search path are intentional. Grant the pipeline INSERT/SELECT on extraction records, not direct modification of jobs. Deployment tests must exercise the trigger using the actual pipeline runtime role. Do not grant broad schema creation or superuser rights to make it work.

The trigger enqueues only. It does not call Gemini, HTTP services or the evaluator, and does not wait for a verdict. If enqueueing fails, the extraction insert rolls back too. An `AFTER INSERT` trigger executes before transaction commit, in the transaction; workers only see committed rows. PostgreSQL documents this atomic behavior in [Overview of Trigger Behavior](https://www.postgresql.org/docs/18/trigger-definition.html).

No `LISTEN`/`NOTIFY` or webhook is required in v1. A two-second poll is the default wake-up mechanism; its delay is a configurable target, not a completion guarantee. Notification acceleration could be added later while retaining the durable queue and startup/backlog polling. Plain `NOTIFY` alone would not replace durable jobs.

## 7. Exactly how the pipeline stores a record

Suggested producer operation: `persistCompletedExtraction(record)` inside `module-data-pipeline`. This is a proposed internal function name, not an existing API.

1. Obtain the final model JSON and validate it against `truthbite.extraction.v1`.
2. Preserve real image references and model/prompt metadata. Record semantic warnings without rewriting observed text.
3. Generate and retain `extraction_id`, `attempt_id`, `scan_id` and `completed_at` before the first persistence attempt.
4. Open one PostgreSQL client and transaction. All transaction statements use that same checked-out client.
5. Execute this parameterized insert:

```sql
INSERT INTO public.product_extractions (
  extraction_id, scan_id, attempt_id, producer, schema_version,
  market, payload, image_evidence, extraction_metadata, completed_at
) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb, $10)
ON CONFLICT DO NOTHING
RETURNING extraction_id;
```

6. If inserted, the trigger already created its job. Commit and return an acknowledgement such as `{ extractionId, scanId, verificationJobId: extractionId, persistenceStatus: 'stored' }`. This does not claim verification has finished.
7. If no row was returned, look up BOTH the extraction ID and `(producer, attempt_id)` in a subsequent statement in the transaction at READ COMMITTED. They must identify the same existing record. Compare every producer-controlled column, including JSONB equality of payload/metadata/images, IDs, market, schema and completion timestamp; ignore only database-created `created_at`.
8. An exact match is an idempotent retry: return the original extraction/job identity and `persistenceStatus: 'already_stored'`. Do not insert another job or reset its state. A mismatch is `extraction_identity_conflict`: roll back and report a conflict, never overwrite the original. If another row already owns the attempt ID under a different extraction ID, reject it as an identity conflict too.
9. On SQL failure, roll back and release the client. On ambiguous commit/network outcome, retry with the same identifiers and original record. Do not generate a new attempt for a database retry.

In Node `pg`, use `JSON.stringify(payload)` as a bound parameter value; never concatenate JSON or secrets into SQL. Bound parameter serialization is not shell quoting. Do not log credentials or unrestricted image URLs.

The retry comparison must cover the full producer record, not just the product name or payload. A reused ID with a different image or model version is a different snapshot and must be rejected.

Do not use `ON CONFLICT DO UPDATE`. Do not delete an extraction to rerun it. Do not insert early on upload or before validation. Failed model attempts and upload state remain owned by the pipeline, outside this final-record contract.

## 8. Claim worker behavior and crash recovery

Proposed new entry point: `src/verification-worker.js`.

Proposed new npm script: `worker:claims`. Neither exists on this baseline. The worker must load `.env` explicitly, use existing DB configuration conventions and run independently of the HTTP API.

Suggested defaults: poll every 2 seconds; acquire one job per available worker slot; lease 60 seconds; heartbeat every 20 seconds for longer work; maximum 5 processing attempts. Make these settings configurable. No external provider call is needed to evaluate a stored record.

### 8.1 Claiming one job

Generate a fresh UUID lease token for each acquisition. In a short transaction, claim a due job with row locking and `SKIP LOCKED`, increment attempts, commit, then evaluate outside the transaction. Reference acquisition SQL:

```sql
WITH candidate AS (
  SELECT job_id
  FROM public.claim_verification_jobs
  WHERE attempts < max_attempts
    AND (
      (status IN ('pending', 'retry_wait') AND available_at <= now())
      OR (status = 'processing' AND locked_until <= now())
    )
  ORDER BY created_at, job_id
  FOR UPDATE SKIP LOCKED
  LIMIT 1
)
UPDATE public.claim_verification_jobs AS j
SET status = 'processing',
    attempts = attempts + 1,
    lease_token = $1::uuid,
    locked_until = now() + interval '60 seconds',
    updated_at = now(),
    finished_at = NULL
FROM candidate
WHERE j.job_id = candidate.job_id
RETURNING j.*;
```

`SKIP LOCKED` is appropriate for avoiding competing consumers of a queue-like table; see [PostgreSQL SELECT](https://www.postgresql.org/docs/18/sql-select.html). It does not promise strict FIFO ordering when jobs are concurrently locked.

A worker restart scans the durable backlog immediately. Two workers may compute the same job across lease expiry; the result commit must prevent stale writes. This is at-least-once processing with one committed initial result, not an exactly-once execution claim.

### 8.2 Processing and committing

1. Read the immutable extraction by ID; revalidate the envelope and schema. Do not trust data solely because a database row exists.
2. Evaluate all observed claims as described in section 9. An unresolved claim is a valid `not_verified` result, not a queue error.
3. Begin a short finalization transaction. Lock the job row using `SELECT ... FOR UPDATE`. Check `status = 'processing'`, exact lease token equality and `locked_until > now()`.
4. If any check fails, discard this worker's computed result; it no longer owns the job. No result insert or state change is allowed.
5. Insert the aggregate report into `claim_verification_results`; set job to `succeeded`, or `skipped` for no observed claims, in the same transaction. Clear token/expiry; set `finished_at` and `updated_at`; commit. Do not overwrite a pre-existing result.
6. If commit outcome is uncertain, reconnect and read the job/result before deciding whether to retry. A terminal job with its result is already complete.

Heartbeat updates require the current token, processing status and unexpired lease. A heartbeat must not revive an expired lease. Stop/discard work when ownership is lost. The finalization row lock and token check also fence a worker that resumes after another worker reclaimed its job.

### 8.3 Failures and retry policy

| Condition | Action |
| --- | --- |
| Database unavailable before a job is acquired | Back off connection attempts; no claim attempt is consumed. |
| Temporary processing/database error after acquisition | If still lease owner, set `retry_wait`, clear lease, store sanitized error code, schedule next `available_at`. |
| Worker crashes | Leave processing lease to expire; another worker reclaims it. |
| Invalid stored schema or unsupported schema version | Mark failed with `invalid_extraction_contract` or `unsupported_schema_version`; no automatic retry. |
| Unknown claim or unavailable reviewed rule | Persist `not_verified` with missing facts; job succeeds. |
| No observed claims | Persist skipped report; job becomes skipped. |
| Attempts exhausted | Mark failed; retain record and diagnostic for manual inspection. |

Retry delays after failed attempts 1–4: 5, 15, 60 and 300 seconds, with small bounded jitter. Attempt count increments only when acquiring a lease, including reclaim after a crash.

A periodic recovery pass must mark expired processing jobs with `attempts >= max_attempts` as `failed` (`attempts_exhausted`), clearing leases and setting completion time. Also fail due retry/pending rows already at their maximum. Without this recovery pass, a crash on the final attempt would leave work stuck forever. Lock rows and recheck expiry/token before any recovery mutation so a live renewed lease is not cancelled.

Never mutate a succeeded/skipped job back to pending automatically. Administrative retries and rule-driven re-evaluation need a later explicit contract; v1 supports one initial report per extraction. A new extraction attempt is for new evidence, not a way to bypass exhausted job retries.

## 9. Adapting extracted JSON to current claim verification

This work belongs to the claim module; the pipeline should not implement or duplicate regulatory reasoning.

### 9.1 First integration slice: existing evaluator compatibility

For each `payload.claims[i]`, retain exact wording and index. Derive stable evidence references:

```text
claim evidence ID:      extraction:<extraction_id>:/claims/<i>
ingredient evidence ID: extraction:<extraction_id>:/ingredients_raw_text
nutrient evidence ID:    extraction:<extraction_id>:/nutrition/nutriments/<j>
```

The suffixes are JSON Pointers into the immutable payload. They establish snapshot/field lineage, not invented image-region localization. Retain the extraction's image references as supporting provenance; extraction text is a model observation of the package, not an independently verified transcription.

For today's `evaluate(input)`, when ingredient text is readable and nonblank, provide the **entire raw ingredient list as one ingredient object**. Do not naively split on every comma: compound ingredients can contain nested lists. This compatibility adapter supplies `source: 'packet'` only for this package-image source, while preserving its model-derived nature in report metadata.

```js
// Proposed mapping only. IDs and raw strings come from the stored record.
{
  scanId: record.scan_id,
  claimId: `extraction:${record.extraction_id}:/claims/${i}`,
  claimText: record.payload.claims[i],
  claimEvidenceId: claimEvidenceId,
  ingredients: [{ rawText: ingredientsRawText, evidenceId: ingredientEvidenceId }],
  evidence: [
    { id: claimEvidenceId, source: 'packet', text: record.payload.claims[i] },
    { id: ingredientEvidenceId, source: 'packet', text: ingredientsRawText }
  ]
}
```

Current input validation requires nonempty ingredients. If ingredients are missing, do not fabricate an ingredient or pass a blank object to force evaluation. The adapter should produce a conservative per-claim `not_verified` result with `missingFacts: ['packet_ingredient_evidence']`, retain claim evidence, and an explicit `missing_ingredient_evidence` issue. Alternatively extend the evaluator behind a separate compatible internal interface; preserve the existing public endpoint's validation.

If `claims` is empty, create a skipped report with reason `no_observed_claims`, `claims: []`; do not claim that the physical package has no claims.

### 9.2 What happens to NO SUGAR in the supplied example

`NO SUGAR` is **not** an alias in the existing in-code fixture. The first integration slice must return an unresolved `not_verified` result for that printed text. Do not rewrite it to No Added Sugar, invent a matching rule, or claim that storing nutrition automatically enables its evaluation.

The example's total sugars and added sugars remain distinct observations. Their presence does not authorize a new rule or synonym mapping. Resolving this wording and evaluating a sugar-free rule requires a separately reviewed catalogue alias, applicable rule and numerical evaluator. No current regulatory threshold is established by this integration contract.

A second synthetic fixture with the exact supported wording `No added sugar` and the same ingredient list can check that the current marker evaluator detects its existing sugar marker. That proves plumbing to the existing prototype, not full regulatory coverage.

### 9.3 Later evaluator extension boundary

The pipeline must store all nutrition rows now so it does not depend on the claim module's implementation pace. The claim module later owns nutrient name normalization, units/basis, exact/bounded/unknown measurements, conflicts, applicable reviewed rule selection and numerical comparisons. Unknown/unreadable evidence cannot become a positive result.

Do not modify the raw extraction payload during normalization. Record transformed observations separately with links back to the row/field, rule version and normalization version. Ingredient substring markers are a prototype and can misread qualified statements; they are not a completed ingredient parser or proof of composition.

## 10. Stored report and status/read contract

An initial successful worker run stores one aggregate report, with one item per observed claim, preserving order. Keep the existing per-claim evaluator fields inside each item. Add integration provenance in the new stored envelope rather than silently changing the existing HTTP response.

Proposed envelope:

```json
{
  "reportSchemaVersion": "truthbite.claim-report.v1",
  "jobId": "7c1427af-b395-490f-9a2b-1a83ab9f19d2",
  "extractionId": "7c1427af-b395-490f-9a2b-1a83ab9f19d2",
  "scanId": "ff2eeded-77fd-4093-8539-582f9ba04c17",
  "inputSchemaVersion": "truthbite.extraction.v1",
  "evaluatorVersion": "actual version/hash of evaluator and adapter",
  "processingStatus": "completed_with_limitations",
  "reasonCode": null,
  "claims": [],
  "evidenceReferences": [],
  "warnings": [],
  "evaluatedAt": "actual ISO 8601 timestamp"
}
```

This illustrates the envelope only; the sample product must have one claim item. For nonempty claims, each item includes `claimIndex`, `rawText`, `claimTextId`, `claimEvidenceId`, `resolvedClaimId`, `matchMethod`, `status`, `conditionResults`, `issues`, `missingFacts`, `ruleVersion`, `catalogVersion`, and `sourceReferences`. Set missing rule identifiers to null. Preserve condition evidence IDs. Record the actual in-code fixture version/source until PostgreSQL rule selection is implemented; do not label fixture rules as reviewed production rules.

`evidenceReferences` items contain `id`, `extractionId`, `jsonPointer` and `sourceKind: 'package_image_extraction'`. Link each reference to the stored extraction's real image IDs; do not manufacture a specific image-to-field match when only a group of input images is known.

Top-level `processingStatus` is `completed` or `completed_with_limitations` for evaluated reports; any unresolved/missing required fact makes the aggregate limited. For empty claims use `processingStatus: 'skipped'`, `reasonCode: 'no_observed_claims'`, `claims: []` and `outcome = 'skipped_no_claims'`. Failed technical jobs have no claim report; failure details stay on the job. Do not represent infrastructure failure as a nutritional verdict.

For backend integration, the pipeline may read job status and the report through a joined database query using its backend credentials (read-only grants). No public HTTP result route is required by v1 and none exists today. If a client/mobile app later needs a read endpoint, the claim module must design authenticated/authorized access separately. Never expose shared DB credentials to the mobile app.

Conceptual status read query (bound extraction ID):

```sql
SELECT e.extraction_id, e.scan_id, j.job_id, j.status,
       j.last_error_code, r.report
FROM public.product_extractions e
JOIN public.claim_verification_jobs j ON j.extraction_id = e.extraction_id
LEFT JOIN public.claim_verification_results r ON r.job_id = j.job_id
WHERE e.extraction_id = $1;
```

Result interpretation: no row = unknown extraction; pending/processing/retry_wait = no verdict yet; failed = technical attention needed; succeeded = evaluated report (possibly all claims not verified); skipped = no observed claims. Do not equate job success with supported claims.

## 11. Configuration, permissions and local operation

Both modules use deployment-provided DB connection details:

```dotenv
DB_HOST=<agreed PostgreSQL host>
DB_PORT=5432
DB_NAME=<agreed shared database>
DB_USER=<module-specific runtime role>
DB_PASSWORD=<private secret>
```

Passwords and runtime roles can differ per module while pointing to the same database. Add deployment-appropriate verified TLS configuration for remote connections; never disable certificate validation as a shortcut. Existing connection code does not itself establish remote TLS policy.

Suggested claim-worker-only settings (proposed, not currently supported):

```dotenv
CLAIM_JOB_POLL_MS=2000
CLAIM_JOB_LEASE_MS=60000
CLAIM_JOB_HEARTBEAT_MS=20000
```

If configurable lease timing is implemented, replace hardcoded reference-SQL durations with validated bound values consistently. Enforce heartbeat shorter than lease duration. Enqueue defaults remain database-owned; a producer cannot set job attempts or state.

Role permissions:

- Pipeline: SELECT/INSERT on `product_extractions`; optional SELECT on jobs/results for backend status display. No UPDATE/DELETE of immutable snapshots, jobs, results or regulatory catalogue.
- Claim worker: SELECT on extractions and approved catalogue; SELECT/UPDATE on jobs; SELECT/INSERT on results. No rewriting raw payloads, no result UPDATE/DELETE.
- Migration owner: create/alter tables/functions/triggers and manage grants. Separate from runtime credentials.

Keep the immutable-record guarantees in deployed privileges; producer and worker must not run as table owner/superuser. Tenant/user ownership and public authorization are outside this internal service handoff. Before exposing reads to users, map scan IDs to authenticated owners and enforce access checks; knowing a UUID is not authorization.

Current commands remain `npm start` for the demo and `npm run start:claims-db` for catalogue CRUD. Neither starts a consumer today. After implementation, the expected local setup is: PostgreSQL running → schema owner applies migrations once → pipeline backend running → `npm run worker:claims` running in the claim module. The CRUD HTTP server is not needed merely to process jobs when the worker can read its configured rule source directly.

Future worker command and exact pipeline startup command must be added by their owners, not represented as available now. Existing APIs both use `PORT`; use separate per-process settings when running them together to avoid a port clash. The worker needs no HTTP port.

## 12. Parallel implementation plan

### Track A: module-data-pipeline

Implement the agreed capture/upload/model flow independently. Produce the exact payload, envelope, validator and persistence adapter. Keep failed attempts separate. Use the shared fixture and mock repository first. Add stable-ID retry behavior, conflict detection and status reads. Do not implement claim evaluation or independent shared-table DDL. Once the migration is available, test with the actual runtime role and common database.

### Track B: module-claim-verification-system

Add the shared migration and trigger, including privileges. Add the worker/repository and lease recovery. Add the extraction adapter and per-claim aggregation while preserving the existing endpoint. Start with in-code demo compatibility and explicit unresolved/missing-evidence results. Persist reports atomically. Extending reviewed catalogue selection and numerical rules is a separate follow-on task and must not block the producer from preserving full nutrition data.

### Join point

Freeze this contract version and fixture before coding. Apply the single owner migration to a disposable integration database. Run producer, worker and consumer status read together. Commit one extraction while the worker is stopped, then restart it and verify the backlog completes. Compare output identities and raw payload equality on both ends.

No frontend work, Redis, Qdrant, Kafka or HTTP callback is necessary for this integration slice. Later cross-database deployment would require a new delivery contract, such as an outbox relay with an authenticated receiver; do not silently assume this shared-database trigger works across different databases.

## 13. Acceptance tests for the two teams

| Test | Required result |
| --- | --- |
| User's seven-row payload | Stores all rows unchanged, with one durable job. |
| Zero, one and many nutrient rows | Valid arrays persist without fixed nutrient columns. |
| Numeric strings, missing required fields, null arrays | Producer rejects before final insertion; consumer independently rejects bypassed invalid records. |
| Model timeout/invalid JSON | No final ready row and no verification job. |
| Extraction insert rolls back | Neither extraction nor job remains. |
| Trigger enqueue deliberately fails | Extraction insert fails too. |
| Worker is offline at commit | Pending job persists; worker processes it after restart. |
| Producer repeats identical record after ambiguous commit | Original identity returned; one extraction/job/result. |
| Producer reuses extraction/attempt ID with changed payload/images/metadata | Explicit identity conflict; original unchanged. |
| Concurrent identical producer inserts | One snapshot/job; both callers eventually resolve to original identity. |
| Two workers acquire concurrently | Each live lease belongs to one worker; no duplicate committed report. |
| Worker crashes before result commit | Expired lease is reclaimed and work resumes. |
| Old worker resumes after lease replacement | Token fencing prevents stale result/state writes. |
| Final processing attempt crashes | Recovery marks exhausted job failed instead of leaving it stuck. |
| Result commit fails | Result and terminal job status roll back together. |
| `claims: []` | Skipped report with `no_observed_claims`; no invented claim. |
| Multiple claims including duplicates | One ordered result per array position, stable distinct pointer IDs. |
| Missing ingredients | `not_verified` with missing evidence; no fabricated ingredients. |
| Exact demo claim plus sugar ingredient | Existing fixture contradiction behavior preserved and identified as prototype output. |
| User's `NO SUGAR` on current evaluator | Unresolved `not_verified`, not silently changed to another claim. |
| New extraction attempt on same scan | New immutable snapshot/job; old report preserved. |
| Unknown source/schema or invalid image provenance | No trusted claim outcome; explicit validation failure. |
| Runtime producer attempts to edit jobs/catalogue | Permission denied. |
| No network access to Gemini during verification | Stored-record worker remains independently testable. |

Unit fixtures can be synthetic; label them accordingly. Queue/trigger/rollback/concurrency assertions require PostgreSQL integration tests, not only mocked `pg` calls. Run them against a disposable database; this document did not apply migrations or inspect live database contents.

## 14. Ready-to-paste prompts for the two Codex chats

### Pipeline developer prompt — use when implementation is authorized

```text
Implement the module-data-pipeline side of the attached TruthBite integration
contract v1. First inspect this repository and its AGENTS.md instructions.
Preserve the exact truthbite.extraction.v1 payload and store its variable nutrient
array as JSONB in the agreed public.product_extractions table. Put real image and
provider provenance in the separate envelope. Use stable extraction/attempt/scan
UUIDs and the documented idempotent transaction/conflict procedure.
The shared database AFTER INSERT trigger creates verification work; do not call
a webhook, insert a second job, run claim logic or create competing shared-table
migrations. Failed/invalid model attempts must not enter the final-record table.
Use mocks until the schema-owner migration is available, then add PostgreSQL
integration tests. Preserve null/zero/raw representations and original wording.
Do not invent image metadata, rules, performance results or claim verdicts.
Report implemented files, actual tests and any contract deviations.
```

### Claim developer prompt — use when implementation is authorized

```text
Implement the module-claim-verification-system side of the attached TruthBite
integration contract v1 on integration-mainline. Inspect actual code first.
Add a new shared-schema migration, the atomic enqueue trigger, runtime grants,
durable worker with retries/leases/fencing and exhausted-lease recovery, the
extraction adapter, and aggregate report persistence. Preserve existing API
contracts and raw extraction snapshots. Start with the existing demo evaluator;
NO SUGAR must remain unresolved until an alias/rule is separately reviewed.
Do not represent catalogue import as completed numerical evaluation. Keep job
status separate from claim verdict. Add PostgreSQL integration tests for rollback,
offline processing, duplicate delivery, concurrency, stale leases and atomic
result completion. Do not implement pipeline image/model acquisition, frontend,
Redis or Qdrant. Report actual checks and remaining limitations.
```

## 15. Evidence and limits of this analysis

This contract is based on direct source inspection of the stated branch/commit, the user's supplied payload and prior handover context. No application code or database was changed. No live PostgreSQL schema, installed server version, grants, remote image service or model integration was verified. The future SQL was reviewed as a specification, not executed. Baseline tests were read for behavior; earlier test results from another branch are not claimed as new results for this one.

PostgreSQL behavior references consulted during design:

- [PostgreSQL 18: trigger behavior and transactional execution](https://www.postgresql.org/docs/18/trigger-definition.html).
- [PostgreSQL 18: SELECT and queue-oriented SKIP LOCKED usage](https://www.postgresql.org/docs/18/sql-select.html).
- [PostgreSQL 18: LISTEN lifecycle](https://www.postgresql.org/docs/18/sql-listen.html).

Confirm the actual deployed PostgreSQL version before migration testing. The cited version is a documentation reference, not a required upgrade. This document defines integration mechanics, not new regulatory conditions or a legal assessment of the supplied product.
