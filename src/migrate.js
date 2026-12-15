'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createPool, withTransaction } = require('./db');

const MIGRATIONS_DIR = path.join(__dirname, '..', 'migrations');

async function runMigrations(pool, { upTo = null } = {}) {
  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql') && (!upTo || f <= upTo))
    .sort();

  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  const { rows } = await pool.query('SELECT filename FROM schema_migrations');
  const applied = new Set(rows.map((r) => r.filename));
  const appliedNow = [];

  for (const filename of files) {
    if (applied.has(filename)) continue;

    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, filename), 'utf8');
    await withTransaction(pool, async (client) => {
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [filename]);
    });
    appliedNow.push(filename);
  }

  return appliedNow;
}

if (require.main === module) {
  (async () => {
    const pool = createPool();
    try {
      const applied = await runMigrations(pool);
      console.log(
        applied.length ? `Applied migrations: ${applied.join(', ')}` : 'Migrations up to date.'
      );
    } finally {
      await pool.end();
    }
  })().catch((err) => {
    console.error('Migration failed:', err.message);
    process.exit(1);
  });
}

module.exports = { runMigrations };
