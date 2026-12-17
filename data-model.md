# The data model, explained

This document is for whoever has to change the database next month. It covers what the tables are, which rules the database enforces and why, and which queries the API depends on.

Everything here was checked against PostgreSQL 16 using the seeded dataset (250 books, 1,000 copies, 500 members, 15,000 loans of which 800 are active). The plans below are real `EXPLAIN (ANALYZE)` output, not copied from the design. Timings will differ on your machine, but the plan shapes should match.

To run the project, see the [README](../README.md). The short version is `docker compose up --build`.

---

## 1. The shape

```mermaid
erDiagram
    books   ||--o{ copies : "has physical"
    copies  ||--o{ loans  : "is lent in"
    members ||--o{ loans  : "borrows"

    books {
        int id PK
        text isbn UK
        text title
        text author
        int published_year
        timestamptz created_at
    }
    copies {
        int id PK
        int book_id FK
        text barcode UK
        text condition
        timestamptz created_at
    }
    members {
        int id PK
        text name
        text email UK
        timestamptz joined_at
    }
    loans {
        int id PK
        int copy_id FK
        int member_id FK
        timestamptz borrowed_at
        timestamptz due_at
        timestamptz returned_at "NULL = still out"
    }
```

In words: a **book** is an abstract title. A **copy** is one physical object on the shelf, and a book can have many copies. A **member** is a person who can borrow. A **loan** is one member holding one copy for a period of time. The chain is `books -> copies -> loans <- members`.

### Tables

| Table | What it is for | Relationships |
| --- | --- | --- |
| `books` | The catalogue: one row per title, identified by ISBN. | Parent of `copies`. |
| `copies` | One row per physical item, identified by barcode. It carries `condition` because a damaged copy is a property of the object, not of the title. | Child of `books`, parent of `loans`. |
| `members` | People who can borrow, identified by email. | Parent of `loans`. |
| `loans` | The history of every checkout, past and present. `returned_at IS NULL` means the copy is still out. | Child of both `copies` and `members`. |
| `schema_migrations` | Bookkeeping, created by `src/migrate.js`, not by a migration file. It records which migration files have already run (`filename` is the primary key). | None. |

### Two design decisions worth knowing

**There is no "is on loan" column.** Whether a copy is available is derived from `loans.returned_at IS NULL`. A boolean such as `copies.is_on_loan` would have to be kept in sync with `loans` forever, and the two would eventually disagree. Deriving it means there is only one source of truth.

**A loan row is never deleted or overwritten.** Returning a book sets `returned_at` and keeps the row, so a copy accumulates history and a member keeps their record. This is why `loans` is by far the biggest table (about 1 MB of roughly 1.1 MB of table data at 15,000 rows) and why the indexes on it are partial. See section 3.

---

## 2. Constraints, and what each one prevents

A constraint is a rule about the world that the database refuses to let anyone break, including a bug in this app, a script someone runs by hand, or a future service. Here is each one and what it protects.

### Rules about identity

| Constraint | Prevents |
| --- | --- |
| `id ... GENERATED ALWAYS AS IDENTITY PRIMARY KEY` (all tables) | Two rows with the same id, and callers choosing their own ids. `GENERATED ALWAYS` rejects an explicit id on insert unless you use `OVERRIDING SYSTEM VALUE`, so a seed or import script can't silently collide with the sequence. |
| `books.isbn UNIQUE` | The same title being catalogued twice, which would split its copies across two "books" and make availability counts wrong. |
| `copies.barcode UNIQUE` | Two physical items sharing a barcode. A scanner at the desk would then check out the wrong one. |
| `members.email UNIQUE` | One person registering twice. Note this is **case-sensitive**: `Ada@x.com` and `ada@x.com` are different values. See "Not enforced" below. |

### Rules about valid values

