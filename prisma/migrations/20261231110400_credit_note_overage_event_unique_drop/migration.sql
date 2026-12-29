-- The unique built in the folder before already keeps one note per event for every note without a refund.
DROP INDEX CONCURRENTLY "CreditNote_overageEventId_key";
