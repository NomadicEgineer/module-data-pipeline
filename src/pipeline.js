const { randomUUID, createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { PipelineError } = require('./errors');
const { observationWarnings, validateRecord } = require('./schema');
const { persistCompletedExtraction } = require('./repository');
const hash = value => createHash('sha256').update(value).digest('hex');
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
async function identifyImages(files) {
  if (!files?.front?.[0] || !files?.back?.[0]) throw new PipelineError('front_and_back_images_required', 400);
  const { fileTypeFromBuffer } = await import('file-type');
  return Promise.all(['front', 'back'].map(async side => {
    const buffer = files[side][0].buffer;
    let type;
    try { type = await fileTypeFromBuffer(buffer); } catch { /* Invalid/truncated file. */ }
    if (!type || !['image/jpeg', 'image/png', 'image/webp'].includes(type.mime)) throw new PipelineError('unsupported_image_type', 415);
    return { side, buffer, mime: type.mime, sha256: hash(buffer) };
  }));
}
function createPipeline({ pool, config, extract }) {
  const promptVersion = `sha256:${hash(config.prompt)}`;
  // Hash deployed source + prompt, rather than recording an explanatory placeholder.
  const fsSync = require('node:fs');
  const codeHash = createHash('sha256');
  for (const name of fsSync.readdirSync(__dirname).filter(n => n.endsWith('.js')).sort()) {
    codeHash.update(name).update(fsSync.readFileSync(path.join(__dirname, name)));
  }
  const extractorVersion = `sha256:${codeHash.digest('hex')}`;
  return async ({ files, attemptId = randomUUID(), scanId }) => {
    if (!uuid(attemptId) || (scanId !== undefined && !uuid(scanId))) throw new PipelineError('invalid_uuid', 400);
    attemptId = attemptId.toLowerCase();
    scanId = scanId?.toLowerCase();
    const images = await identifyImages(files);
    const request = { scanId: scanId || null, images: images.map(({ side, sha256 }) => ({ side, sha256 })),
      model: config.model, promptVersion, extractorVersion };
    const fingerprint = hash(JSON.stringify(request));
    const client = await pool.connect();
    let locked = false;
    let discard = false;
    try {
      // Session lock serializes identical retries across HTTP processes without an open transaction during Gemini.
      const lock = await client.query('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked', [attemptId]);
      if (!lock.rows[0].locked) throw new PipelineError('attempt_in_progress', 409);
      locked = true;
      let attempt = (await client.query('SELECT * FROM public.pipeline_attempts WHERE attempt_id=$1', [attemptId])).rows[0];
      if (attempt) {
        if (attempt.fingerprint !== fingerprint) throw new PipelineError('extraction_identity_conflict', 409);
        if (attempt.record) return await persistCompletedExtraction(client, attempt.record);
        if (attempt.state === 'processing') {
          await client.query("UPDATE public.pipeline_attempts SET state='failed', error_code='interrupted_model_attempt', updated_at=now() WHERE attempt_id=$1", [attemptId]);
        }
        throw new PipelineError('attempt_failed_use_new_id', 409);
      }
      const extractionId = randomUUID();
      const resolvedScanId = scanId || randomUUID();
      await client.query(`INSERT INTO public.pipeline_attempts(attempt_id, scan_id, extraction_id, fingerprint, state)
        VALUES ($1,$2,$3,$4,'processing')`, [attemptId, resolvedScanId, extractionId, fingerprint]);
      let record;
      try {
        const directory = path.join(config.storageDir, attemptId);
        await fs.mkdir(directory, { recursive: true, mode: 0o700 });
        const evidence = [];
        for (const image of images) {
          const imageId = randomUUID();
          await fs.writeFile(path.join(directory, imageId), image.buffer, { flag: 'wx', mode: 0o600 });
          evidence.push({ image_id: imageId, side: image.side,
            storage_ref: `local:${attemptId}/${imageId}`, sha256: image.sha256 });
        }
        await client.query('UPDATE public.pipeline_attempts SET image_evidence=$2::jsonb WHERE attempt_id=$1', [attemptId, JSON.stringify(evidence)]);
        const result = await extract(images, async raw => {
          await fs.writeFile(path.join(directory, 'provider-response.json'), raw, { flag: 'wx', mode: 0o600 });
          const ref = `local:${attemptId}/provider-response.json`;
          await client.query('UPDATE public.pipeline_attempts SET raw_response_ref=$2 WHERE attempt_id=$1', [attemptId, ref]);
          return ref;
        });
        record = { extraction_id: extractionId, scan_id: resolvedScanId, attempt_id: attemptId,
          producer: 'module-data-pipeline', schema_version: 'truthbite.extraction.v1', market: 'IN',
          payload: result.payload, image_evidence: evidence,
          extraction_metadata: { provider: 'google', model_id: result.model, prompt_version: promptVersion,
            extractor_version: extractorVersion, source_kind: 'package_image', coverage: 'unknown',
            warnings: observationWarnings(result.payload), raw_response_ref: result.rawRef },
          completed_at: new Date().toISOString() };
        validateRecord(record);
        // Durable before final insertion: a database retry must reuse the exact completed snapshot.
        await client.query("UPDATE public.pipeline_attempts SET state='ready', record=$2::jsonb, updated_at=now() WHERE attempt_id=$1", [attemptId, JSON.stringify(record)]);
      } catch (error) {
        await client.query("UPDATE public.pipeline_attempts SET state='failed', error_code=$2, updated_at=now() WHERE attempt_id=$1 AND record IS NULL",
          [attemptId, error instanceof PipelineError ? error.code : 'attempt_processing_failed']).catch(() => {});
        throw error;
      }
      return await persistCompletedExtraction(client, record);
    } finally {
      if (locked) {
        try { await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [attemptId]); }
        catch { discard = true; }
      }
      client.release(discard);
    }
  };
}
module.exports = { createPipeline, identifyImages, uuid };
