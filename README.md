# Library Loans Service

A Node.js, Express, and **PostgreSQL 16** (via Docker Compose) HTTP service modeling a library (`books`, `copies`, `members`, `loans`), seeded with **15,000 loans**, featuring a covering partial index (`Index Only Scan`, ~3.3 ms HTTP latency) and database-enforced double-lending prevention.

---

## Quick Start

### One-Command Docker Start (Recommended)

Spins up **PostgreSQL 16 + the Express API** together, automatically runs all SQL migrations, and seeds 15,000 loans on first boot:

```bash
docker compose up --build
```

The API is live at `http://localhost:3000` (try `GET http://localhost:3000/members/1/loans`).

Once running, you can also run the benchmark and tests directly inside the container (no local Node.js required):

```bash
docker compose exec app npm run benchmark
docker compose exec app npm test
```

To stop everything:

```bash
docker compose down
```

### Local Development (Optional)

**Requirements:** Node.js `>= 20` and Docker (for PostgreSQL).

```bash
npm install
npm run db:up        # starts only PostgreSQL 16 in Docker
npm run migrate      # applies SQL migrations in migrations/
npm run seed         # seeds 15,000 loans (250 books, 1,000 copies, 500 members)
npm start            # starts Express on http://localhost:3000
```

### Useful Scripts

| Command | Description |
| --- | --- |
| `docker compose up --build` | Builds and starts both PostgreSQL 16 and the API (migrates + seeds automatically) |
| `npm run up` | Starts both containers in the background and waits until healthy |
| `npm run down` | Stops and removes the Docker containers (keeps the `library_pgdata` volume) |
| `npm run db:up` | Starts only the PostgreSQL 16 container for local Node.js development |
| `npm run migrate` | Runs ordered SQL migrations from `migrations/` (tracked in `schema_migrations`) |
| `npm run seed` | Deterministically seeds 15,000 loans using PostgreSQL `UNNEST` bulk inserts |
| `npm run benchmark` | Reproduces the BEFORE and AFTER `EXPLAIN (ANALYZE, BUFFERS)` plans and SQL/HTTP timings in an isolated schema |
| `npm test` | Runs the full integration test suite against PostgreSQL in an isolated `library_test` schema |
| `npm start` | Starts the HTTP server locally (auto-migrates and auto-seeds if empty) |

### Environment Variables

See `.env.example`:

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | HTTP server port |
| `DATABASE_URL` | `postgres://library:library@127.0.0.1:5432/library` | PostgreSQL connection string |
| `TEST_DATABASE_URL` | falls back to `DATABASE_URL` | Connection string used by `npm test` |
| `AUTO_MIGRATE` | `true` | Run pending SQL migrations on server startup |
| `AUTO_SEED` | `true` | Auto-seed if `loans` is empty on server startup |

---

## Data Model & Migrations

Schema is managed through ordered SQL migrations in `migrations/`:

- `migrations/001_initial_schema.sql`: creates the four related tables (`books`, `copies`, `members`, `loans`), foreign keys, `CHECK` constraints, and the double-lending partial unique index.
- `migrations/002_add_active_loans_index.sql`: adds the covering partial composite index for active member loans.

```
books (1) ──< copies (N) ──< loans (N) >── members (1)
```

| Table | Key Columns | Constraints & Relationships |
| --- | --- | --- |
| `books` | `id`, `isbn`, `title`, `author`, `published_year` | `isbn UNIQUE`, `CHECK (published_year BETWEEN 1000 AND 2100)` |
| `copies` | `id`, `book_id`, `barcode`, `condition` | `FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE RESTRICT`, `barcode UNIQUE` |
| `members` | `id`, `name`, `email`, `joined_at` | `email UNIQUE` |
| `loans` | `id`, `copy_id`, `member_id`, `borrowed_at`, `due_at`, `returned_at` | `FOREIGN KEY (copy_id) REFERENCES copies(id) ON DELETE RESTRICT`, `FOREIGN KEY (member_id) REFERENCES members(id) ON DELETE RESTRICT`, `CHECK (due_at >= borrowed_at)`, `CHECK (returned_at IS NULL OR returned_at >= borrowed_at)` |

### Seeded Dataset (`npm run seed`)

- **250** books
- **1,000** physical copies (4 per book)
- **500** members
- **15,000** loans (**14,200** historical returned loans + **800** active loans across 800 distinct copies; Member `1` is guaranteed to have 6 active loans for immediate manual inspection)

