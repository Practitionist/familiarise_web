/**
 * Holds the erasure to the catalog of the real database: every row that would cascade with an
 * account and every text column under one is in `__tests__/fixtures/erasure-inventory.ts`, and the
 * code does what that list says.
 */
import { expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import "../fixtures/erasure-vendors-succeed.vt";
import prisma from "../../lib/prisma";
import { newId } from "../../lib/ids/new-id";
import { CASCADES, COLUMNS, type Subject } from "../fixtures/erasure-inventory";
import { clientOf, seedSubject } from "./erasure-harness";
import { relaxedInsert } from "./relaxed-insert-harness";
import { inRolledBackTransaction } from "./rollback-harness";
import { seedDualRole } from "./booking/harness";
import { seedUser } from "./seed";

import { hasRetainedHistory } from "../../lib/compliance/erasure/account-removal";
import { scrubUser } from "../../lib/compliance/erasure/scrub-user";

/** Every table that cascades from `User`, at any depth, with the key that does it. */
const CASCADING = `
  WITH RECURSIVE cascade AS (
    SELECT c.conrelid, c.confrelid, c.conkey FROM pg_constraint c
      WHERE c.contype = 'f' AND c.confdeltype = 'c' AND c.confrelid = to_regclass('"User"')
    UNION
    SELECT c.conrelid, c.confrelid, c.conkey FROM pg_constraint c
      JOIN cascade ON c.confrelid = cascade.conrelid
      WHERE c.contype = 'f' AND c.confdeltype = 'c'
  )`;

/** Implicit many-to-many tables hold only a pair of ids. */
const isJoinTable = (table: string) => table.startsWith("_");

async function cascadingKeys() {
  const rows = await prisma.$queryRawUnsafe<
    { key: string; table: string; column: string; parent: string }[]
  >(`${CASCADING}
    SELECT t.relname AS "table", p.relname AS parent, a.attname AS "column",
           t.relname || '.' || a.attname AS key
      FROM cascade c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_class p ON p.oid = c.confrelid
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]`);
  return rows.filter((row) => !isJoinTable(row.table));
}

/** The text, JSON and binary columns of those tables and of any that names an account, a profile or an event plan. */
async function textColumns() {
  return prisma.$queryRawUnsafe<
    { table: string; column: string; type: string }[]
  >(`${CASCADING},
    tables AS (
      SELECT conrelid AS oid FROM cascade
      UNION SELECT to_regclass('"User"')
      UNION SELECT conrelid FROM pg_constraint WHERE contype = 'f' AND confrelid IN
        (to_regclass('"User"'), to_regclass('"ExpertProfile"'), to_regclass('"LearnerProfile"'))
      UNION SELECT conrelid FROM pg_constraint WHERE contype = 'f' AND confdeltype = 'c' AND confrelid IN
        (to_regclass('"WebinarPlan"'), to_regclass('"ClassPlan"'))
    )
    SELECT t.relname AS "table", a.attname AS "column", y.typname AS type
      FROM tables JOIN pg_class t ON t.oid = tables.oid
      JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum > 0 AND NOT a.attisdropped
      JOIN pg_type y ON y.oid = a.atttypid
     WHERE y.typname IN ('text', 'varchar', 'bpchar', '_text', '_varchar', 'json', 'jsonb', 'bytea')`);
}

const words = (list = "") => list.split(" ").filter(Boolean);

function listedColumns(): string[] {
  return Object.entries(COLUMNS).flatMap(([table, entry]) =>
    [
      entry.deleted,
      entry.cleared,
      ...Object.keys(entry.kept ?? {}),
      ...Object.keys(entry.undecided ?? {}),
    ]
      .flatMap(words)
      .map((column) => `${table}.${column}`),
  );
}

const sorted = (list: string[]) => [...new Set(list)].sort();

it("decides about every row that would cascade with an account", async () => {
  expect(sorted(Object.keys(CASCADES))).toEqual(
    sorted((await cascadingKeys()).map((row) => row.key)),
  );
});

it("decides about every text column under an account, once", async () => {
  const listed = listedColumns();
  expect([...listed].sort()).toEqual(sorted(listed));
  expect(sorted(listed)).toEqual(
    sorted((await textColumns()).map((row) => `${row.table}.${row.column}`)),
  );
});

const PARENTS: Record<string, keyof Subject> = {
  User: "user",
  ExpertProfile: "expert",
  LearnerProfile: "learner",
  ConsultationPlan: "consultationPlan",
  MentorshipPlan: "mentorshipPlan",
  DigitalProduct: "product",
};

/** Seeded with the person, so a second row of its own would say nothing. */
const SEEDED = ["ExpertProfile.userId", "LearnerProfile.userId"];

it("keeps the account row for every row that must outlive it, and for no other", async () => {
  const wrong: string[] = [];
  for (const { key, table, column, parent } of await cascadingKeys()) {
    const owner = PARENTS[parent];
    const fate = CASCADES[key];
    if (!owner || !fate || SEEDED.includes(key)) continue;
    const kept = await inRolledBackTransaction(async (tx) => {
      const subject = await seedSubject(tx);
      await relaxedInsert(tx, table, {
        ...("keeps" in fate ? fate.row : {}),
        [column]: subject[owner],
      });
      return hasRetainedHistory(tx, subject.user);
    });
    if (kept !== "keeps" in fate) {
      wrong.push(`${key}: ${kept ? "keeps" : "lets go of"} the account row`);
    }
  }
  expect(wrong).toEqual([]);
}, 120_000);

const MARK = "zqxj";
const marked = (type: string) => {
  if (type.startsWith("_")) return [MARK];
  if (type === "bytea") return Buffer.from(MARK);
  return type.startsWith("json") ? JSON.stringify(MARK) : MARK;
};

it("clears every column the list says it clears", async () => {
  const { userId, expertProfileId, learnerProfileId } = await seedDualRole();
  const types = new Map(
    (await textColumns()).map((row) => [
      `${row.table}.${row.column}`,
      row.type,
    ]),
  );
  const subject: Subject = {
    user: userId,
    expert: expertProfileId,
    learner: learnerProfileId,
    consultationPlan: randomUUID(),
    mentorshipPlan: randomUUID(),
    product: randomUUID(),
    report: randomUUID(),
    booking: randomUUID(),
    review: newId(),
    productReview: newId(),
    stranger: (await seedUser()).userId,
    classPlan: randomUUID(),
  };
  const seeded: Record<string, string> = {
    User: userId,
    ExpertProfile: expertProfileId,
    LearnerProfile: learnerProfileId,
  };
  const targets = Object.entries(COLUMNS).flatMap(([table, entry]) => {
    const columns = [...words(entry.deleted), ...words(entry.cleared)];
    return columns.length > 0 ? [{ table, entry, columns }] : [];
  });

  const left = await inRolledBackTransaction(async (tx) => {
    await relaxedInsert(tx, "Appointment", { id: subject.booking });
    for (const { table, entry, columns } of targets) {
      const values = Object.fromEntries(
        columns.map((column) => [
          column,
          marked(types.get(`${table}.${column}`) ?? "text"),
        ]),
      );
      if (seeded[table]) {
        const names = Object.keys(values);
        await tx.$executeRawUnsafe(
          `UPDATE "${table}" SET ${names.map((n, i) => `"${n}" = $${i + 2}`).join(", ")} WHERE "id" = $1`,
          seeded[table],
          ...Object.values(values),
        );
        continue;
      }
      if (!entry.row) throw new Error(`${table} does not say whose row it is`);
      await relaxedInsert(tx, table, { ...values, ...entry.row(subject) });
    }
    await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = origin`);

    await scrubUser(clientOf(tx), userId, { selfService: true });

    const leaks: string[] = [];
    for (const { table, columns } of targets) {
      for (const column of columns) {
        const [{ count }] = await tx.$queryRawUnsafe<{ count: number }[]>(
          `SELECT count(*)::int AS count FROM "${table}" WHERE "${column}"::text LIKE '%${MARK}%'`,
        );
        if (count > 0) leaks.push(`${table}.${column}`);
      }
    }
    return leaks;
  });

  expect(left).toEqual([]);
}, 60_000);
