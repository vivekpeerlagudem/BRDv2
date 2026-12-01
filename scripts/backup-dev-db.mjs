// Backs up the development database (crm_dev) with pg_dump into .data/backups/ before a migration or reseed.
// Reads DATABASE_URL_MIGRATOR (or DATABASE_URL) from .env.local; the connection string is never printed.
//   node scripts/backup-dev-db.mjs
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

if (existsSync('.env.local')) process.loadEnvFile('.env.local');
const url = process.env.DATABASE_URL_MIGRATOR ?? process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL_MIGRATOR is not set in .env.local');
const bin = process.env.PG_DUMP ?? 'C:/Program Files/PostgreSQL/19/bin/pg_dump.exe';
const dir = join(process.env.BACKUP_DIR ?? '.data', 'backups');
mkdirSync(dir, { recursive: true });
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
const file = join(dir, `crm_dev-${stamp}.sql`);
const r = spawnSync(bin, ['--no-owner', '--file', file, '--dbname', url], { stdio: ['ignore', 'ignore', 'pipe'] });
if (r.status !== 0) {
  console.error(`pg_dump failed (exit ${r.status}): ${String(r.stderr).replace(/postgres(ql)?:\/\/\S+/g, '[url]').slice(0, 300)}`);
  process.exit(1);
}
console.log(`backup written: ${file}`);