---

## API Endpoints

| Method & Path | Description | Status Codes |
| --- | --- | --- |
| `GET /health` | Liveness check | `200` |
| `GET /members/:memberId/loans` | Books a member currently has out, most recently borrowed first, with title & due date | `200`, `400`, `404` |
| `POST /loans` | Lend a copy to a member (`{ memberId, copyId, dueDays? }`) | `201`, `400`, `404`, `409` (copy already on loan) |
| `POST /loans/:loanId/return` | Return an active loan | `200`, `400`, `404`, `409` (already returned) |
| `GET /books` | Paginated book catalog with total and available copy counts (`?limit&offset`) | `200`, `400` |
| `GET /members` | Paginated member list (`?limit&offset`) | `200`, `400` |

### Example: `GET /members/1/loans`

```json
{
  "member": {
    "id": 1,
    "name": "Barbara Lamport 1",
    "email": "member1@library.example"
  },
  "activeLoans": [
    {
      "loanId": 14203,
      "copyId": 3,
      "barcode": "BC-00003",
      "bookId": 1,
      "title": "Practical Data Systems #1",
      "author": "Grace Hamilton",
      "isbn": "978-0-100001-1",
      "borrowedAt": "2026-12-13T07:26:00.000Z",
      "dueAt": "2026-12-27T07:26:00.000Z"
    }
  ],
  "count": 6
}
```

---

## Query Plan & Performance: Before vs. After the Index

### Target Query (`GET /members/:memberId/loans`)

```sql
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
ORDER BY l.borrowed_at DESC;
```

### Index Added (`migrations/002_add_active_loans_index.sql`)

```sql
CREATE INDEX IF NOT EXISTS idx_loans_member_active_borrowed
  ON loans (member_id, borrowed_at DESC)
  INCLUDE (id, copy_id, due_at)
  WHERE returned_at IS NULL;
```

Why this index shape:
- **Partial predicate (`WHERE returned_at IS NULL`)** excludes the 14,200+ historical returned loans, keeping the index compact even as years of history accumulate.
- **Key columns `(member_id, borrowed_at DESC)`** jump straight to one member's active loans already ordered newest-first, eliminating both the filtered scan across other members' loans and the `Sort` node.
- **Covering payload `INCLUDE (id, copy_id, due_at)`** includes the remaining `loans` columns needed by the query, enabling a PostgreSQL **`Index Only Scan`** with **`Heap Fetches: 0`**.

### Measured Results (`npm run benchmark` on PostgreSQL 16 — 15,000 loans, 800 active)

#### Before Index (`001_initial_schema.sql` only)

```text
Sort  (cost=176.26..176.26 rows=2 width=94) (actual time=0.089..0.090 rows=6 loops=1)
  Sort Key: l.borrowed_at DESC
  Sort Method: quicksort  Memory: 25kB
  Buffers: shared hit=41
  ->  Nested Loop  (cost=24.70..176.25 rows=2 width=94) (actual time=0.039..0.079 rows=6 loops=1)
        Buffers: shared hit=41
        ->  Nested Loop  (cost=24.55..175.88 rows=2 width=37) (actual time=0.033..0.070 rows=6 loops=1)
              Buffers: shared hit=29
              ->  Bitmap Heap Scan on loans l  (cost=24.28..159.28 rows=2 width=24) (actual time=0.025..0.058 rows=6 loops=1)
                    Recheck Cond: (returned_at IS NULL)
                    Filter: (member_id = 1)
                    Rows Removed by Filter: 794
                    Heap Blocks: exact=7
                    Buffers: shared hit=11
                    ->  Bitmap Index Scan on idx_loans_one_active_per_copy  (cost=0.00..24.27 rows=800 width=0) (actual time=0.016..0.016 rows=800 loops=1)
                          Buffers: shared hit=4
              ->  Index Scan using copies_pkey on copies c  (cost=0.28..8.29 rows=1 width=17) (actual time=0.001..0.001 rows=1 loops=6)
                    Index Cond: (id = l.copy_id)
                    Buffers: shared hit=18
        ->  Index Scan using books_pkey on books b  (cost=0.14..0.19 rows=1 width=61) (actual time=0.001..0.001 rows=1 loops=6)
              Index Cond: (id = c.book_id)
              Buffers: shared hit=12
Planning Time: 0.465 ms
Execution Time: 0.140 ms
```

