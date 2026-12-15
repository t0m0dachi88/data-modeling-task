'use strict';

const { Pool } = require('pg');
const config = require('./config');

const SAFE_SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;

function assertValidSchema(schema, allowPublic = true) {
  if (!SAFE_SCHEMA_RE.test(schema) || (!allowPublic && schema === 'public')) {
    throw new Error(`Invalid PostgreSQL schema name: ${schema}`);
  }
}

function createPool({ connectionString = config.databaseUrl, schema = 'public', max = 15 } = {}) {
  assertValidSchema(schema, true);

  return new Pool({
    connectionString,
    max,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
    ...(schema !== 'public' ? { options: `-c search_path=${schema}` } : {}),
  });
}

async function withTransaction(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function runAdminSchemaSql(baseUrl, schemaName, statements) {
  assertValidSchema(schemaName, false);
  const adminPool = createPool({ connectionString: baseUrl, max: 2 });
  try {
    for (const sql of statements) {
      await adminPool.query(sql);
    }
  } finally {
    await adminPool.end();
  }
}

async function createIsolatedSchema(baseUrl, schemaName) {
  await runAdminSchemaSql(baseUrl, schemaName, [
    `DROP SCHEMA IF EXISTS ${schemaName} CASCADE`,
    `CREATE SCHEMA ${schemaName}`,
  ]);
  return createPool({ connectionString: baseUrl, schema: schemaName });
}

async function dropIsolatedSchema(baseUrl, schemaName) {
  await runAdminSchemaSql(baseUrl, schemaName, [
    `DROP SCHEMA IF EXISTS ${schemaName} CASCADE`,
  ]);
}

module.exports = {
  createPool,
  withTransaction,
  createIsolatedSchema,
  dropIsolatedSchema,
};
