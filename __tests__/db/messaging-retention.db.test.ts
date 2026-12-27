/** Real PostgreSQL retention/replay interleavings; only the guarded disposable CI database. */
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { z } from "zod";
import prisma from "../../lib/prisma";
import { assertDisposableDatabase } from "./guard";
import { pruneMessagingRetentionTables } from "../../scripts/cleanup/prune-system-job-executions";

const NOW = new Date("2026-10-23T03:26:00.000Z");
const DAY = 86_400_000;
const rows: string[] = [];
// A stored header can hold the address, so it goes with the bodies; a tag holds none.
const LIST_UNSUBSCRIBE = {
  "List-Unsubscribe":
    "<https://familiarise.test/api/newsletter/unsubscribe?email=retention%40example.invalid&token=t>",
};
const statementSchema = z.object({
  text: z.string().startsWith("SELECT"),
  values: z.array(z.unknown()),
});
const ENV_TAG = [{ name: "env", value: "production" }];

beforeAll(() => assertDisposableDatabase());
afterEach(async () => {
  await prisma.emailOutbox.deleteMany({ where: { id: { in: rows } } });
  await prisma.emailBatchOutbox.deleteMany({ where: { id: { in: rows } } });
  rows.length = 0;
});

async function email(days: number, status: "SENT" | "DEAD_LETTER" = "SENT") {
  const id = randomUUID();
  rows.push(id);
  const age = new Date(NOW.getTime() - days * DAY);
  return prisma.emailOutbox.create({
    data: {
      id,
      recipient: "retention@example.invalid",
      subject: "Disposable database fixture",
      htmlBody: "<p>Fixture</p>",
      textBody: "Fixture",
      headers: LIST_UNSUBSCRIBE,
      tags: ENV_TAG,
      emailType: "TEST",
      status,
      createdAt: age,
      updatedAt: age,
    },
  });
}

