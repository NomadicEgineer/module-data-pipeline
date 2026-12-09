# TruthBite data pipeline

Express backend: two package images → base64 → Gemini POST → strict extraction
validation → PostgreSQL immutable snapshot → atomic verification queue trigger.
This implements the producer side of
[the v1 contract](TruthBite_Data_Pipeline_Claim_Verification_Contract_v1.md).

## Local configuration

Requires Node.js 20.11+ and PostgreSQL. Both modules must connect to the same
database. The sibling `../module-claim-verification-system/migrations` directory
must be present for setup: it owns the single shared migration lineage.

1. Run `npm ci` in this folder.
2. Use the provided ignored `.env`, or copy `.env.example` to `.env` on another
   checkout. Set `GEMINI_API_KEY` and your available `GEMINI_MODEL`. Set your
   PostgreSQL username/password in `DB_USER` and `DB_PASSWORD`.
3. Start PostgreSQL using either `docker compose up -d --wait` or the native
   commands below.
4. Run `npm run db:setup`. This creates the database if missing, applies shared
   claim migrations plus the pipeline journal migration using that same account.
   It does not drop/recreate an existing database.
5. Run `npm start`. Default address: `http://127.0.0.1:3003`.

You can simply start your existing PostgreSQL server yourself. Alternatively,
with `initdb` and `pg_ctl` on your system PATH, run `npm run db:local:start`. Its separate cluster is
in `storage/postgres-dev`; it listens on loopback using `DB_PORT` (default local
configuration: 5433). Stop it with `npm run db:local:stop`. Use one database
startup option at a time. Changing `.env` credentials does not change the
credentials of an existing PostgreSQL cluster or Docker volume.

Setup, native initialization, Docker and the HTTP server all use the same
`DB_USER` / `DB_PASSWORD`. There are no separate admin or worker credentials.
The configured account must already exist when connecting to an existing server
and have permission to create the database (if missing) and apply schema
migrations. Setup does not create, alter, or segregate PostgreSQL users.

Database configuration needs only `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER` and
`DB_PASSWORD` for this local setup.

## Upload endpoint

`POST /api/extractions`, `multipart/form-data`:

| Field/header | Requirement |
| --- | --- |
| `front` | Exactly one JPEG, PNG or WebP image |
| `back` | Exactly one JPEG, PNG or WebP image |
| `scanId` | Optional UUID form field; reuse to group new attempts for one scan |
| `Idempotency-Key` | Optional UUID header identifying this model attempt; strongly recommended for retries |

Exactly two files are accepted, at most 5 MiB each by default. File signatures,
rather than client filenames/MIME labels, determine supported formats. The
server generates missing identities and returns the attempt ID in the response
header, including on errors. Supply the same explicit key before the first
upload to recover reliably if the entire response is lost.

PowerShell example (`curl.exe`):

```powershell
$attempt = [guid]::NewGuid().ToString()
curl.exe -X POST http://127.0.0.1:3003/api/extractions -H "Idempotency-Key: $attempt" -F "front=@C:/images/front.jpg" -F "back=@C:/images/back.jpg"
```

Successful response (`201`, or `200` for an identical stored retry):

```json
{
  "extractionId": "7c1427af-b395-490f-9a2b-1a83ab9f19d2",
  "scanId": "ff2eeded-77fd-4093-8539-582f9ba04c17",
  "attemptId": "4a957deb-9050-426e-8f7a-14e96be22089",
  "verificationJobId": "7c1427af-b395-490f-9a2b-1a83ab9f19d2",
  "persistenceStatus": "stored"
}
```

The response acknowledges storage and queuing. It contains no claim verdict.
`GET /health` is an HTTP liveness check; database connectivity and schema presence
are checked during startup.

Errors return `{ "error": "code", "attemptId": "uuid" }`. Invalid uploads use
400/413/415, identity conflicts or busy/failed attempts use 409, invalid/failed
Gemini responses use 502, and unavailable infrastructure uses 503.

## Prompt and extraction preservation

No separate extraction prompt was present in the repository, so
`prompts/package-extraction.v1.txt` supplies a contract-aligned default. Replace
it or set `EXTRACTION_PROMPT_FILE` to your specified prompt. Its SHA-256 hash is
recorded alongside the actual returned model version and a source-code hash.
The Gemini request uses `generateContent`, inline base64 image parts and a JSON
response schema. Reference:
[Gemini generateContent API](https://ai.google.dev/api/generate-content).

Every required v1 field is validated without coercion. Unknown fields, numeric
strings, blank observed strings and nonfinite numbers are rejected. Nulls, zero,
raw text, duplicate claims, nutrient row order and variable row counts remain
unchanged. Obvious negative/duplicate nutrients, bounded/unquantified values and
added-sugar inconsistencies produce metadata warnings without rewriting the
payload. These warnings are not factual validation or regulatory evaluation.

## Storage, retries and trigger

- `public.product_extractions`: validated completed payload JSONB and provenance.
- `public.claim_verification_jobs`: one initial job, created only by the shared
  `AFTER INSERT` trigger in the extraction transaction.
- `public.claim_verification_results`: schema ready for the claim worker.
- `public.pipeline_attempts`: pipeline-owned durable attempt/failure journal.

Source bytes and unmodified provider responses are retained under `STORAGE_DIR`
with opaque `local:<attempt>/<object>` references. They are never served through
Express static routes. SHA-256 values represent the exact bytes sent to Gemini.
Back up the storage directory alongside the database; multiple backend instances
must share that durable directory. Base64 is transport data, not duplicated in
the extraction JSON or exposed in responses. Coverage remains `unknown`.

The attempt journal saves a completed snapshot before final persistence. A
database failure can therefore be retried with the same upload, `scanId` presence
and idempotency key, without another Gemini request. The repository compares all
producer-controlled fields using PostgreSQL JSONB equality and never overwrites
a final snapshot. Changed images, model, prompt, code version or scan context
with an existing key return a conflict. Concurrent HTTP attempts with the same
key return `attempt_in_progress`; retry later with that key.

Failed/invalid model responses stay in the pipeline journal and private storage;
they never queue verification. A crash during a provider request has an uncertain
provider outcome and is not automatically reissued: use a new key for a new
model attempt. Ready attempts survive process restarts and retry final storage.

The trigger's fixed-search-path `SECURITY DEFINER` function enqueues a job.
Trigger failure rolls back the extraction. The application inserts immutable
snapshots and never updates them. With one account, its PostgreSQL privileges
also apply to the running server; separate runtime-role restrictions are not
configured. This intentionally differs from the contract's role-separation
recommendation. No webhook, second queue insert, evaluator or worker is
implemented here. The other server owns verification processing and its setup.

The service binds to loopback as an internal backend. Public/mobile access and
user ownership authorization require a separate authenticated application layer,
as defined by the contract. There is no public extraction/report read endpoint.

## Checks

```powershell
npm test
$env:TEST_PG = '1'
npm run test:integration
```

Integration tests use the same configured account to create a uniquely named
disposable database, then remove only that database. They exercise
trigger/rollback behavior, concurrent inserts,
identity conflicts, immutable snapshots, preserved payloads, failed attempts and
database retries without reissuing the model call. Gemini is mocked; tests do
not consume API quota. A live Gemini smoke test requires a valid API key and two
real package images.
