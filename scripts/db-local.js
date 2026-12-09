// Optional native PostgreSQL alternative to Docker; never uses an existing server data directory.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
require('../src/config');
const root = path.resolve(__dirname, '..');
function run(name, args, allowFailure = false) {
  const exe = name + (process.platform === 'win32' ? '.exe' : '');
  const result = spawnSync(exe, args, { stdio: 'ignore', windowsHide: true });
  if (result.error || result.status !== 0) {
    if (allowFailure) return false;
    throw new Error(`${name} failed. Check PostgreSQL tools are on PATH, port availability and storage/postgres.log.`);
  }
  return true;
}
function main() {
  if (!['127.0.0.1', 'localhost'].includes(process.env.DB_HOST)) throw new Error('Native setup is local only');
  const directory = path.join(root, 'storage', 'postgres-dev');
  const command = process.argv[2];
  if (command === 'stop') { run('pg_ctl', ['-D', directory, '-w', 'stop', '-m', 'fast']); return; }
  if (command !== 'start') throw new Error('Use start or stop');
  fs.mkdirSync(path.dirname(directory), { recursive: true });
  if (!fs.existsSync(path.join(directory, 'PG_VERSION'))) {
    if (!process.env.DB_USER || !process.env.DB_PASSWORD) throw new Error('Set DB_USER and DB_PASSWORD');
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'truthbite-pg-'));
    const passwordFile = path.join(tempDir, 'password');
    try {
      fs.writeFileSync(passwordFile, process.env.DB_PASSWORD, { mode: 0o600 });
      run('initdb', ['-D', directory, '-U', process.env.DB_USER, '--pwfile', passwordFile, '--auth=scram-sha-256', '--encoding=UTF8', '--locale=C']);
    } finally {
      fs.unlinkSync(passwordFile);
      fs.rmdirSync(tempDir);
    }
  }
  if (!run('pg_ctl', ['-D', directory, 'status'], true)) {
    const port = Number(process.env.DB_PORT || 5433);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid DB_PORT');
    run('pg_ctl', ['-D', directory, '-l', path.join(root, 'storage', 'postgres.log'), '-o', `-h 127.0.0.1 -p ${port}`, '-w', 'start']);
  }
  console.log('Local PostgreSQL is running. Run npm run db:setup.');
}
try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
