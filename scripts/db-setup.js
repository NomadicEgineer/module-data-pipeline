const path = require('node:path');
const { Client, escapeIdentifier } = require('pg');
const { dbConfig } = require('../src/config');
async function setup(env = process.env) {
  const connection = dbConfig(env);
  const bootstrap = new Client({ ...connection, database: 'postgres' });
  await bootstrap.connect();
  try {
    if (!(await bootstrap.query('SELECT 1 FROM pg_database WHERE datname=$1', [env.DB_NAME])).rowCount) {
      await bootstrap.query(`CREATE DATABASE ${escapeIdentifier(env.DB_NAME)}`);
    }
  } finally { await bootstrap.end(); }
  const client = new Client(connection);
  await client.connect();
  try {
    const { runner } = await import('node-pg-migrate');
    // Shared tables ALWAYS use the claim module's existing migration lineage.
    await runner({ dbClient: client, dir: path.resolve(__dirname, '../../module-claim-verification-system/migrations'),
      direction: 'up', migrationsTable: 'pgmigrations', singleTransaction: true });
    await runner({ dbClient: client, dir: path.resolve(__dirname, '../migrations'),
      direction: 'up', migrationsTable: 'pipeline_migrations', singleTransaction: true });
    console.log('Shared schema, atomic queue trigger and pipeline journal are ready.');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { await client.end(); }
}
if (require.main === module) setup().catch(() => { console.error('Database setup failed. Check DB_USER/DB_PASSWORD, database/schema privileges and sibling claim migrations.'); process.exitCode = 1; });
module.exports = { setup };