| Constraint | Prevents |
| --- | --- |
| `books.published_year CHECK (NULL or 1000..2100)` | Typos like `20224`, and a `0` or `-1` standing in for "unknown". Unknown is `NULL`. |
| `copies.condition CHECK IN ('new','good','fair','damaged')` | Free-text conditions such as `"ok"` and `"Good "` that would break any later filter on condition. Adding a value means changing this constraint in a migration. |
| `loans CHECK (due_at >= borrowed_at)` | A loan that is overdue before it started. |
| `loans CHECK (returned_at IS NULL OR returned_at >= borrowed_at)` | A book returned before it was borrowed. `returnLoan` in `store.js` takes `max(now, borrowed_at)` so clock skew can never trip this check and turn a return into a 500. |
| `NOT NULL` on `isbn`, `title`, `author`, `barcode`, `condition`, `book_id`, `copy_id`, `member_id`, `name`, `email`, `borrowed_at`, `due_at` | Half-filled rows. `returned_at` is deliberately nullable because `NULL` is how "still out" is stored. |

### Rules about relationships

All three foreign keys use `ON DELETE RESTRICT`:

| Foreign key | Prevents |
| --- | --- |
| `copies.book_id -> books.id` | Deleting a book while copies of it still exist (no orphan copies). |
| `loans.copy_id -> copies.id` | Deleting a copy that has any loan history, past or present. |
| `loans.member_id -> members.id` | Deleting a member who has any loan history, which would erase the record of who had what. |

`RESTRICT` was chosen over `CASCADE` on purpose: a cascade from a delete would quietly destroy history. The cost is that a member or copy with any history can never be deleted by this schema. If someone needs "right to be forgotten", that is a design decision (anonymise the member row) and not something to solve by switching to `CASCADE`.

There is also a hidden cost to these keys, covered in section 4.

### The one that matters most: no double lending

```sql
CREATE UNIQUE INDEX idx_loans_one_active_per_copy
  ON loans (copy_id)
  WHERE returned_at IS NULL;
```

**What it prevents:** a copy being lent to two people at once.

**How it works:** it is a unique index over only the rows where `returned_at IS NULL`. A copy can have any number of returned loans, but only one row that is still open. A second open loan for the same copy violates uniqueness and PostgreSQL rejects it with error code `23505`. `createLoan` catches that code and returns `409 COPY_ALREADY_ON_LOAN`.

**Why it lives in the database and not in the app:** the obvious app-side version is `SELECT` to check the copy is free, then `INSERT`. Two requests can both pass the `SELECT` before either inserts. The index closes that gap because the check and the write are a single atomic step inside PostgreSQL. This is tested: `test/library.test.js` fires 10 simultaneous checkouts of the same copy and asserts exactly one `201` and nine `409`s.

**How returning works with it:** `returnLoan` sets `returned_at`, which removes the row from the index, so the copy can be lent again immediately. It takes a row lock (`FOR UPDATE OF l`) and also guards the update with `AND returned_at IS NULL`, so returning the same loan twice gives `409 ALREADY_RETURNED` and never overwrites the original return time.

> **If you change this:** do not replace it with a normal unique index on `copy_id`. That would allow each copy to be lent exactly once, ever.

### Not enforced (known gaps)

These are not bugs, but they are things the database will happily accept today:

- **Damaged copies can be lent.** Nothing links `condition = 'damaged'` to the loan rules.
- **No per-member loan limit.** A member can hold any number of copies.
- **Email case.** `Ada@x.com` and `ada@x.com` can both exist. A unique index on `lower(email)` would fix this, but check existing data for duplicates first.
- **`dueDays` is capped at 90 only in the API** (`validation.js`). A direct SQL insert can set any due date.
- **`returned_at` can be in the future.** The check only compares it against `borrowed_at`.

---

## 3. Indexes beyond the constraints

| Index | Definition | Used by |
| --- | --- | --- |
| `idx_loans_one_active_per_copy` | `UNIQUE (copy_id) WHERE returned_at IS NULL` | Double-lending rule, and `GET /books` availability at larger sizes. |
| `idx_copies_book_id` | `(book_id)` | Finding a book's copies. PostgreSQL does not create an index on a foreign key column automatically, so this one is explicit. |
| `idx_loans_member_active_borrowed` | `(member_id, borrowed_at DESC) INCLUDE (id, copy_id, due_at) WHERE returned_at IS NULL` | `GET /members/:id/loans`. |

Why the third one has that shape:

