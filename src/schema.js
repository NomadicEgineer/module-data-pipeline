const Ajv = require('ajv');
const { PipelineError } = require('./errors');
const object = (properties) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const text = { type: ['string', 'null'], pattern: '\\S' };
const number = { type: ['number', 'null'] };
const strings = { type: 'array', items: { type: 'string', pattern: '\\S' } };
const payloadSchema = object({
  product_name: text, brand: text, quantity: number, quantity_unit: text,
  ingredients_raw_text: text, allergens_raw: strings, additives_raw: strings,
  labels_raw: strings, claims: strings,
  nutrition: object({ basis_raw: text, serving_size: number, serving_unit: text,
    nutriments: { type: 'array', items: object({ name_raw: text, unit: text,
      per_100g: number, per_serving: number, rda_percent: number,
      raw_values: object({ per_100g: text, per_serving: text, rda_percent: text,
        arithmetic_operator: { type: 'string', enum: ['==', '<'] } }) }) } })
});
const ajv = new Ajv({ strict: true, allowUnionTypes: true, allErrors: true });
const validate = ajv.compile(payloadSchema);
const id = { type: 'string', pattern: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$' };
const nonblank = { type: 'string', pattern: '\\S' };
const reference = { type: 'string', pattern: '^(?![hH][tT][tT][pP][sS]?://)\\S+$' };
const recordSchema = object({
  extraction_id: id, scan_id: id, attempt_id: id,
  producer: { const: 'module-data-pipeline' }, schema_version: { const: 'truthbite.extraction.v1' },
  market: { const: 'IN' }, payload: payloadSchema,
  image_evidence: { type: 'array', minItems: 1, items: object({ image_id: id,
    side: { enum: ['front', 'back', 'detail'] }, storage_ref: reference,
    sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' } }) },
  extraction_metadata: object({ provider: { const: 'google' }, model_id: nonblank,
    prompt_version: nonblank, extractor_version: nonblank, source_kind: { const: 'package_image' },
    coverage: { enum: ['unknown', 'partial', 'complete'] }, warnings: strings,
    raw_response_ref: { anyOf: [reference, { type: 'null' }] } }),
  completed_at: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?(Z|[+-]\\d{2}:\\d{2})$' }
});
const validateEnvelope = ajv.compile(recordSchema);
function validateRecord(record) {
  if (!validateEnvelope(record) || !Number.isFinite(Date.parse(record.completed_at))) throw new PipelineError('invalid_extraction_contract', 502);
  return record;
}
function validatePayload(payload) {
  if (!validate(payload)) throw new PipelineError('invalid_extraction_contract', 502);
  return payload;
}
function observationWarnings(payload) {
  const warnings = [];
  const seen = new Set();
  for (const [i, row] of payload.nutrition.nutriments.entries()) {
    if (['per_100g', 'per_serving', 'rda_percent'].some(k => row[k] !== null && row[k] < 0)) warnings.push(`negative_nutrient:/nutrition/nutriments/${i}`);
    const name = row.name_raw?.trim().toLowerCase();
    if (name && seen.has(name)) warnings.push(`duplicate_nutrient:/nutrition/nutriments/${i}`);
    if (name) seen.add(name);
    if (row.raw_values.arithmetic_operator === '<') warnings.push(`bounded_value:/nutrition/nutriments/${i}`);
    for (const k of ['per_100g', 'per_serving', 'rda_percent']) {
      if (/trace|n\/a/i.test(row.raw_values[k] || '')) warnings.push(`unquantified_value:/nutrition/nutriments/${i}/${k}`);
    }
  }
  const rows = payload.nutrition.nutriments;
  for (const field of ['per_100g', 'per_serving']) {
    const added = rows.filter(r => /^added sugars?$/i.test(r.name_raw || ''));
    const total = rows.filter(r => /^total sugars?$/i.test(r.name_raw || ''));
    if (added.some(a => total.some(t => a.unit === t.unit && a[field] !== null && t[field] !== null && a[field] > t[field]))) warnings.push(`added_sugars_exceed_total:${field}`);
  }
  if (!payload.nutrition.basis_raw) warnings.push('unknown_nutrition_basis');
  if (payload.nutrition.serving_size !== null && !payload.nutrition.serving_unit) warnings.push('missing_serving_unit');
  return warnings;
}
module.exports = { payloadSchema, validatePayload, validateRecord, observationWarnings };
