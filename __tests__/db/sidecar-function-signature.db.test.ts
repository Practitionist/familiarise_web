/** check-db-sidecars finds a sidecar function by its declared arguments and return type, not by name. */
import { expect, it } from "vitest";
import prisma from "../../lib/prisma";
import { missingSidecarObjects } from "../../scripts/ci/check-db-sidecars";
import type { SidecarObject } from "../../scripts/db/sidecar-objects";

const PROBE: SidecarObject = {
  kind: "function",
  name: "sidecar_signature_probe",
  args: [],
  returns: "uuid",
  source: "probe.sql",
};
const ROLLBACK = new Error("rollback");

/** The probe's missing-object names with `ddl` applied, in a transaction that is rolled back. */
async function missingWith(ddl: string): Promise<string[]> {
  let names: string[] = [];
  await prisma
    .$transaction(async (tx) => {
      await tx.$executeRawUnsafe(ddl);
      names = (await missingSidecarObjects(tx, [PROBE])).map((o) => o.name);
      throw ROLLBACK;
    })
    .catch((error: unknown) => {
      if (error !== ROLLBACK) throw error;
    });
  return names;
}

it.each([
  [
    "an overload that takes an argument",
    "CREATE FUNCTION public.sidecar_signature_probe(integer) RETURNS uuid LANGUAGE sql AS 'SELECT gen_random_uuid()'",
  ],
  [
    "a zero-argument function with another return type",
    "CREATE FUNCTION public.sidecar_signature_probe() RETURNS text LANGUAGE sql AS 'SELECT ''x'''",
  ],
])("reports the function missing when only %s exists", async (_, ddl) => {
  expect(await missingWith(ddl)).toEqual(["sidecar_signature_probe"]);
});

it("finds the function with its declared arguments and return type", async () => {
  expect(
    await missingWith(
      "CREATE FUNCTION public.sidecar_signature_probe() RETURNS uuid LANGUAGE sql AS 'SELECT gen_random_uuid()'",
    ),
  ).toEqual([]);
});
