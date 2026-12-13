-- The class session numbers a seat was sold, written with its count at checkout; empty on every
-- other row. Existing rows keep the empty default: the dev seed is reloaded, production has none.

BEGIN;
SET LOCAL lock_timeout = '3s';

ALTER TABLE "AppointmentParticipant" ADD COLUMN "sessionsSold" INTEGER[] DEFAULT ARRAY[]::INTEGER[];

-- Whether a list of session numbers names each number once; a CHECK cannot hold the subquery itself.
CREATE OR REPLACE FUNCTION sessions_sold_distinct(p_sessions INTEGER[]) RETURNS boolean AS $$
  SELECT cardinality(p_sessions) = (SELECT count(DISTINCT s) FROM unnest(p_sessions) AS s);
$$ LANGUAGE sql IMMUTABLE STRICT SET search_path = public, pg_temp;

-- A list names as many sessions as the seat bought, each a positive session number, once, none NULL.
ALTER TABLE "AppointmentParticipant" ADD CONSTRAINT "participant_sessions_sold_match_count"
  CHECK (
    "sessionsSold" IS NULL
    OR cardinality("sessionsSold") = 0
    OR (
      "sessionsPurchased" IS NOT NULL
      AND cardinality("sessionsSold") = "sessionsPurchased"
      AND array_position("sessionsSold", NULL) IS NULL
      AND 0 < ALL ("sessionsSold")
      AND sessions_sold_distinct("sessionsSold")
    )
  ) NOT VALID;

COMMIT;
