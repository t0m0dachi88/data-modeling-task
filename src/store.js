'use strict';

const config = require('./config');
const { withTransaction } = require('./db');

const DAY_MS = 24 * 60 * 60 * 1000;

const ACTIVE_LOANS_FOR_MEMBER_SQL = `
  SELECT
    l.id AS loan_id,
    l.copy_id,
    c.barcode,
    b.id AS book_id,
    b.title,
    b.author,
    b.isbn,
    l.borrowed_at,
    l.due_at
  FROM loans l
  JOIN copies c ON c.id = l.copy_id
  JOIN books b ON b.id = c.book_id
  WHERE l.member_id = $1
    AND l.returned_at IS NULL
  ORDER BY l.borrowed_at DESC
`;

function toIso(value) {
  if (value == null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function isCopyAlreadyOnLoanError(err) {
  return Boolean(
    err &&
      err.code === '23505' &&
      (err.constraint === 'idx_loans_one_active_per_copy' ||
        String(err.detail || '').includes('copy_id'))
  );
}

function createLibraryStore(pool) {
  return {
    async getMemberActiveLoans(memberId) {
      const memberRes = await pool.query(
        'SELECT id, name, email FROM members WHERE id = $1',
        [memberId]
      );
      if (memberRes.rowCount === 0) return null;

      const { rows } = await pool.query(ACTIVE_LOANS_FOR_MEMBER_SQL, [memberId]);

      return {
        member: memberRes.rows[0],
        activeLoans: rows.map((row) => ({
          loanId: row.loan_id,
          copyId: row.copy_id,
          barcode: row.barcode,
          bookId: row.book_id,
          title: row.title,
          author: row.author,
          isbn: row.isbn,
          borrowedAt: toIso(row.borrowed_at),
          dueAt: toIso(row.due_at),
        })),
        count: rows.length,
      };
    },

    /**
     * Checks out a copy inside a PostgreSQL transaction.
     * Double lending is enforced at the database layer by the partial unique index
     * `idx_loans_one_active_per_copy` (`UNIQUE (copy_id) WHERE returned_at IS NULL`).
     */
    async createLoan({ memberId, copyId, dueDays = config.defaultDueDays }) {
      const borrowedMs = Date.now();
      const borrowedAt = new Date(borrowedMs).toISOString();
      const dueAt = new Date(borrowedMs + dueDays * DAY_MS).toISOString();

      try {
        return await withTransaction(pool, async (client) => {
          const memberRes = await client.query('SELECT id FROM members WHERE id = $1', [
            memberId,
          ]);
          if (memberRes.rowCount === 0) return { status: 'MEMBER_NOT_FOUND' };

          const copyRes = await client.query(
            `SELECT c.id, c.barcode, b.id AS book_id, b.title, b.author
             FROM copies c
             JOIN books b ON b.id = c.book_id
             WHERE c.id = $1`,
            [copyId]
          );
          if (copyRes.rowCount === 0) return { status: 'COPY_NOT_FOUND' };

          const copy = copyRes.rows[0];
          const { rows } = await client.query(
            `INSERT INTO loans (copy_id, member_id, borrowed_at, due_at, returned_at)
             VALUES ($1, $2, $3, $4, NULL)
             RETURNING id, borrowed_at, due_at`,
            [copyId, memberId, borrowedAt, dueAt]
          );
          const created = rows[0];

          return {
            status: 'CREATED',
            loan: {
              loanId: created.id,
              copyId: copy.id,
              barcode: copy.barcode,
              memberId,
              bookId: copy.book_id,
              title: copy.title,
              author: copy.author,
              borrowedAt: toIso(created.borrowed_at),
              dueAt: toIso(created.due_at),
              returnedAt: null,
            },
          };
        });
      } catch (err) {
        if (isCopyAlreadyOnLoanError(err)) {
          return { status: 'COPY_ALREADY_ON_LOAN' };
        }
        throw err;
      }
    },

    async returnLoan(loanId) {
      return withTransaction(pool, async (client) => {
        const { rows } = await client.query(
          `SELECT
             l.id AS loan_id,
             l.copy_id,
             l.member_id,
             c.barcode,
             b.id AS book_id,
             b.title,
             b.author,
             l.borrowed_at,
             l.due_at,
             l.returned_at
           FROM loans l
           JOIN copies c ON c.id = l.copy_id
           JOIN books b ON b.id = c.book_id
           WHERE l.id = $1
           FOR UPDATE OF l`,
          [loanId]
        );

        if (rows.length === 0) return { status: 'LOAN_NOT_FOUND' };

        const existing = rows[0];
        if (existing.returned_at !== null) return { status: 'ALREADY_RETURNED' };

        const returnedAt = new Date(
          Math.max(Date.now(), new Date(existing.borrowed_at).getTime())
        ).toISOString();

        await client.query(
          'UPDATE loans SET returned_at = $1 WHERE id = $2 AND returned_at IS NULL',
          [returnedAt, loanId]
        );

        return {
          status: 'RETURNED',
          loan: {
            loanId: existing.loan_id,
            copyId: existing.copy_id,
            memberId: existing.member_id,
            barcode: existing.barcode,
            bookId: existing.book_id,
            title: existing.title,
            author: existing.author,
            borrowedAt: toIso(existing.borrowed_at),
            dueAt: toIso(existing.due_at),
            returnedAt,
          },
        };
      });
    },

    async listMembers({ limit, offset }) {
      const [rowsRes, countRes] = await Promise.all([
        pool.query(
          'SELECT id, name, email, joined_at FROM members ORDER BY id ASC LIMIT $1 OFFSET $2',
          [limit, offset]
        ),
        pool.query('SELECT COUNT(*)::int AS total FROM members'),
      ]);

      return {
        members: rowsRes.rows.map((row) => ({
          id: row.id,
          name: row.name,
          email: row.email,
          joinedAt: toIso(row.joined_at),
        })),
        total: countRes.rows[0].total,
      };
    },

    async listBooks({ limit, offset }) {
      const [rowsRes, countRes] = await Promise.all([
        pool.query(
          `SELECT
             b.id,
             b.isbn,
             b.title,
             b.author,
             b.published_year,
             COUNT(c.id)::int AS total_copies,
             (COUNT(c.id) - COUNT(active.id))::int AS available_copies
           FROM books b
           LEFT JOIN copies c ON c.book_id = b.id
           LEFT JOIN loans active ON active.copy_id = c.id AND active.returned_at IS NULL
           GROUP BY b.id
           ORDER BY b.id ASC
           LIMIT $1 OFFSET $2`,
          [limit, offset]
        ),
        pool.query('SELECT COUNT(*)::int AS total FROM books'),
      ]);

      return {
        books: rowsRes.rows.map((row) => ({
          id: row.id,
          isbn: row.isbn,
          title: row.title,
          author: row.author,
          publishedYear: row.published_year,
          totalCopies: row.total_copies,
          availableCopies: row.available_copies,
        })),
        total: countRes.rows[0].total,
      };
    },

    close() {
      return pool.end();
    },
  };
}

module.exports = {
  ACTIVE_LOANS_FOR_MEMBER_SQL,
  createLibraryStore,
};