- **Loans step cost:** `159.28` (`Bitmap Heap Scan`, `Heap Blocks: exact=7`, **`Rows Removed by Filter: 794`**) + `Sort` (`quicksort`)
- **Total plan cost:** `176.26`
- **SQL (100 runs):** avg `1.324 ms`, p50 `1.301 ms`, p95 `1.701 ms`
- **HTTP `GET /members/:id/loans` (50 runs):** avg `3.945 ms`, p50 `3.570 ms`, p95 `5.550 ms`

#### After Index (`002_add_active_loans_index.sql` applied)

```text
Nested Loop  (cost=0.70..21.28 rows=2 width=94) (actual time=0.046..0.054 rows=6 loops=1)
  Buffers: shared hit=31 read=2
  ->  Nested Loop  (cost=0.55..20.91 rows=2 width=37) (actual time=0.040..0.045 rows=6 loops=1)
        Buffers: shared hit=19 read=2
        ->  Index Only Scan using idx_loans_member_active_borrowed on loans l  (cost=0.28..4.31 rows=2 width=24) (actual time=0.027..0.029 rows=6 loops=1)
              Index Cond: (member_id = 1)
              Heap Fetches: 0
              Buffers: shared hit=1 read=2
        ->  Index Scan using copies_pkey on copies c  (cost=0.28..8.29 rows=1 width=17) (actual time=0.002..0.002 rows=1 loops=6)
              Index Cond: (id = l.copy_id)
              Buffers: shared hit=18
  ->  Index Scan using books_pkey on books b  (cost=0.14..0.19 rows=1 width=61) (actual time=0.001..0.001 rows=1 loops=6)
        Index Cond: (id = c.book_id)
        Buffers: shared hit=12
Planning Time: 0.671 ms
Execution Time: 0.093 ms
```

- **Loans step cost:** dropped **37x** (`159.28` → `4.31`), **`Index Only Scan`**, **`Heap Fetches: 0`**, **`Rows Removed by Filter: 0`**, and the **`Sort` node is completely eliminated**.
- **Total plan cost:** dropped **8.3x** (`176.26` → `21.28`).
- **SQL (100 runs):** avg `1.078 ms`, p50 `1.046 ms`, p95 `1.490 ms`
- **HTTP `GET /members/:id/loans` (50 runs):** avg **`3.282 ms`**, p50 `3.269 ms`, p95 `3.842 ms`, max `4.796 ms` (far below the `200 ms` budget).

---

## Preventing Double Lending (and Why It Lives in PostgreSQL)

### Enforcement Mechanism

1. **PostgreSQL partial unique index (unbypassable DB invariant):**
   ```sql
   CREATE UNIQUE INDEX idx_loans_one_active_per_copy
     ON loans (copy_id)
     WHERE returned_at IS NULL;
   ```
   A copy can have unlimited historical returned loans (`returned_at IS NOT NULL`), but PostgreSQL atomically rejects any second `INSERT` (or `UPDATE`) that would leave two rows with the same `copy_id` and `returned_at IS NULL` (SQLSTATE `23505`).

2. **Explicit transaction in `POST /loans`:**
   Checkout runs inside `BEGIN ... COMMIT`, verifies that the member and copy exist, inserts the loan row, and translates PostgreSQL error code `23505` on `idx_loans_one_active_per_copy` into `409 Conflict` (`COPY_ALREADY_ON_LOAN`).

### Why This Place Was Chosen

- **Cannot be bypassed by application bugs or concurrency:** A naive app-level `SELECT` check followed by `INSERT` breaks under concurrent PostgreSQL connections (TOCTOU race) and can be bypassed by admin scripts, batch jobs, or other services. Enforcing the invariant inside PostgreSQL guarantees correctness across all writers and connections simultaneously.
- **Single source of truth (no flag drift):** Unlike a `copies.is_on_loan` boolean column that can get out of sync with `loans`, the partial unique index derives copy availability directly from `loans.returned_at IS NULL`.
- **Clean re-lending lifecycle:** Returning a loan (`POST /loans/:loanId/return`, using `FOR UPDATE OF l`) sets `returned_at`, removing that row from the partial unique index so the copy can immediately be lent again while keeping full loan history.
