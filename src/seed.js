'use strict';

const config = require('./config');
const { createPool, withTransaction } = require('./db');
const { runMigrations } = require('./migrate');

const TITLE_ADJECTIVES = [
  'Practical', 'Modern', 'Distributed', 'Reliable', 'Clean',
  'Effective', 'Designing', 'Deep', 'Essential', 'Applied',
  'Foundations of', 'Introduction to', 'Mastering', 'Patterns of', 'Art of',
];

const TITLE_TOPICS = [
  'Data Systems', 'Relational Databases', 'Query Optimization', 'Network Protocols',
  'Operating Systems', 'Algorithms', 'Software Architecture', 'Concurrency',
  'Compilers', 'Storage Engines', 'API Design', 'Cryptography',
  'Web Engineering', 'Testing', 'Observability', 'Computer Systems',
  'Distributed Consensus', 'Indexing',
];

const FIRST_NAMES = [
  'Ada', 'Grace', 'Alan', 'Barbara', 'Donald', 'Leslie', 'Edsger', 'Margaret',
  'Ken', 'Dennis', 'Linus', 'Guido', 'Martin', 'Radia', 'Tim', 'Vint',
  'Nadia', 'Tariq', 'Mei', 'Sofia', 'Lucas', 'Priya', 'Omar', 'Elena',
];

const LAST_NAMES = [
  'Lovelace', 'Hopper', 'Turing', 'Liskov', 'Knuth', 'Lamport', 'Dijkstra',
  'Hamilton', 'Thompson', 'Ritchie', 'Torvalds', 'Kleppmann', 'Perlman',
  'Berners-Lee', 'Cerf', 'Rahman', 'Chen', 'Patel', 'Silva', 'Kowalski',
];

const CONDITIONS = ['new', 'good', 'good', 'fair'];

