-- What a class seat got back per session number: one row per payment and session number holds the
-- session's unit, the most it may get back and what it got back, and one append-only entry per change
-- names the door. Additive: the previous build writes no rows, and its returns stay guarded by key.

BEGIN;
SET LOCAL lock_timeout = '3s';

CREATE TYPE "SessionReturnKind" AS ENUM ('REFUND', 'OWED_MARKER', 'CREDIT_RETURN', 'SEAT_CLOSE', 'GIVE_BACK', 'RETAKE');

CREATE TABLE "SessionReturn" (
    "id" UUID NOT NULL,
    "paymentId" UUID NOT NULL,
    "appointmentId" UUID NOT NULL,
    "ordinal" INTEGER NOT NULL,
    "unitPaise" BIGINT NOT NULL,
    "capPaise" BIGINT NOT NULL,
    "returnedPaise" BIGINT NOT NULL DEFAULT 0,
    "closedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "SessionReturn_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SessionReturn_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SessionReturn_appointmentId_fkey" FOREIGN KEY ("appointmentId") REFERENCES "Appointment"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    -- Session numbers start at 1; 0 is the seat's rounding residue.
    CONSTRAINT "session_return_ordinal" CHECK ("ordinal" >= 0),
    -- What a session got back stays within its cap and its unit as they stand: a lowered unit limits it without
    -- touching the cap a release set.
    CONSTRAINT "session_return_within_cap" CHECK (0 <= "returnedPaise" AND "returnedPaise" <= "capPaise" AND "returnedPaise" <= "unitPaise"),
    -- Only a seat release lowers the cap below the unit.
    CONSTRAINT "session_return_open_cap" CHECK ("closedAt" IS NOT NULL OR "capPaise" = "unitPaise")
);

CREATE TABLE "SessionReturnEntry" (
    "id" UUID NOT NULL,
    "sessionReturnId" UUID NOT NULL,
    "kind" "SessionReturnKind" NOT NULL,
    "deltaPaise" BIGINT NOT NULL,
    "returnedTotalPaise" BIGINT NOT NULL,
    "sourceKey" TEXT NOT NULL,
    -- The refund row that made the change. No foreign key: a reservation the gateway's own row replaced is deleted, and
    -- its entries keep its id while its hold moves to that row by a give-back and a new entry.
    "refundId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SessionReturnEntry_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SessionReturnEntry_sessionReturnId_fkey" FOREIGN KEY ("sessionReturnId") REFERENCES "SessionReturn"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    -- Only a release may add nothing: it closes the session at what it already got back.
    CONSTRAINT "session_return_entry_delta" CHECK ("deltaPaise" <> 0 OR "kind" = 'SEAT_CLOSE'),
    CONSTRAINT "session_return_entry_total" CHECK ("returnedTotalPaise" >= 0),
    CONSTRAINT "session_return_entry_source" CHECK (length("sourceKey") > 0),
    -- A refund's own entry, its give-back and its retake name the refund row.
    CONSTRAINT "session_return_entry_refund" CHECK (
      "kind" NOT IN ('REFUND', 'CREDIT_RETURN', 'GIVE_BACK', 'RETAKE') OR "refundId" IS NOT NULL)
);

ALTER TABLE "SessionReturn" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "SessionReturnEntry" ENABLE ROW LEVEL SECURITY;

-- One row per payment and session number; also the per-payment read.
CREATE UNIQUE INDEX "SessionReturn_paymentId_ordinal_key" ON "SessionReturn"("paymentId", "ordinal");
CREATE INDEX "SessionReturn_appointmentId_idx" ON "SessionReturn"("appointmentId");
CREATE INDEX "SessionReturnEntry_sessionReturnId_idx" ON "SessionReturnEntry"("sessionReturnId");
CREATE INDEX "SessionReturnEntry_refundId_idx" ON "SessionReturnEntry"("refundId");
CREATE INDEX "SessionReturnEntry_sourceKey_idx" ON "SessionReturnEntry"("sourceKey");

-- A row starts with nothing returned and open, so every change after it is an update its entries follow.
CREATE OR REPLACE FUNCTION assert_session_return_starts_empty() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'SessionReturn for payment % session % inserted with % returned or closed',
    NEW."paymentId", NEW."ordinal", NEW."returnedPaise";
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
CREATE TRIGGER session_return_starts_empty
  BEFORE INSERT ON "SessionReturn"
  FOR EACH ROW
  WHEN (NEW."returnedPaise" <> 0 OR NEW."closedAt" IS NOT NULL)
  EXECUTE FUNCTION assert_session_return_starts_empty();

