const path = require('node:path');
const fs = require('node:fs');
require('dotenv').config({ path: path.resolve(__dirname, '../.env'), quiet: true });
const root = path.resolve(__dirname, '..');
function integer(value, fallback, min, max) {
  const n = Number(value ?? fallback);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error('Invalid numeric configuration');
  return n;
}
function dbConfig(env = process.env) {
  for (const key of ['DB_HOST', 'DB_NAME', 'DB_USER', 'DB_PASSWORD']) {
    if (!env[key]) throw new Error(`Missing ${key}`);
  }
  return { host: env.DB_HOST, port: integer(env.DB_PORT, 5432, 1, 65535), database: env.DB_NAME,
    user: env.DB_USER, password: env.DB_PASSWORD,
    connectionTimeoutMillis: 5000, max: 10, application_name: 'truthbite-data-pipeline' };
}
function loadConfig(env = process.env) {
  if (!env.GEMINI_API_KEY) throw new Error('Set GEMINI_API_KEY in .env');
  if (!/^[a-zA-Z0-9._-]+$/.test(env.GEMINI_MODEL || '')) throw new Error('Set a valid GEMINI_MODEL');
  return { host: env.HOST || '127.0.0.1', port: integer(env.PORT, 3003, 1, 65535),
    model: env.GEMINI_MODEL, apiKey: env.GEMINI_API_KEY,
    timeoutMs: integer(env.GEMINI_TIMEOUT_MS, 60000, 100, 300000),
    maxOutputTokens: integer(env.GEMINI_MAX_OUTPUT_TOKENS, 8192, 1, 65536),
    maxImageBytes: integer(env.MAX_IMAGE_BYTES, 5242880, 1, 5242880),
    storageDir: path.resolve(root, env.STORAGE_DIR || 'storage'),
    prompt: fs.readFileSync(path.resolve(root, env.EXTRACTION_PROMPT_FILE || 'prompts/package-extraction.v1.txt'), 'utf8'),
    db: dbConfig(env) };
}
module.exports = { loadConfig, dbConfig };