// Deterministic Mulberry32 PRNG so seeded datasets and benchmarks are reproducible.
function createRng(seed = 20261215) {
  let state = seed >>> 0;
  return function next() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function getTableCounts(pool) {
  const { rows } = await pool.query(`
    SELECT
      (SELECT COUNT(*)::int FROM books) AS books,
      (SELECT COUNT(*)::int FROM copies) AS copies,
      (SELECT COUNT(*)::int FROM members) AS members,
      (SELECT COUNT(*)::int FROM loans) AS loans,
      (SELECT COUNT(*)::int FROM loans WHERE returned_at IS NULL) AS active_loans
  `);
  return {
    books: rows[0].books,
    copies: rows[0].copies,
    members: rows[0].members,
    loans: rows[0].loans,
    activeLoans: rows[0].active_loans,
  };
}

async function seedDatabase(pool, counts = config.seedCounts, options = {}) {
  const { reset = true } = options;

  if (!reset) {
    const existing = await pool.query('SELECT COUNT(*)::int AS c FROM loans');
    if (existing.rows[0].c > 0) {
      return getTableCounts(pool);
    }
  }

  const rng = createRng(20261215);
  const totalBooks = counts.books;
  const copiesPerBook = counts.copiesPerBook;
  const totalCopies = totalBooks * copiesPerBook;
  const totalMembers = counts.members;
  const returnedLoansCount = counts.returnedLoans;
  const activeLoansCount = Math.min(counts.activeLoans, totalCopies);

  const nowMs = Date.UTC(2026, 11, 15, 12, 0, 0);
  const dayMs = 24 * 60 * 60 * 1000;

  // Build column arrays for fast single-statement Postgres UNNEST bulk inserts.
  const bookIsbns = [];
  const bookTitles = [];
  const bookAuthors = [];
  const bookYears = [];

  for (let i = 1; i <= totalBooks; i++) {
    const adj = TITLE_ADJECTIVES[(i - 1) % TITLE_ADJECTIVES.length];
    const topic =
      TITLE_TOPICS[Math.floor((i - 1) / TITLE_ADJECTIVES.length) % TITLE_TOPICS.length];
    const edition =
      Math.floor((i - 1) / (TITLE_ADJECTIVES.length * TITLE_TOPICS.length)) + 1;
    bookTitles.push(
      edition > 1 ? `${adj} ${topic} (Vol. ${edition})` : `${adj} ${topic} #${i}`
    );
    bookAuthors.push(
      `${FIRST_NAMES[i % FIRST_NAMES.length]} ${LAST_NAMES[(i * 7) % LAST_NAMES.length]}`
    );
    bookIsbns.push(`978-0-${String(100000 + i).padStart(6, '0')}-${i % 10}`);
    bookYears.push(1975 + (i % 51));
  }

  const copyBookIds = [];
  const copyBarcodes = [];
  const copyConditions = [];
  let copySeq = 0;
  for (let bookId = 1; bookId <= totalBooks; bookId++) {
    for (let c = 1; c <= copiesPerBook; c++) {
      copySeq++;
      copyBookIds.push(bookId);
      copyBarcodes.push(`BC-${String(copySeq).padStart(5, '0')}`);
      copyConditions.push(CONDITIONS[copySeq % CONDITIONS.length]);
    }
  }

  const memberNames = [];
  const memberEmails = [];
  const memberJoinedAt = [];
  for (let m = 1; m <= totalMembers; m++) {
    memberNames.push(
      `${FIRST_NAMES[(m * 3) % FIRST_NAMES.length]} ${LAST_NAMES[(m * 5) % LAST_NAMES.length]} ${m}`
    );
    memberEmails.push(`member${m}@library.example`);
    memberJoinedAt.push(new Date(nowMs - (365 + (m % 730)) * dayMs).toISOString());
  }

  const loanCopyIds = [];
  const loanMemberIds = [];
  const loanBorrowedAt = [];
  const loanDueAt = [];
  const loanReturnedAt = [];

  // 1. Historical returned loans
  for (let i = 0; i < returnedLoansCount; i++) {
    const copyId = Math.floor(rng() * totalCopies) + 1;
    const memberId = Math.floor(rng() * totalMembers) + 1;
    const daysAgo = 30 + Math.floor(rng() * 670);
    const minuteJitter = Math.floor(rng() * 1440) * 60 * 1000;
    const borrowedMs = nowMs - daysAgo * dayMs - minuteJitter;
    const dueMs = borrowedMs + 14 * dayMs;
    const returnDurationDays = 1 + Math.floor(rng() * 20);
    const returnedMs = borrowedMs + returnDurationDays * dayMs;

    loanCopyIds.push(copyId);
    loanMemberIds.push(memberId);
    loanBorrowedAt.push(new Date(borrowedMs).toISOString());
    loanDueAt.push(new Date(dueMs).toISOString());
    loanReturnedAt.push(new Date(returnedMs).toISOString());
  }

  // 2. Active loans (returned_at IS NULL) across distinct copies (no copy double-lent).
  // Member 1 is guaranteed 6 active loans for easy manual testing.
  const guaranteedMember1Loans = Math.min(6, activeLoansCount);
  for (let i = 0; i < activeLoansCount; i++) {
    const copyId = i + 1;
    const memberId =
      i < guaranteedMember1Loans
        ? 1
        : Math.floor(rng() * (totalMembers - 1)) + 2;
    const daysAgo = 1 + Math.floor(rng() * 25);
    const minuteJitter = (i * 137) % 1440;
    const borrowedMs = nowMs - daysAgo * dayMs - minuteJitter * 60 * 1000;
    const dueMs = borrowedMs + 14 * dayMs;

    loanCopyIds.push(copyId);
    loanMemberIds.push(memberId);
    loanBorrowedAt.push(new Date(borrowedMs).toISOString());
    loanDueAt.push(new Date(dueMs).toISOString());
    loanReturnedAt.push(null);
  }

  await withTransaction(pool, async (client) => {
    if (reset) {
      await client.query('TRUNCATE loans, copies, members, books RESTART IDENTITY CASCADE');
    }

    await client.query(
      `INSERT INTO books (isbn, title, author, published_year)
       SELECT * FROM UNNEST($1::text[], $2::text[], $3::text[], $4::int[])`,
      [bookIsbns, bookTitles, bookAuthors, bookYears]
    );

    await client.query(
      `INSERT INTO copies (book_id, barcode, condition)
       SELECT * FROM UNNEST($1::int[], $2::text[], $3::text[])`,
      [copyBookIds, copyBarcodes, copyConditions]
    );

    await client.query(
      `INSERT INTO members (name, email, joined_at)
       SELECT * FROM UNNEST($1::text[], $2::text[], $3::timestamptz[])`,
      [memberNames, memberEmails, memberJoinedAt]
    );

    await client.query(
      `INSERT INTO loans (copy_id, member_id, borrowed_at, due_at, returned_at)
       SELECT * FROM UNNEST($1::int[], $2::int[], $3::timestamptz[], $4::timestamptz[], $5::timestamptz[])`,
      [loanCopyIds, loanMemberIds, loanBorrowedAt, loanDueAt, loanReturnedAt]
    );
  });

  // Update visibility map & planner statistics so covering indexes can use Index Only Scan.
  await pool.query('VACUUM ANALYZE books, copies, members, loans');

  return getTableCounts(pool);
}

if (require.main === module) {
  (async () => {
    const start = performance.now();
    const pool = createPool();
    try {
      await runMigrations(pool);
      const counts = await seedDatabase(pool, config.seedCounts, { reset: true });
      const elapsedMs = (performance.now() - start).toFixed(1);
      console.log(`Seeded PostgreSQL in ${elapsedMs} ms:`, counts);
    } finally {
      await pool.end();
    }
  })().catch((err) => {
    console.error('Seed failed:', err.message);
    process.exit(1);
  });
}

module.exports = { seedDatabase, getTableCounts };
