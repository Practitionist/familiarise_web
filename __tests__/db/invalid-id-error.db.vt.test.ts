/** The error a real `uuid` column raises for a malformed id is the one the shared error path maps to 400. */
import { beforeAll, expect, it } from "vitest";
import { apiError } from "../../lib/errors/api-error";
import { isInvalidUuidInput } from "../../lib/db/pg-errors";
import prisma from "../../lib/prisma";
import { assertDisposableDatabase } from "./guard";

beforeAll(() => assertDisposableDatabase());

async function caught(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("expected the read to fail");
}

it.each([
  [
    "a model read",
    () => prisma.user.findUnique({ where: { id: "not-a-uuid" } }),
  ],
  [
    "a raw query",
    () => prisma.$queryRaw`SELECT 1 FROM "User" WHERE id = ${"nope"}`,
  ],
])("%s with a malformed id answers 400 INVALID_ID", async (_label, run) => {
  const error = await caught(run);
  expect(isInvalidUuidInput(error)).toBe(true);
  const res = apiError({ tag: "[db-tier]", error });
  expect(res.status).toBe(400);
  await expect(res.json()).resolves.toMatchObject({ code: "INVALID_ID" });
});

it("a 22P02 on an enum stays a fault", async () => {
  const error = await caught(
    () =>
      prisma.$queryRaw`SELECT 1 FROM "Payment" WHERE "paymentStatus" = ${"PAID?"}::"PaymentStatus"`,
  );
  expect(isInvalidUuidInput(error)).toBe(false);
});
