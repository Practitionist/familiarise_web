-- uuidv7(): an RFC 9562 version-7 uuid (48-bit Unix-ms timestamp, then random bits) for the raw
-- SQL inserts that mint row ids. Postgres 18 ships uuidv7() in pg_catalog, which name lookup
-- searches before public, so on 18 those inserts reach the built-in and this file is dropped.
-- Not monotonic within one millisecond. Pins `SET search_path = public, pg_temp` like every
-- sidecar function. Runs inside the applier's transaction.
CREATE OR REPLACE FUNCTION public.uuidv7() RETURNS uuid
LANGUAGE sql VOLATILE PARALLEL SAFE
SET search_path = public, pg_temp
AS $$
  SELECT encode(
    set_bit(
      set_bit(
        overlay(
          uuid_send(gen_random_uuid())
          PLACING substring(int8send(floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint) FROM 3)
          FROM 1 FOR 6
        ),
        52, 1
      ),
      53, 1
    ),
    'hex'
  )::uuid
$$;