-- A row keeps its payment, class and session number; a closed session stays closed and its cap never rises.
CREATE OR REPLACE FUNCTION assert_session_return_fixed() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'SessionReturn % cannot be deleted', OLD."id";
  END IF;
  IF NEW."paymentId" IS DISTINCT FROM OLD."paymentId"
     OR NEW."appointmentId" IS DISTINCT FROM OLD."appointmentId"
     OR NEW."ordinal" IS DISTINCT FROM OLD."ordinal" THEN
    RAISE EXCEPTION 'SessionReturn % changed its payment, class or session number', OLD."id";
  END IF;
  IF OLD."closedAt" IS NOT NULL
     AND (NEW."closedAt" IS DISTINCT FROM OLD."closedAt" OR NEW."capPaise" > OLD."capPaise") THEN
    RAISE EXCEPTION 'SessionReturn % is closed: its close and cap cannot be undone', OLD."id";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
CREATE TRIGGER session_return_fixed
  BEFORE UPDATE OR DELETE ON "SessionReturn"
  FOR EACH ROW
  EXECUTE FUNCTION assert_session_return_fixed();

CREATE OR REPLACE FUNCTION assert_session_return_entry_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'SessionReturnEntry % is append-only (% refused)', OLD."id", TG_OP;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
CREATE TRIGGER session_return_entry_append_only
  BEFORE UPDATE OR DELETE ON "SessionReturnEntry"
  FOR EACH ROW
  EXECUTE FUNCTION assert_session_return_entry_append_only();

-- An entry follows its row's update in the same transaction: it carries the row's total as it now stands, and that
-- total less its own change is what the row's earlier entries sum to.
CREATE OR REPLACE FUNCTION assert_session_return_entry_chained() RETURNS trigger AS $$
DECLARE
  current_total bigint;
  prior_total bigint;
BEGIN
  SELECT "returnedPaise" INTO current_total FROM "SessionReturn" WHERE "id" = NEW."sessionReturnId";
  IF current_total IS DISTINCT FROM NEW."returnedTotalPaise" THEN
    RAISE EXCEPTION 'SessionReturnEntry for % says total %, the row holds %',
      NEW."sessionReturnId", NEW."returnedTotalPaise", current_total;
  END IF;
  SELECT COALESCE(SUM("deltaPaise"), 0) INTO prior_total
    FROM "SessionReturnEntry" WHERE "sessionReturnId" = NEW."sessionReturnId";
  IF prior_total <> NEW."returnedTotalPaise" - NEW."deltaPaise" THEN
    RAISE EXCEPTION 'SessionReturnEntry for % changes the total by % to %, but the entries before it sum to %',
      NEW."sessionReturnId", NEW."deltaPaise", NEW."returnedTotalPaise", prior_total;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
CREATE TRIGGER session_return_entry_chained
  BEFORE INSERT ON "SessionReturnEntry"
  FOR EACH ROW
  EXECUTE FUNCTION assert_session_return_entry_chained();

-- At commit, a row's returned total is the sum of its entries: no change without its entry, no entry without its change.
CREATE OR REPLACE FUNCTION assert_session_return_matches_entries(p_session_return_id UUID) RETURNS void AS $$
DECLARE
  row_total bigint;
  entry_total bigint;
BEGIN
  SELECT "returnedPaise" INTO row_total FROM "SessionReturn" WHERE "id" = p_session_return_id;
  SELECT COALESCE(SUM("deltaPaise"), 0) INTO entry_total
    FROM "SessionReturnEntry" WHERE "sessionReturnId" = p_session_return_id;
  IF row_total IS DISTINCT FROM entry_total THEN
    RAISE EXCEPTION 'SessionReturn % holds % returned, its entries sum to %',
      p_session_return_id, row_total, entry_total
      USING ERRCODE = 'check_violation';
  END IF;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;

CREATE OR REPLACE FUNCTION assert_session_return_matches_entries_on_row() RETURNS trigger AS $$
BEGIN
  PERFORM assert_session_return_matches_entries(NEW."id");
  RETURN NULL;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
CREATE CONSTRAINT TRIGGER session_return_matches_entries
  AFTER UPDATE ON "SessionReturn"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION assert_session_return_matches_entries_on_row();

CREATE OR REPLACE FUNCTION assert_session_return_matches_entries_on_entry() RETURNS trigger AS $$
BEGIN
  PERFORM assert_session_return_matches_entries(NEW."sessionReturnId");
  RETURN NULL;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
CREATE CONSTRAINT TRIGGER session_return_entry_matches_row
  AFTER INSERT ON "SessionReturnEntry"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION assert_session_return_matches_entries_on_entry();

COMMIT;