- `WHERE returned_at IS NULL` leaves out the 14,200 historical loans. The index only grows with books currently out, not with years of history.
- `(member_id, borrowed_at DESC)` finds one member's rows already sorted newest first, so there is no `Sort` step.
- `INCLUDE (id, copy_id, due_at)` carries the other columns the query needs, so PostgreSQL never has to visit the `loans` table itself (`Heap Fetches: 0`).

The price of all this is write cost: every checkout inserts into three indexes on `loans` (primary key plus the two partial ones), and every return removes the row from both partial ones. That is a fair trade for a read-heavy desk workflow, but keep it in mind before adding a fourth.

---

## 4. The queries that carry the load

### Query A: what does this member currently have out? (`GET /members/:id/loans`)

This is the query the schema was tuned for.

```sql
SELECT l.id AS loan_id, l.copy_id, c.barcode, b.id AS book_id,
       b.title, b.author, b.isbn, l.borrowed_at, l.due_at
FROM loans l
JOIN copies c ON c.id = l.copy_id
JOIN books b  ON b.id = c.book_id
WHERE l.member_id = $1 AND l.returned_at IS NULL
ORDER BY l.borrowed_at DESC;
```

Plan, measured on the 15,000-loan dataset (member 1, six active loans):

```text
Nested Loop (actual rows=6 loops=1)
  Buffers: shared hit=33
  ->  Nested Loop (actual rows=6 loops=1)
        ->  Index Only Scan using idx_loans_member_active_borrowed on loans l
              Index Cond: (member_id = 1)
              Heap Fetches: 0
        ->  Index Scan using copies_pkey on copies c
              Index Cond: (id = l.copy_id)
  ->  Index Scan using books_pkey on books b
        Index Cond: (id = c.book_id)
Execution Time: 0.114 ms
```

**Index used:** `idx_loans_member_active_borrowed`, via an Index Only Scan with zero heap fetches and no Sort node. The two joins are primary-key lookups, one per returned row.

For comparison, the benchmark (`npm run benchmark`) runs the same query with only migration 001 applied. It uses `idx_loans_one_active_per_copy` to find all 800 active loans, filters out the 794 that belong to other members, and then sorts. That is about 10x the work (total plan cost 176 vs 21).

**At 10x data** (150,000 loans, 8,000 active) the plan is identical and executes in 0.098 ms. It is flat because the index only touches this member's rows. This query is not the one to worry about.

### Query B: the book catalogue with availability (`GET /books`), the slowest query

```sql
SELECT b.id, b.isbn, b.title, b.author, b.published_year,
       COUNT(c.id)::int                       AS total_copies,
       (COUNT(c.id) - COUNT(active.id))::int  AS available_copies
FROM books b
LEFT JOIN copies c      ON c.book_id = b.id
LEFT JOIN loans active  ON active.copy_id = c.id AND active.returned_at IS NULL
GROUP BY b.id
ORDER BY b.id ASC
LIMIT $1 OFFSET $2;
```

Plan, measured on the 15,000-loan dataset (first page, `LIMIT 50`):

```text
Limit (actual time=1.020..1.027 rows=50)
  ->  Sort  (Sort Key: b.id, top-N heapsort)
        ->  HashAggregate (Group Key: b.id)   rows=250
              ->  Hash Right Join (c.book_id = b.id)   rows=1000
                    ->  Hash Right Join (active.copy_id = c.id)
                          ->  Index Only Scan using idx_loans_member_active_borrowed on loans active   rows=800
                          ->  Seq Scan on copies c   rows=1000
                    ->  Seq Scan on books b   rows=250
Execution Time: 1.117 ms
```

**Index used:** `idx_loans_member_active_borrowed`, but only as a convenient narrow list of the 800 active loans. Nothing is looking up by `member_id`. The planner picked it because it contains `copy_id` and is small.

Two things to notice:

1. **The aggregation sits below the `LIMIT`.** PostgreSQL counted all 250 books and all 1,000 copies, then sorted them and kept 50. Asking for 50 rows did not make the work smaller.
2. **This index is load-bearing for a query it wasn't designed for.** Someone who sees `idx_loans_member_active_borrowed` and decides it only serves `GET /members/:id/loans` could drop it and change this plan without realising.

### What would fall apart first at 10x: `GET /books`

I re-seeded to ten times the data (2,500 books, 10,000 copies, 5,000 members, 150,000 loans) and re-ran everything. Nothing breaks outright, but `GET /books` is the only query whose cost grows with the amount of data:

