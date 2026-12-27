/** The uuidv7() sidecar, and the raw session-end insert that mints its row ids with it. */
import { expect, it } from "vitest";
import { randomUUID } from "node:crypto";

import { recordSessionEnds } from "../../lib/auth/session-access-log";
import prisma from "../../lib/prisma";

const V7 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

it("returns distinct version-7, variant-10 uuids stamped with the current millisecond", async () => {
  const before = Date.now();
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT uuidv7()::text AS id FROM generate_series(1, 1000)`;
  const after = Date.now();
  expect(new Set(rows.map((r) => r.id)).size).toBe(1000);
  for (const { id } of rows) {
    expect(id).toMatch(V7);
    // The first 48 bits are Unix ms; Postgres 17's uuid_extract_timestamp reads only version 1.
    const ms = Number.parseInt(id.replaceAll("-", "").slice(0, 12), 16);
    expect(ms).toBeGreaterThanOrEqual(before - 5_000);
    expect(ms).toBeLessThanOrEqual(after + 5_000);
  }
});

it("stamps a session's end under a uuidv7() row id", async () => {
  const sessionId = randomUUID();
  const now = new Date();
  await expect(
    recordSessionEnds(
      prisma,
      [
        {
          id: sessionId,
          userId: null,
          ipAddress: null,
          userAgent: null,
          createdAt: now,
          expiresAt: new Date(now.getTime() + 3_600_000),
        },
      ],
      "SIGN_OUT",
      now,
    ),
  ).resolves.toBe(true);
  const row = await prisma.sessionAccessLog.findUniqueOrThrow({
    where: { sessionId },
    select: { id: true },
  });
  expect(row.id).toMatch(V7);
});