it("preserves a dead letter requeued while retention waits for its row lock", async () => {
  const row = await email(91, "DEAD_LETTER");
  const operator = new Client({ connectionString: process.env.DATABASE_URL });
  await operator.connect();
  let sweep: ReturnType<typeof pruneMessagingRetentionTables> | undefined;
  try {
    await operator.query("BEGIN");
    await operator.query(
      'SELECT "id" FROM "EmailOutbox" WHERE "id" = $1 FOR UPDATE',
      [row.id],
    );
    sweep = pruneMessagingRetentionTables(NOW, { limit: 1 });
    const deadline = Date.now() + 5_000;
    let blocked = false;
    while (Date.now() < deadline) {
      const result = await operator.query<{ blocked: boolean }>(`
        SELECT EXISTS (
          SELECT 1 FROM pg_locks
          WHERE NOT granted AND pid <> pg_backend_pid()
            AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
        ) AS blocked
      `);
      if (result.rows[0]?.blocked) {
        blocked = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(blocked).toBe(true);
    await operator.query(
      'UPDATE "EmailOutbox" SET "status" = \'PENDING\', "updatedAt" = $2 WHERE "id" = $1',
      [row.id, NOW],
    );
    await operator.query("COMMIT");
    expect((await sweep).failedEmailsPruned).toBe(0);
    expect(
      await prisma.emailOutbox.findUnique({ where: { id: row.id } }),
    ).toMatchObject({ status: "PENDING", htmlBody: "<p>Fixture</p>" });
  } finally {
    await operator.query("ROLLBACK");
    await sweep?.catch(() => undefined);
    await operator.end();
  }
});

it("scrubs the stored headers of a sent row that has no body left, once, and nothing younger", async () => {
  const old = await email(8);
  const recent = await email(6);
  await prisma.$executeRaw`UPDATE "EmailOutbox" SET "htmlBody" = '', "textBody" = NULL
    WHERE "id" IN (${old.id}::uuid, ${recent.id}::uuid)`;

  expect(await pruneMessagingRetentionTables(NOW)).toMatchObject({
    failedEmailsBodyScrubbed: 1,
  });
  const headersOf = async (id: string) =>
    (await prisma.emailOutbox.findUniqueOrThrow({ where: { id } })).headers;
  expect(await headersOf(old.id)).toBeNull();
  expect(await headersOf(recent.id)).toEqual(LIST_UNSUBSCRIBE);
  expect(await pruneMessagingRetentionTables(NOW)).toMatchObject({
    failedEmailsBodyScrubbed: 0,
  });
});

it("finds the next mail to scrub without reading the mail already scrubbed", async () => {
  await prisma.$executeRaw`
    INSERT INTO "EmailOutbox" ("id", "recipient", "subject", "htmlBody", "emailType", "status", "updatedAt")
    SELECT uuidv7(), 'scrubbed@example.invalid', 'Scrubbed', '', 'TEST', 'SENT', ${new Date(NOW.getTime() - 20 * DAY)}
      FROM generate_series(1, 3000)`;
  const headersOnly = await email(8);
  await prisma.$executeRaw`UPDATE "EmailOutbox" SET "htmlBody" = '', "textBody" = NULL WHERE "id" = ${headersOnly.id}::uuid`;
  await prisma.$executeRaw`ANALYZE "EmailOutbox"`;

  const sent = vi.spyOn(Client.prototype, "query");
  const reader = new Client({ connectionString: process.env.DATABASE_URL });
  try {
    await pruneMessagingRetentionTables(NOW);
    const read = sent.mock.calls
      .map(([query]) => statementSchema.safeParse(query).data)
      .find((statement) => statement?.text.includes('"htmlBody" <>'));
    if (!read) throw new Error("the scrub issued no read of EmailOutbox");
    sent.mockRestore();
    await reader.connect();
    const plan = await reader.query<{ "QUERY PLAN": string }>({
      text: `EXPLAIN ${read.text}`,
      values: read.values,
    });
    expect(plan.rows.map((row) => row["QUERY PLAN"]).join("\n")).toContain(
      "FailedEmail_sent_unscrubbed_updatedAt_idx",
    );
  } finally {
    sent.mockRestore();
    await reader.end();
    await prisma.emailOutbox.deleteMany({
      where: { recipient: "scrubbed@example.invalid" },
    });
  }
});

it("scrubs legacy payloads without changing the timestamp used by 30-day retention", async () => {
  const mail = await email(8);
  const id = randomUUID();
  rows.push(id);
  const batch = await prisma.emailBatchOutbox.create({
    data: {
      id,
      idempotencyKey: id,
      emailType: "TEST",
      status: "SENT",
      payload: [{ html: "Fixture" }],
      updatedAt: mail.updatedAt,
    },
  });
  const result = await pruneMessagingRetentionTables(NOW);
  expect(result).toMatchObject({
    failedEmailsBodyScrubbed: 1,
    failedEmailBatchesScrubbed: 1,
  });
  expect(
    await prisma.emailOutbox.findUnique({ where: { id: mail.id } }),
  ).toMatchObject({
    htmlBody: "",
    textBody: null,
    headers: null,
    tags: ENV_TAG,
    sentAt: null,
    updatedAt: mail.updatedAt,
  });
  expect(
    await prisma.emailBatchOutbox.findUnique({ where: { id } }),
  ).toMatchObject({ payload: [], updatedAt: batch.updatedAt });
  const later = new Date(NOW.getTime() + 23 * DAY);
  expect(await pruneMessagingRetentionTables(later)).toMatchObject({
    failedEmailsPruned: 1,
    failedEmailBatchesPruned: 1,
  });
});

it("resumes bounded pages and retains active or younger rows", async () => {
  for (let index = 0; index < 3; index++) await email(91, "DEAD_LETTER");
  const young = await email(89, "DEAD_LETTER");
  const active = await email(91, "DEAD_LETTER");
  await prisma.emailOutbox.updateMany({
    where: { id: active.id },
    data: { status: "RETRY", nextRetryAt: NOW },
  });
  expect(await pruneMessagingRetentionTables(NOW, { limit: 2 })).toMatchObject({
    failedEmailsPruned: 2,
    hasMore: true,
  });
  expect(await pruneMessagingRetentionTables(NOW, { limit: 2 })).toMatchObject({
    failedEmailsPruned: 1,
    hasMore: false,
  });
  expect(
    await prisma.emailOutbox.findMany({
      where: { id: { in: rows } },
      select: { id: true },
    }),
  ).toEqual(expect.arrayContaining([{ id: young.id }, { id: active.id }]));
});
