-- 001_initial_schema.sql
-- Core library data model: books -> copies -> loans <- members

CREATE TABLE IF NOT EXISTS books (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  isbn TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  author TEXT NOT NULL,
  published_year INTEGER CHECK (
    published_year IS NULL OR (published_year >= 1000 AND published_year <= 2100)
  ),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS copies (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE RESTRICT,
  barcode TEXT NOT NULL UNIQUE,
  condition TEXT NOT NULL DEFAULT 'good' CHECK (
    condition IN ('new', 'good', 'fair', 'damaged')
  ),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS members (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS loans (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  copy_id INTEGER NOT NULL REFERENCES copies(id) ON DELETE RESTRICT,
  member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE RESTRICT,
  borrowed_at TIMESTAMPTZ NOT NULL,
  due_at TIMESTAMPTZ NOT NULL,
  returned_at TIMESTAMPTZ,
  CHECK (due_at >= borrowed_at),
  CHECK (returned_at IS NULL OR returned_at >= borrowed_at)
);

-- Database-enforced invariant preventing double lending:
-- A copy can have unlimited historical returned loans (returned_at IS NOT NULL),
-- but at most ONE active loan (returned_at IS NULL) at any point in time.
CREATE UNIQUE INDEX IF NOT EXISTS idx_loans_one_active_per_copy
  ON loans (copy_id)
  WHERE returned_at IS NULL;

-- Supports book -> copies lookups (e.g. GET /books availability counts).
CREATE INDEX IF NOT EXISTS idx_copies_book_id
  ON copies (book_id);
