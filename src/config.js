'use strict';

const databaseUrl =
  process.env.DATABASE_URL ||
  'postgres://library:library@127.0.0.1:5432/library';

module.exports = {
  port: Number.parseInt(process.env.PORT, 10) || 3000,
  databaseUrl,
  testDatabaseUrl: process.env.TEST_DATABASE_URL || databaseUrl,
  autoMigrate: process.env.AUTO_MIGRATE !== 'false',
  autoSeed: process.env.AUTO_SEED !== 'false',
  defaultDueDays: 14,
  maxDueDays: 90,
  defaultListLimit: 50,
  maxListLimit: 100,
  seedCounts: {
    books: 250,
    copiesPerBook: 4,
    members: 500,
    returnedLoans: 14200,
    activeLoans: 800,
  },
};
