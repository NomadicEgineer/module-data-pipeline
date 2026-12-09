const { PipelineError } = require('./errors');
const { validateRecord } = require('./schema');
const insert = `INSERT INTO public.product_extractions
  (extraction_id, scan_id, attempt_id, producer, schema_version, market, payload, image_evidence, extraction_metadata, completed_at)
  VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9::jsonb,$10)
  ON CONFLICT DO NOTHING RETURNING extraction_id`;
const values = r => [r.extraction_id, r.scan_id, r.attempt_id, r.producer, r.schema_version, r.market,
  JSON.stringify(r.payload), JSON.stringify(r.image_evidence), JSON.stringify(r.extraction_metadata), r.completed_at];
async function persistCompletedExtraction(client, record) {
  validateRecord(record);
  const params = values(record);
  await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
  try {
    const inserted = await client.query(insert, params);
    let persistenceStatus = 'stored';
    if (!inserted.rowCount) {
      const result = await client.query(`SELECT extraction_id,
        (extraction_id=$1::uuid AND scan_id=$2::uuid AND attempt_id=$3::uuid AND producer=$4
         AND schema_version=$5 AND market=$6 AND payload=$7::jsonb AND image_evidence=$8::jsonb
         AND extraction_metadata=$9::jsonb AND completed_at=$10::timestamptz) AS identical
        FROM public.product_extractions WHERE extraction_id=$1::uuid OR (producer=$4 AND attempt_id=$3::uuid)`, params);
      if (result.rowCount !== 1 || !result.rows[0].identical) throw new PipelineError('extraction_identity_conflict', 409);
      persistenceStatus = 'already_stored';
    }
    await client.query('COMMIT');
    return { extractionId: record.extraction_id, scanId: record.scan_id,
      attemptId: record.attempt_id, verificationJobId: record.extraction_id, persistenceStatus };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  }
}
module.exports = { persistCompletedExtraction };
