const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const fixture = require('./fixtures/synthetic-extraction.json');
const { validatePayload, validateRecord, observationWarnings } = require('../src/schema');
const { createGemini } = require('../src/gemini');
const { createApp } = require('../src/app');
const { identifyImages } = require('../src/pipeline');
const clone = () => structuredClone(fixture);
test('contract preserves zero, null, duplicate claims and variable nutrient rows', () => {
  for (const count of [0, 1, 7, 14]) {
    const p = clone();
    p.nutrition.nutriments = [...p.nutrition.nutriments, ...p.nutrition.nutriments].slice(0, count);
    p.quantity = 0;
    p.brand = null;
    p.claims = ['NO SUGAR', 'NO SUGAR'];
    assert.equal(validatePayload(p), p);
  }
});
test('contract rejects missing/extra keys, blanks, null arrays, numeric strings and nonfinite values', () => {
  const mutations = [p => delete p.brand, p => p.extra = true, p => p.claims = null,
    p => p.claims = [' '], p => p.brand = '', p => p.quantity = '8', p => p.quantity = Infinity,
    p => p.quantity = NaN, p => p.nutrition.nutriments[0].raw_values.extra = 1,
    p => p.nutrition.nutriments[0].raw_values.arithmetic_operator = '>'];
  for (const mutate of mutations) { const p = clone(); mutate(p); assert.throws(() => validatePayload(p), /invalid_extraction_contract/); }
});
test('semantic problems are warned and observations remain unchanged', () => {
  const p = clone();
  p.nutrition.nutriments[0].per_100g = -1;
  p.nutrition.nutriments.push(structuredClone(p.nutrition.nutriments[0]));
  p.nutrition.nutriments[4].per_100g = 99;
  const before = structuredClone(p);
  validatePayload(p);
  const warnings = observationWarnings(p);
  assert(warnings.some(w => w.startsWith('negative_nutrient')));
  assert(warnings.some(w => w.startsWith('duplicate_nutrient')));
  assert(warnings.some(w => w.startsWith('added_sugars_exceed_total')));
  assert.deepEqual(p, before);
});
test('envelope rejects unknown source, invalid image hashes and incomplete provenance', () => {
  const record = { extraction_id: randomUUID(), scan_id: randomUUID(), attempt_id: randomUUID(),
    producer: 'module-data-pipeline', schema_version: 'truthbite.extraction.v1', market: 'IN', payload: clone(),
    image_evidence: [{ image_id: randomUUID(), side: 'front', storage_ref: 'local:synthetic/image', sha256: 'a'.repeat(64) }],
    extraction_metadata: { provider: 'google', model_id: 'synthetic', prompt_version: 'test-v1', extractor_version: 'test-v1', source_kind: 'package_image', coverage: 'unknown', warnings: [], raw_response_ref: null },
    completed_at: new Date().toISOString() };
  assert.equal(validateRecord(record), record);
  for (const mutate of [r => r.schema_version = 'unknown', r => r.image_evidence = [],
    r => r.image_evidence[0].sha256 = 'made-up', r => r.image_evidence[0].storage_ref = 'https://example.com/public.jpg',
    r => r.extraction_metadata.source_kind = 'off', r => delete r.extraction_metadata.model_id]) {
    const changed = structuredClone(record); mutate(changed);
    assert.throws(() => validateRecord(changed), /invalid_extraction_contract/);
  }
});
const config = { model: 'test-model', apiKey: 'test-secret', prompt: 'extract', timeoutMs: 1000, maxOutputTokens: 1000 };
const images = [{ side: 'front', mime: 'image/png', buffer: Buffer.from('image bytes') }, { side: 'back', mime: 'image/jpeg', buffer: Buffer.from('other bytes') }];
test('Gemini POST contains exact base64 bytes, schema and prompt; stores raw response', async () => {
  const raw = JSON.stringify({ modelVersion: 'actual-test-model', candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(fixture) }] } }] });
  const extract = createGemini(config, async (url, request) => {
    assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/models/test-model:generateContent');
    assert.equal(request.method, 'POST');
    assert.equal(request.headers['x-goog-api-key'], 'test-secret');
    const body = JSON.parse(request.body);
    assert.equal(body.systemInstruction.parts[0].text, 'extract');
    const parts = body.contents[0].parts.filter(p => p.inlineData);
    assert.equal(parts.length, 2);
    parts.forEach((p, i) => assert.deepEqual(Buffer.from(p.inlineData.data, 'base64'), images[i].buffer));
    assert.equal(body.generationConfig.responseMimeType, 'application/json');
    return new Response(raw);
  });
  const result = await extract(images, async actual => { assert.equal(actual, raw); return 'protected:response'; });
  assert.deepEqual(result.payload, fixture);
  assert.equal(result.model, 'actual-test-model');
  assert.equal(result.rawRef, 'protected:response');
});
test('Gemini rejects provider failure, malformed output, truncation and timeout', async () => {
  for (const raw of ['not json', JSON.stringify({ candidates: [{ finishReason: 'MAX_TOKENS' }] }),
    JSON.stringify({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{}' }] } }] })]) {
    await assert.rejects(createGemini(config, async () => new Response(raw))(images, async () => 'ref'));
  }
  await assert.rejects(createGemini(config, async () => new Response('{}', { status: 429 }))(images, async () => 'ref'), /gemini_rate_limited/);
  await assert.rejects(createGemini(config, async () => { throw new DOMException('timeout', 'TimeoutError'); })(images, async () => 'ref'), /gemini_timeout/);
});
test('image detection rejects arbitrary bytes despite image MIME label', async () => {
  await assert.rejects(identifyImages({ front: [{ buffer: Buffer.from('fake PNG') }], back: [{ buffer: Buffer.from('fake PNG') }] }), /unsupported_image_type/);
});
test('HTTP accepts exactly front/back, enforces file limits and sanitizes errors', async t => {
  let called = 0;
  const server = createApp({ maxImageBytes: 100, pipeline: async input => {
    called++;
    assert(input.files.front && input.files.back);
    return { persistenceStatus: 'stored', attemptId: input.attemptId };
  } }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/api/extractions`;
  const form = () => { const f = new FormData(); f.set('front', new Blob(['abc']), 'front.png'); f.set('back', new Blob(['def']), 'back.png'); return f; };
  const key = randomUUID();
  const ok = await fetch(url, { method: 'POST', headers: { 'Idempotency-Key': key }, body: form() });
  assert.equal(ok.status, 201);
  assert.equal((await ok.json()).attemptId, key);
  const extra = form(); extra.set('other', new Blob(['ghi']), 'other.png');
  assert.equal((await fetch(url, { method: 'POST', body: extra })).status, 400);
  const large = form(); large.set('front', new Blob(['x'.repeat(101)]), 'big.png');
  assert.equal((await fetch(url, { method: 'POST', body: large })).status, 413);
  const unknown = form(); unknown.set('prompt', 'client prompt');
  assert.equal((await fetch(url, { method: 'POST', body: unknown })).status, 400);
  assert.equal(called, 1);
});
