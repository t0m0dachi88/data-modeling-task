'use strict';

const config = require('./config');
const { createIsolatedSchema, dropIsolatedSchema } = require('./db');
const { runMigrations } = require('./migrate');
const { seedDatabase } = require('./seed');
const { ACTIVE_LOANS_FOR_MEMBER_SQL, createLibraryStore } = require('./store');
const { createApp } = require('./app');

function summarize(samplesMs) {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const avg = sum / sorted.length;
  const p50 = sorted[Math.floor(sorted.length * 0.5)];
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
  const max = sorted[sorted.length - 1];
  return { avg, p50, p95, max };
}

async function explainAnalyze(pool, memberId = 1) {
  const { rows } = await pool.query(
    `EXPLAIN (ANALYZE, BUFFERS) ${ACTIVE_LOANS_FOR_MEMBER_SQL}`,
    [memberId]
  );
  return rows.map((r) => r['QUERY PLAN']).join('\n');
}

async function measureQuery(pool, iterations = 100) {
  // Warmup
  for (let i = 1; i <= 10; i++) {
    await pool.query(ACTIVE_LOANS_FOR_MEMBER_SQL, [i]);
  }
  const samples = [];
  for (let i = 0; i < iterations; i++) {
    const memberId = (i % 500) + 1;
    const t0 = performance.now();
    await pool.query(ACTIVE_LOANS_FOR_MEMBER_SQL, [memberId]);
    samples.push(performance.now() - t0);
  }
  return summarize(samples);
}

async function measureHttpEndpoint(pool, requests = 50) {
  const store = createLibraryStore(pool);
  const app = createApp(store);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Warmup
    await fetch(`${baseUrl}/members/1/loans`);

    const samples = [];
    for (let i = 0; i < requests; i++) {
      const memberId = (i % 50) + 1;
      const t0 = performance.now();
      const res = await fetch(`${baseUrl}/members/${memberId}/loans`);
      await res.json();
      samples.push(performance.now() - t0);
    }
    return summarize(samples);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function fmt(n) {
  return `${n.toFixed(3)} ms`;
}

async function runBenchmark() {
  const schema = 'library_benchmark';
  const pool = await createIsolatedSchema(config.databaseUrl, schema);

  try {
    // Apply only 001_initial_schema.sql (BEFORE the active-member-loans index).
    await runMigrations(pool, { upTo: '001_initial_schema.sql' });
    const counts = await seedDatabase(pool, config.seedCounts, { reset: true });

    console.log('=== Dataset (PostgreSQL) ===');
    console.log(
      `books=${counts.books}, copies=${counts.copies}, members=${counts.members}, loans=${counts.loans} (active=${counts.activeLoans})`
    );

    const planBefore = await explainAnalyze(pool, 1);
    const sqlBefore = await measureQuery(pool, 100);
    const httpBefore = await measureHttpEndpoint(pool, 50);

    console.log('\n=== BEFORE INDEX (migration 001 only) ===');
    console.log('EXPLAIN (ANALYZE, BUFFERS):');
    console.log(planBefore);
    console.log(
      `SQL  (100 runs): avg=${fmt(sqlBefore.avg)}, p50=${fmt(sqlBefore.p50)}, p95=${fmt(sqlBefore.p95)}, max=${fmt(sqlBefore.max)}`
    );
    console.log(
      `HTTP ( 50 runs): avg=${fmt(httpBefore.avg)}, p50=${fmt(httpBefore.p50)}, p95=${fmt(httpBefore.p95)}, max=${fmt(httpBefore.max)}`
    );

    // Apply 002_add_active_loans_index.sql and refresh visibility map + statistics.
    await runMigrations(pool);
    await pool.query('VACUUM ANALYZE books, copies, members, loans');

    const planAfter = await explainAnalyze(pool, 1);
    const sqlAfter = await measureQuery(pool, 100);
    const httpAfter = await measureHttpEndpoint(pool, 50);

    console.log('\n=== AFTER INDEX (with migration 002: idx_loans_member_active_borrowed) ===');
    console.log('EXPLAIN (ANALYZE, BUFFERS):');
    console.log(planAfter);
    console.log(
      `SQL  (100 runs): avg=${fmt(sqlAfter.avg)}, p50=${fmt(sqlAfter.p50)}, p95=${fmt(sqlAfter.p95)}, max=${fmt(sqlAfter.max)}`
    );
    console.log(
      `HTTP ( 50 runs): avg=${fmt(httpAfter.avg)}, p50=${fmt(httpAfter.p50)}, p95=${fmt(httpAfter.p95)}, max=${fmt(httpAfter.max)}`
    );

    const speedup = sqlBefore.avg / Math.max(sqlAfter.avg, 0.0001);
    console.log(`\nSQL average speedup: ${speedup.toFixed(1)}x`);
  } finally {
    await pool.end();
    await dropIsolatedSchema(config.databaseUrl, schema);
  }
}

runBenchmark().catch((err) => {
  console.error('Benchmark failed:', err.message);
  process.exit(1);
});
