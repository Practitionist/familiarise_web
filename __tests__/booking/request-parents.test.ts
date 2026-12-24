/**
 * @vitest-environment node
 */

/**
 * The request and trial doors lock every row their inserts reference before
 * the lead is decided: accounts, the learner's profile, the tagged
 * organisation when there is one, then the plan.
 */
import { expect, it, vi } from "vitest";
import { lockRequestParentsInTx } from "../../lib/booking/request-parents";

type Tx = Parameters<typeof lockRequestParentsInTx>[0];

/** A transaction that records each statement's SQL text and values, in order. */
function recordingTx() {
  const statements: { sql: string; values: unknown[] }[] = [];
  const $executeRaw = vi.fn(
    async (pieces: TemplateStringsArray, ...values: unknown[]) => {
      statements.push({ sql: pieces.join("?"), values });
      return 0;
    },
  );
  return { tx: { $executeRaw } as unknown as Tx, statements };
}

const tableOf = (sql: string) => /FROM "?(\w+)"?/.exec(sql)?.[1];

const PARENTS = {
  userIds: ["u_learner", "u_expert"],
  learnerProfileId: "cs_1",
  plan: { kind: "CONSULTATION", id: "plan_1" },
} as const;

it("locks the tagged organisation's row after the accounts and the learner's profile, before the plan", async () => {
  const { tx, statements } = recordingTx();

  await lockRequestParentsInTx(tx, { ...PARENTS, organizationId: "org_1" });

  expect(statements.map(({ sql }) => tableOf(sql))).toEqual([
    "User",
    "LearnerProfile",
    "Organization",
    "ConsultationPlan",
  ]);
  const organisation = statements[2];
  expect(organisation.sql).toBe(
    'SELECT 1 FROM "Organization" WHERE "id" = ? FOR KEY SHARE',
  );
  expect(organisation.values).toEqual(["org_1"]);
});

it("takes every lock as a key share, the strength the inserts' foreign keys take", async () => {
  const { tx, statements } = recordingTx();

  await lockRequestParentsInTx(tx, {
    userIds: ["u_learner", "u_expert"],
    learnerProfileId: "cs_1",
    organizationId: "org_1",
    plan: { kind: "MENTORSHIP", id: "plan_2" },
  });

  expect(statements).toHaveLength(4);
  expect(tableOf(statements[3].sql)).toBe("MentorshipPlan");
  for (const { sql } of statements) expect(sql).toMatch(/ FOR KEY SHARE$/);
});

it("locks no organisation row for a request tagged with none", async () => {
  const { tx, statements } = recordingTx();

  await lockRequestParentsInTx(tx, { ...PARENTS, organizationId: null });

  expect(statements.map(({ sql }) => tableOf(sql))).toEqual([
    "User",
    "LearnerProfile",
    "ConsultationPlan",
  ]);
});
