'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const config = require('../src/config');
const { createIsolatedSchema, dropIsolatedSchema } = require('../src/db');
const { runMigrations } = require('../src/migrate');
const { seedDatabase, getTableCounts } = require('../src/seed');
const { ACTIVE_LOANS_FOR_MEMBER_SQL, createLibraryStore } = require('../src/store');
const { createApp } = require('../src/app');

const TEST_SCHEMA = 'library_test';

function startTestServer(pool) {
  const store = createLibraryStore(pool);
  const app = createApp(store);
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        server,
        store,
      });
    });
  });
}

describe('Library Loans Service (PostgreSQL, 15,000-loan dataset)', () => {
  let pool;
  let ctx;

  before(async () => {
    pool = await createIsolatedSchema(config.testDatabaseUrl, TEST_SCHEMA);
    await runMigrations(pool);
    await seedDatabase(pool, config.seedCounts, { reset: true });
    ctx = await startTestServer(pool);
  });

  after(async () => {
    if (ctx) {
      await new Promise((resolve) => ctx.server.close(resolve));
    }
    if (pool) {
      await pool.end();
    }
    await dropIsolatedSchema(config.testDatabaseUrl, TEST_SCHEMA);
  });

  describe('Schema, Foreign Keys, and Seeding', () => {
    it('defines 4 related tables with enforced foreign keys', async () => {
      const fkRes = await pool.query(
        `SELECT
           tc.table_name,
           kcu.column_name,
           ccu.table_name AS foreign_table_name
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu
           ON tc.constraint_name = kcu.constraint_name
          AND tc.table_schema = kcu.table_schema
         JOIN information_schema.constraint_column_usage ccu
           ON ccu.constraint_name = tc.constraint_name
          AND ccu.table_schema = tc.table_schema
         WHERE tc.constraint_type = 'FOREIGN KEY'
           AND tc.table_schema = $1`,
        [TEST_SCHEMA]
      );

      const fks = fkRes.rows;
      assert.ok(
        fks.some(
          (r) =>
            r.table_name === 'copies' &&
            r.column_name === 'book_id' &&
            r.foreign_table_name === 'books'
        )
      );
      assert.ok(
        fks.some(
          (r) =>
            r.table_name === 'loans' &&
            r.column_name === 'copy_id' &&
            r.foreign_table_name === 'copies'
        )
      );
      assert.ok(
        fks.some(
          (r) =>
            r.table_name === 'loans' &&
            r.column_name === 'member_id' &&
            r.foreign_table_name === 'members'
        )
      );

      // Direct SQL insert violating FK must be rejected by PostgreSQL (code 23503).
      await assert.rejects(
        () =>
          pool.query(
            `INSERT INTO loans (copy_id, member_id, borrowed_at, due_at)
             VALUES ($1, $2, NOW(), NOW() + INTERVAL '14 days')`,
            [999999, 1]
          ),
        (err) => err.code === '23503'
      );
    });

    it('seeds at least 10,000 loans (15,000 loans across books, copies, and members)', async () => {
      const counts = await getTableCounts(pool);
      assert.equal(counts.books, 250);
      assert.equal(counts.copies, 1000);
      assert.equal(counts.members, 500);
      assert.ok(counts.loans >= 10000, `Expected >= 10000 loans, got ${counts.loans}`);
      assert.equal(counts.loans, 15000);
      assert.equal(counts.activeLoans, 800);
    });
  });

  describe('Active loans endpoint & PostgreSQL query plan', () => {
    it('returns active loans for a member, most recently borrowed first, with title and dueAt, in < 200 ms', async () => {
      const t0 = performance.now();
      const res = await fetch(`${ctx.baseUrl}/members/1/loans`);
      const elapsedMs = performance.now() - t0;

      assert.equal(res.status, 200);
      assert.ok(
        elapsedMs < 200,
        `Expected response under 200 ms, took ${elapsedMs.toFixed(2)} ms`
      );

      const body = await res.json();
      assert.equal(body.member.id, 1);
      assert.ok(body.count >= 6);
      assert.equal(body.activeLoans.length, body.count);

      for (let i = 0; i < body.activeLoans.length; i++) {
        const loan = body.activeLoans[i];
        assert.equal(typeof loan.title, 'string');
        assert.ok(loan.title.length > 0);
        assert.equal(typeof loan.dueAt, 'string');
        assert.equal(typeof loan.borrowedAt, 'string');

        if (i > 0) {
          assert.ok(
            body.activeLoans[i - 1].borrowedAt >= loan.borrowedAt,
            'Expected loans sorted by borrowedAt DESC'
          );
        }
      }

      // Confirm every returned loan has returned_at IS NULL in PostgreSQL.
      const ids = body.activeLoans.map((l) => l.loanId);
      const checkRes = await pool.query(
        'SELECT COUNT(*)::int AS c FROM loans WHERE id = ANY($1::int[]) AND returned_at IS NOT NULL',
        [ids]
      );
      assert.equal(checkRes.rows[0].c, 0);
    });

    it('uses idx_loans_member_active_borrowed and eliminates Sort in EXPLAIN ANALYZE', async () => {
      const planSchema = 'library_plan_test';
      const planPool = await createIsolatedSchema(config.testDatabaseUrl, planSchema);
      try {
        await runMigrations(planPool, { upTo: '001_initial_schema.sql' });
        await seedDatabase(planPool, config.seedCounts, { reset: true });

        const beforeRes = await planPool.query(
          `EXPLAIN (ANALYZE, BUFFERS) ${ACTIVE_LOANS_FOR_MEMBER_SQL}`,
          [1]
        );
        const beforeText = beforeRes.rows.map((r) => r['QUERY PLAN']).join('\n');
        assert.ok(
          beforeText.includes('Rows Removed by Filter:'),
          `Expected filtered scan before index, got:\n${beforeText}`
        );
        assert.ok(
          !beforeText.includes('idx_loans_member_active_borrowed'),
          'Index should not exist before migration 002'
        );

        await runMigrations(planPool);
        await planPool.query('VACUUM ANALYZE books, copies, members, loans');

        const afterRes = await planPool.query(
          `EXPLAIN (ANALYZE, BUFFERS) ${ACTIVE_LOANS_FOR_MEMBER_SQL}`,
          [1]
        );
        const afterText = afterRes.rows.map((r) => r['QUERY PLAN']).join('\n');
        assert.ok(
          afterText.includes('idx_loans_member_active_borrowed'),
          `Expected idx_loans_member_active_borrowed after migration 002, got:\n${afterText}`
        );
        assert.ok(
          !afterText.includes('Rows Removed by Filter:'),
          `Expected zero rows removed by filter after migration 002, got:\n${afterText}`
        );
        assert.ok(
          !afterText.includes('Sort'),
          `Expected no Sort node after covering index in migration 002, got:\n${afterText}`
        );
      } finally {
        await planPool.end();
        await dropIsolatedSchema(config.testDatabaseUrl, planSchema);
      }
    });
  });

  describe('Double-lending prevention (PostgreSQL partial unique index + transaction)', () => {
    it('prevents double lending via API (409), blocks direct SQL bypass (23505), and allows re-lending after return', async () => {
      // Copy 901 is guaranteed available (seeded active loans occupy copies 1..800).
      const first = await fetch(`${ctx.baseUrl}/loans`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ memberId: 2, copyId: 901, dueDays: 10 }),
      });
      assert.equal(first.status, 201);
      const loan1 = await first.json();
      assert.equal(loan1.copyId, 901);
      assert.equal(loan1.memberId, 2);
      assert.equal(loan1.returnedAt, null);

      // Second checkout of the same copy by another member -> 409 Conflict.
      const duplicate = await fetch(`${ctx.baseUrl}/loans`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ memberId: 3, copyId: 901 }),
      });
      assert.equal(duplicate.status, 409);
      const dupBody = await duplicate.json();
      assert.equal(dupBody.error.code, 'COPY_ALREADY_ON_LOAN');

      // Direct SQL bypass attempt MUST fail at the PostgreSQL partial unique index (code 23505).
      await assert.rejects(
        () =>
          pool.query(
            `INSERT INTO loans (copy_id, member_id, borrowed_at, due_at, returned_at)
             VALUES ($1, $2, NOW(), NOW() + INTERVAL '14 days', NULL)`,
            [901, 4]
          ),
        (err) => err.code === '23505' && err.constraint === 'idx_loans_one_active_per_copy'
      );

      // Return the loan -> 200 OK.
      const returned = await fetch(`${ctx.baseUrl}/loans/${loan1.loanId}/return`, {
        method: 'POST',
      });
      assert.equal(returned.status, 200);
      const returnedLoan = await returned.json();
      assert.ok(returnedLoan.returnedAt);

      // Returning again -> 409 Conflict.
      const returnAgain = await fetch(`${ctx.baseUrl}/loans/${loan1.loanId}/return`, {
        method: 'POST',
      });
      assert.equal(returnAgain.status, 409);

      // Copy 901 can now be lent again -> 201 Created.
      const relend = await fetch(`${ctx.baseUrl}/loans`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ memberId: 3, copyId: 901 }),
      });
      assert.equal(relend.status, 201);
    });

    it('handles concurrent checkout requests across Postgres connections with exactly one 201', async () => {
      const requests = Array.from({ length: 10 }, (_, i) =>
        fetch(`${ctx.baseUrl}/loans`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ memberId: i + 10, copyId: 902 }),
        })
      );

      const responses = await Promise.all(requests);
      const statuses = responses.map((r) => r.status);
      assert.equal(statuses.filter((s) => s === 201).length, 1);
      assert.equal(statuses.filter((s) => s === 409).length, 9);

      const activeRes = await pool.query(
        'SELECT COUNT(*)::int AS c FROM loans WHERE copy_id = $1 AND returned_at IS NULL',
        [902]
      );
      assert.equal(activeRes.rows[0].c, 1);
    });
  });

  describe('Auxiliary endpoints and validation', () => {
    it('lists books and members and rejects invalid inputs with 400/404 (never 500)', async () => {
      assert.equal((await fetch(`${ctx.baseUrl}/health`)).status, 200);

      const booksRes = await fetch(`${ctx.baseUrl}/books?limit=5&offset=0`);
      assert.equal(booksRes.status, 200);
      const booksBody = await booksRes.json();
      assert.equal(booksBody.books.length, 5);
      assert.equal(booksBody.total, 250);

      const membersRes = await fetch(`${ctx.baseUrl}/members?limit=5&offset=0`);
      assert.equal(membersRes.status, 200);
      assert.equal((await membersRes.json()).total, 500);

      // Invalid memberId (string or > INT4 max) -> 400 naming memberId
      for (const badId of ['abc', '99999999999999']) {
        const res = await fetch(`${ctx.baseUrl}/members/${badId}/loans`);
        assert.equal(res.status, 400);
        assert.equal((await res.json()).error.field, 'memberId');
      }

      // Unknown member -> 404
      let res = await fetch(`${ctx.baseUrl}/members/999999/loans`);
      assert.equal(res.status, 404);

      // Malformed loan payload -> 400 naming field
      res = await fetch(`${ctx.baseUrl}/loans`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ memberId: 'bad', copyId: 1 }),
      });
      assert.equal(res.status, 400);
      assert.equal((await res.json()).error.field, 'memberId');

      // Malformed JSON -> 400 naming body
      res = await fetch(`${ctx.baseUrl}/loans`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{bad',
      });
      assert.equal(res.status, 400);
      assert.equal((await res.json()).error.field, 'body');
    });
  });
});
