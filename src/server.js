const { Pool } = require('pg');
const { loadConfig } = require('./config');
const { createGemini } = require('./gemini');
const { createPipeline } = require('./pipeline');
const { createApp } = require('./app');
async function main() {
  const config = loadConfig();
  const pool = new Pool(config.db);
  pool.on('error', () => console.error('PostgreSQL connection lost'));
  try {
    await pool.query('SELECT extraction_id FROM public.product_extractions LIMIT 0');
    await pool.query('SELECT attempt_id FROM public.pipeline_attempts LIMIT 0');
    const pipeline = createPipeline({ pool, config, extract: createGemini(config) });
    const server = createApp({ pipeline, maxImageBytes: config.maxImageBytes }).listen(config.port, config.host, () => {
      console.log(`Data pipeline listening at http://${config.host}:${config.port}`);
    });
    server.on('error', () => { console.error('HTTP listener failed'); pool.end(); process.exitCode = 1; });
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
      server.close(async () => { await pool.end(); });
      setTimeout(() => process.exit(1), 10000).unref();
    });
  } catch (error) { await pool.end(); throw error; }
}
main().catch(() => { console.error('Startup failed. Check .env, PostgreSQL availability and npm run db:setup.'); process.exitCode = 1; });
