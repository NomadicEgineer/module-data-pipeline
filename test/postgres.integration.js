const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Client, Pool, escapeIdentifier } = require('pg');
const { dbConfig } = require('../src/config');
const { setup } = require('../scripts/db-setup');
const { persistCompletedExtraction } = require('../src/repository');
const { createPipeline } = require('../src/pipeline');
const { createGemini } = require('../src/gemini');
const fixture = require('./fixtures/synthetic-extraction.json');
const record = () => ({ extraction_id: randomUUID(), scan_id: randomUUID(), attempt_id: randomUUID(),
  producer: 'module-data-pipeline', schema_version: 'truthbite.extraction.v1', market: 'IN',
  payload: structuredClone(fixture), image_evidence: [{ image_id: randomUUID(), side: 'front', storage_ref: 'synthetic:fixture', sha256: 'a'.repeat(64) }],
  extraction_metadata: { provider: 'google', model_id: 'synthetic-test-model', prompt_version: 'synthetic-v1', extractor_version: 'test-v1', source_kind: 'package_image', coverage: 'unknown', warnings: [], raw_response_ref: null },
  completed_at: new Date().toISOString() });
test('PostgreSQL producer integration (isolated disposable database)', { skip: process.env.TEST_PG !== '1' }, async t => {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
  const env = { ...process.env, DB_NAME: `truthbite_test_${suffix}` };
  const maintenance = new Client({ ...dbConfig(env), database: 'postgres' });
  await maintenance.connect();
  let owner, pool;
  const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'truthbite-test-'));
  t.after(async () => {
    if (pool) await pool.end();
    if (owner) await owner.end();
    await maintenance.query(`DROP DATABASE IF EXISTS ${escapeIdentifier(env.DB_NAME)} WITH (FORCE)`);
    await maintenance.end();
    await fs.rm(storageDir, { recursive: true, force: true });
  });
  await setup(env);
  await setup(env); // Existing migration lineage is safe to run again.
  owner = new Client(dbConfig(env)); await owner.connect();
  pool = new Pool(dbConfig(env));
  await t.test('stores seven unchanged rows, queues once while worker is offline, retries are idempotent', async () => {
    const r = record(); const c = await pool.connect();
    try {
      assert.equal((await persistCompletedExtraction(c, r)).persistenceStatus, 'stored');
      assert.equal((await persistCompletedExtraction(c, r)).persistenceStatus, 'already_stored');
      const row = (await owner.query('SELECT e.payload,j.* FROM product_extractions e JOIN claim_verification_jobs j USING(extraction_id) WHERE e.extraction_id=$1', [r.extraction_id])).rows[0];
      assert.deepEqual(row.payload, fixture); assert.equal(row.job_id, r.extraction_id); assert.equal(row.status, 'pending');
      for (const key of ['scan_id', 'attempt_id', 'payload', 'image_evidence', 'extraction_metadata', 'completed_at']) {
        const changed = structuredClone(r);
        if (key.endsWith('_id')) changed[key] = randomUUID();
        else if (key === 'payload') changed.payload.brand = 'Changed';
        else if (key === 'completed_at') changed[key] = new Date(Date.now() + 10000).toISOString();
        else if (key === 'image_evidence') changed[key][0].sha256 = 'b'.repeat(64);
        else changed[key].model_id = 'Changed';
        await assert.rejects(persistCompletedExtraction(c, changed), /extraction_identity_conflict/);
      }
      const otherIdentity = { ...r, extraction_id: randomUUID() };
      await assert.rejects(persistCompletedExtraction(c, otherIdentity), /extraction_identity_conflict/);
    } finally { c.release(); }
  });
  await t.test('concurrent identical inserts yield one extraction and job', async () => {
    const r = record(); const a = await pool.connect(); const b = await pool.connect();
    try {
      const results = await Promise.all([persistCompletedExtraction(a, r), persistCompletedExtraction(b, r)]);
      assert.deepEqual(results.map(x => x.persistenceStatus).sort(), ['already_stored', 'stored']);
      assert.equal((await owner.query('SELECT count(*)::int AS n FROM claim_verification_jobs WHERE extraction_id=$1', [r.extraction_id])).rows[0].n, 1);
    } finally { a.release(); b.release(); }
  });
  await t.test('ambiguous commit retries retain the original identity and one job', async () => {
    const r = record(); const c = await pool.connect();
    let uncertain = true;
    const ambiguous = { query: async (sql, params) => {
      const result = await c.query(sql, params);
      if (sql === 'COMMIT' && uncertain) { uncertain = false; throw new Error('synthetic lost commit acknowledgement'); }
      return result;
    } };
    try {
      await assert.rejects(persistCompletedExtraction(ambiguous, r));
      const result = await persistCompletedExtraction(c, r);
      assert.equal(result.extractionId, r.extraction_id);
      assert.equal(result.persistenceStatus, 'already_stored');
      assert.equal((await owner.query('SELECT 1 FROM claim_verification_jobs WHERE extraction_id=$1', [r.extraction_id])).rowCount, 1);
    } finally { c.release(); }
  });
  await t.test('trigger failure rolls back extraction; explicit rollback removes extraction and job', async () => {
    const r = record(); const c = await pool.connect();
    try {
      await owner.query(`ALTER TABLE claim_verification_jobs ADD CONSTRAINT test_enqueue_failure CHECK (job_id <> '${r.extraction_id}'::uuid)`);
      await assert.rejects(persistCompletedExtraction(c, r));
      assert.equal((await c.query('SELECT 1 FROM product_extractions WHERE extraction_id=$1', [r.extraction_id])).rowCount, 0);
      await owner.query('ALTER TABLE claim_verification_jobs DROP CONSTRAINT test_enqueue_failure');
      await owner.query('BEGIN');
      await owner.query(`INSERT INTO product_extractions SELECT $1,scan_id,$2,producer,schema_version,market,payload,image_evidence,extraction_metadata,completed_at,created_at FROM product_extractions LIMIT 1`, [r.extraction_id, r.attempt_id]);
      await owner.query('ROLLBACK');
      assert.equal((await owner.query('SELECT 1 FROM claim_verification_jobs WHERE extraction_id=$1', [r.extraction_id])).rowCount, 0);
    } finally { c.release(); }
  });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1kAAAAASUVORK5CYII=', 'base64');
  const files = { front: [{ buffer: png }], back: [{ buffer: png }] };
  const config = { prompt: 'synthetic test prompt', model: 'test-model', apiKey: 'test', timeoutMs: 1000, maxOutputTokens: 1000, storageDir };
  await t.test('full producer preserves image hashes and retries database failure without a second Gemini call', async () => {
    let calls = 0; let failInsert = true;
    const flakyPool = { connect: async () => {
      const c = await pool.connect();
      return { query: (sql, params) => {
        if (sql.startsWith('INSERT INTO public.product_extractions') && failInsert) { failInsert = false; throw new Error('synthetic database failure'); }
        return c.query(sql, params);
      }, release: discard => c.release(discard) };
    } };
    const extract = createGemini(config, async () => { calls++; return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(fixture) }] } }] }); });
    const pipeline = createPipeline({ pool: flakyPool, config, extract });
    const attemptId = randomUUID();
    await assert.rejects(pipeline({ files, attemptId }));
    const result = await pipeline({ files, attemptId });
    assert.equal(result.persistenceStatus, 'stored');
    assert.equal((await pipeline({ files, attemptId })).persistenceStatus, 'already_stored');
    assert.equal(calls, 1);
    const row = (await owner.query('SELECT * FROM product_extractions WHERE extraction_id=$1', [result.extractionId])).rows[0];
    const { createHash } = require('node:crypto');
    assert.equal(row.image_evidence[0].sha256, createHash('sha256').update(png).digest('hex'));
    assert.equal(row.image_evidence.length, 2);
    assert.equal(row.extraction_metadata.coverage, 'unknown');
    assert(row.extraction_metadata.raw_response_ref.startsWith('local:'));
  });
  await t.test('invalid model output remains only in failed-attempt journal', async () => {
    const extract = createGemini(config, async () => Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{}' }] } }] }));
    const pipeline = createPipeline({ pool, config, extract });
    const attemptId = randomUUID();
    await assert.rejects(pipeline({ files, attemptId }), /invalid_extraction_contract/);
    assert.equal((await owner.query('SELECT state FROM pipeline_attempts WHERE attempt_id=$1', [attemptId])).rows[0].state, 'failed');
    assert.equal((await owner.query('SELECT 1 FROM product_extractions WHERE attempt_id=$1', [attemptId])).rowCount, 0);
    await assert.rejects(pipeline({ files, attemptId }), /attempt_failed_use_new_id/);
  });
});
