-- #776 — DB-level enforcement of the double-entry invariant Σ(DEBIT) == Σ(CREDIT)
-- per LedgerTransaction. The app-level guard in postLedgerTxn() is the first line;
-- this CONSTRAINT TRIGGER is the backstop that makes an unbalanced transaction
-- impossible to COMMIT even via raw SQL, a future code path, or a partial migration.
--
-- DEFERRABLE INITIALLY DEFERRED so the check runs once at COMMIT — after all of a
-- transaction's entries are inserted — not after each row (a balanced txn is
-- transiently unbalanced mid-insert).
--
-- prisma db push / migrate do NOT manage triggers, so this file is applied
-- separately: `npm run db:triggers` (idempotent) after every push/reset. See
-- docs/finance/20-ledger/06-integrity-and-reconciliation.md.
--
-- Statements are separated by `-- SPLIT` because Prisma's $executeRawUnsafe runs a
-- single statement per call (extended protocol); the apply script splits on it.
--
-- Every function pins `SET search_path = public, pg_temp`, so its bare names
-- resolve in public and a session temp table can never stand in for them.

DROP TRIGGER IF EXISTS ledger_txn_balanced ON "LedgerEntry";
-- SPLIT
CREATE OR REPLACE FUNCTION assert_ledger_txn_balanced() RETURNS trigger AS $$
DECLARE
  txn_id text;
  imbalance bigint;
BEGIN
  txn_id := COALESCE(NEW."transactionId", OLD."transactionId");
  SELECT COALESCE(
           SUM(CASE WHEN "direction" = 'DEBIT' THEN "amountPaise" ELSE -"amountPaise" END),
           0)
    INTO imbalance
    FROM "LedgerEntry"
   WHERE "transactionId" = txn_id;
  IF imbalance <> 0 THEN
    RAISE EXCEPTION
      'Ledger transaction % is unbalanced by % paise (Sum(DEBIT) - Sum(CREDIT) != 0)',
      txn_id, imbalance;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
-- SPLIT
CREATE CONSTRAINT TRIGGER ledger_txn_balanced
  AFTER INSERT OR UPDATE OR DELETE ON "LedgerEntry"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION assert_ledger_txn_balanced();
-- SPLIT
-- The journal is append-only. Nothing in the codebase UPDATEs or DELETEs a
-- LedgerEntry / LedgerTransaction (postLedgerTxn in lib/payments/ledger/post.ts
-- only inserts them), so a raise trigger costs nothing and makes an edit
-- impossible via raw SQL or a future code path. Same shape as
-- review_revision_immutable in check-constraints.sql.
DROP TRIGGER IF EXISTS ledger_entry_immutable ON "LedgerEntry";
-- SPLIT
CREATE OR REPLACE FUNCTION assert_ledger_entry_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'LedgerEntry % is immutable (% refused)', OLD."id", TG_OP;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
-- SPLIT
CREATE TRIGGER ledger_entry_immutable
  BEFORE UPDATE OR DELETE ON "LedgerEntry"
  FOR EACH ROW
  EXECUTE FUNCTION assert_ledger_entry_immutable();
-- SPLIT
DROP TRIGGER IF EXISTS ledger_transaction_immutable ON "LedgerTransaction";
-- SPLIT
CREATE OR REPLACE FUNCTION assert_ledger_transaction_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'LedgerTransaction % is immutable (% refused)', OLD."id", TG_OP;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
-- SPLIT
CREATE TRIGGER ledger_transaction_immutable
  BEFORE UPDATE OR DELETE ON "LedgerTransaction"
  FOR EACH ROW
  EXECUTE FUNCTION assert_ledger_transaction_immutable();