| `GET /books` at 10x | Plan | Execution |
| --- | --- | --- |
| `OFFSET 0` | `GroupAggregate` that streams `books_pkey` and stops after 50 books | 0.44 ms |
| `OFFSET 200` | Same streaming plan | 1.8 ms |
| `OFFSET 2400` (last page) | `HashAggregate` over all 2,500 books | 10.5 ms |

The reason is `OFFSET`. To return page N, PostgreSQL must still compute and discard every book before it, so the cost climbs with page depth. At 10x the deepest page costs about ten times what the same page cost at 1x (1.1 ms), in line with the data growth. The planner also changes strategy between early and late pages, which is what makes this one hard to reason about from a single plan.

It is still only about 10 ms, so this is the first thing to degrade and not something broken. At 100x, assuming the same linear growth, the last page would be around 100 ms and every page would be competing with checkouts for the same connections.

**What I would do about it:** switch to keyset pagination (`WHERE b.id > $lastSeenId ORDER BY b.id LIMIT 50`) so every page costs the same regardless of depth. I measured that variant for the last page at 10x and it took about 2 ms instead of 10.5 ms. If counts ever become the bottleneck, store `available_copies` in a maintained column or materialised view instead of recomputing it, but that reintroduces the "two sources of truth" problem from section 1, so do it only when the measurements demand it.

### Query C (latent): the foreign-key check when deleting a member or copy

There is no delete endpoint today, so nothing runs this. But `ON DELETE RESTRICT` means PostgreSQL has to prove no loans reference the row, and it does that with a query shaped like `SELECT 1 FROM loans WHERE member_id = $1`. **Both of the partial indexes on `loans` are unusable for that check**, because it has no `returned_at IS NULL` condition. So the check reads the whole table:

```text
15,000 loans:   Seq Scan on loans   Rows Removed by Filter: 14961   0.8 ms
150,000 loans:  Seq Scan on loans   Rows Removed by Filter: 149958  11.1 ms
```

That is linear in table size. If you ever add `DELETE /members/:id` or `DELETE /copies/:id`, add plain indexes on `loans (member_id)` and `loans (copy_id)` in the same migration.

### The remaining queries

- `createLoan` and `returnLoan` are all primary-key lookups plus one insert or update. They stay flat as data grows. `returnLoan` locks a single row.
- `GET /members` has the same `LIMIT/OFFSET` pattern as `/books` but without joins, so it degrades much more slowly. Both list endpoints also run `COUNT(*)` for `total`, which reads the whole table. That is trivial on `books` and `members` (about 0.3 ms at 10x), and the same count on `loans` would cost about 7 ms at 150,000 rows, so don't add a `loans` total to any endpoint.

---

## 5. Changing the schema safely

- **Add a new numbered file in `migrations/`** (`003_...sql`). Never edit `001` or `002` once they have run anywhere, because `schema_migrations` only records the filename, so edits would be silently skipped on existing databases.
- **Each migration runs inside a transaction** (`migrate.js`). That means `CREATE INDEX CONCURRENTLY` will fail there. A plain `CREATE INDEX` on `loans` takes a lock that blocks writes while it builds, which is fine at 15,000 rows and not fine at 15 million.
- **Migrations run automatically on server start** (`AUTO_MIGRATE=true`). There is no lock around them, so if you ever run two app instances at once, both can try to apply the same new file and one will fail on the `schema_migrations` primary key. Run migrations as a separate step before deploying more than one instance.
- **Re-run the benchmark** (`npm run benchmark`) after touching indexes, and check `Heap Fetches: 0` on Query A and the plan shape of Query B.
- **Update the error handling** if you rename `idx_loans_one_active_per_copy`: `isCopyAlreadyOnLoanError` in `store.js` matches on that exact name.

---

## 6. Running it

The full instructions are in the [README](../README.md). In short:

```bash
docker compose up --build          # PostgreSQL 16 + API, migrates and seeds 15,000 loans
docker compose exec app npm test   # 7 integration tests
docker compose exec app npm run benchmark
```

Without Docker: Node 20+, a local PostgreSQL, then `npm install && npm run migrate && npm run seed && npm start`.
