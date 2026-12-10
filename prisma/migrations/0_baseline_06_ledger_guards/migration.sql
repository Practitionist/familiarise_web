-- The double-entry ledger: balanced transactions and append-only entries.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "LedgerEntry" DROP CONSTRAINT IF EXISTS "ledger_entry_amount_positive";
ALTER TABLE "LedgerEntry" ADD CONSTRAINT "ledger_entry_amount_positive"
  CHECK ("amountPaise" > 0);
ALTER TABLE "LedgerAccount" DROP CONSTRAINT IF EXISTS "ledger_account_currency_inr";
ALTER TABLE "LedgerAccount" ADD CONSTRAINT "ledger_account_currency_inr" CHECK ("currency" = 'INR');
DROP TRIGGER IF EXISTS ledger_txn_balanced ON "LedgerEntry";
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
CREATE CONSTRAINT TRIGGER ledger_txn_balanced
  AFTER INSERT OR UPDATE OR DELETE ON "LedgerEntry"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION assert_ledger_txn_balanced();
DROP TRIGGER IF EXISTS ledger_entry_immutable ON "LedgerEntry";
CREATE OR REPLACE FUNCTION assert_ledger_entry_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'LedgerEntry % is immutable (% refused)', OLD."id", TG_OP;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
CREATE TRIGGER ledger_entry_immutable
  BEFORE UPDATE OR DELETE ON "LedgerEntry"
  FOR EACH ROW
  EXECUTE FUNCTION assert_ledger_entry_immutable();
DROP TRIGGER IF EXISTS ledger_transaction_immutable ON "LedgerTransaction";
CREATE OR REPLACE FUNCTION assert_ledger_transaction_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'LedgerTransaction % is immutable (% refused)', OLD."id", TG_OP;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
CREATE TRIGGER ledger_transaction_immutable
  BEFORE UPDATE OR DELETE ON "LedgerTransaction"
  FOR EACH ROW
  EXECUTE FUNCTION assert_ledger_transaction_immutable();
COMMIT;
