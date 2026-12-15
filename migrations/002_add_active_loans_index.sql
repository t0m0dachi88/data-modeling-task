-- 002_add_active_loans_index.sql
-- Covering partial composite index supporting:
--   GET /members/:memberId/loans
--   WHERE member_id = $1 AND returned_at IS NULL ORDER BY borrowed_at DESC
-- INCLUDE (id, copy_id, due_at) allows PostgreSQL to execute an Index Only Scan
-- in borrowed_at DESC order with zero heap fetches from `loans` and no Sort node.

CREATE INDEX IF NOT EXISTS idx_loans_member_active_borrowed
  ON loans (member_id, borrowed_at DESC)
  INCLUDE (id, copy_id, due_at)
  WHERE returned_at IS NULL;
