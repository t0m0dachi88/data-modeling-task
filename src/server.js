'use strict';

const config = require('./config');
const { createPool } = require('./db');
const { runMigrations } = require('./migrate');
const { seedDatabase } = require('./seed');
const { createLibraryStore } = require('./store');
const { createApp } = require('./app');

async function startServer() {
  const pool = createPool();

  if (config.autoMigrate) {
    const applied = await runMigrations(pool);
    if (applied.length > 0) {
      console.log('Applied migrations:', applied.join(', '));
    }
  }

  if (config.autoSeed) {
    const counts = await seedDatabase(pool, config.seedCounts, { reset: false });
    console.log(
      `PostgreSQL ready: ${counts.books} books, ${counts.copies} copies, ${counts.members} members, ${counts.loans} loans (${counts.activeLoans} active)`
    );
  }

  const store = createLibraryStore(pool);
  const app = createApp(store);

  const server = app.listen(config.port, () => {
    console.log(`Library loans service listening on http://localhost:${config.port}`);
  });

  const shutdown = (signal) => {
    console.log(`Received ${signal}, shutting down...`);
    server.close(async () => {
      await store.close();
      process.exit(0);
    });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  return { server, store };
}

if (require.main === module) {
  startServer().catch((err) => {
    console.error('Failed to start server:', err.message);
    process.exit(1);
  });
}

module.exports = { startServer };
