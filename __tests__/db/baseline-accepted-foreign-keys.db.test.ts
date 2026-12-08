/**
 * The accepted foreign keys on real Postgres: a new key refuses a dangling id,
 * a Restrict relation refuses to delete a parent that a child names, and a
 * SetNull relation clears the child's column instead.
 */
import { randomUUID } from "node:crypto";

import {
  isForeignKeyViolation,
  isUniqueViolation,
} from "../../lib/db/pg-errors";
import { fkInsert } from "./fk-insert-harness";
import { inRolledBackTransaction } from "./rollback-harness";

interface Relation {
  parent: string;
  child: string;
  column: string;
  /** Columns the parent row needs, such as a date old enough for an append-only guard. */
  parentValues?: Record<string, unknown>;
}

const RESTRICT: Relation[] = [
  {
    parent: "OrganizationPayout",
    child: "OrganizationEarnings",
    column: "releasedFromPayoutId",
  },
  { parent: "Payment", child: "ParkedCapture", column: "paymentId" },
  {
    parent: "ops_action_logs",
    child: "ops_action_proposals",
    column: "executedOpsActionLogId",
    // The append-only guard refuses to delete a log row younger than two years.
    parentValues: { createdAt: new Date("2020-01-01T00:00:00Z") },
  },
  { parent: "Payment", child: "PaymentLeg", column: "paymentId" },
  { parent: "Payment", child: "ReferralCreditUsage", column: "paymentId" },
  {
    parent: "ReferralCredit",
    child: "ReferralCreditUsage",
    column: "creditId",
  },
  {
    parent: "Payment",
    child: "ExpertCustomerRelationship",
    column: "firstPaymentId",
  },
  { parent: "organizations", child: "Payment", column: "organizationId" },
  { parent: "organizations", child: "Payment", column: "hostOrganizationId" },
  { parent: "BillingAccount", child: "Payment", column: "billingAccountId" },
  { parent: "users", child: "Referral", column: "referredUserId" },
  { parent: "Referral", child: "ConsultantFeeWaiver", column: "referralId" },
  {
    parent: "ConsultationPlan",
    child: "Consultation",
    column: "consultationPlanId",
  },
  {
    parent: "SubscriptionPlan",
    child: "Subscription",
    column: "subscriptionPlanId",
  },
  { parent: "WebinarPlan", child: "Webinar", column: "webinarPlanId" },
  { parent: "ClassPlan", child: "Class", column: "classPlanId" },
  {
    parent: "ConsulteeProfile",
    child: "Consultation",
    column: "requestedById",
  },
  {
    parent: "ConsulteeProfile",
    child: "Subscription",
    column: "requestedById",
  },
];

const SET_NULL: Relation[] = [
  {
    parent: "organizations",
    child: "org_workspace_profiles",
    column: "defaultLandingOrganizationId",
  },
  { parent: "users", child: "ModerationReport", column: "assignedToId" },
];

const NEW_KEYS: Relation[] = [...RESTRICT.slice(0, 3), ...SET_NULL];

const refusal = (run: Promise<unknown>) =>
  run.then(
    () => null,
    (error: unknown) => error,
  );

describe("baseline accepted foreign keys", () => {
  it.each(NEW_KEYS)(
    "$child.$column refuses an id that names no $parent row",
    async ({ child, column }) => {
      const error = await inRolledBackTransaction((tx) =>
        refusal(fkInsert(tx, child, { [column]: randomUUID() })),
      );
      expect(isForeignKeyViolation(error)).toBe(true);
    },
  );

  it.each(RESTRICT)(
    "$parent cannot be deleted while a $child row names it by $column",
    async ({ parent, child, column, parentValues }) => {
      const error = await inRolledBackTransaction(async (tx) => {
        const parentId = await fkInsert(tx, parent, parentValues ?? {});
        await fkInsert(tx, child, { [column]: parentId });
        return refusal(
          tx.$executeRawUnsafe(
            `DELETE FROM "${parent}" WHERE "id" = $1`,
            parentId,
          ),
        );
      });
      expect(isForeignKeyViolation(error)).toBe(true);
    },
  );

  it.each(SET_NULL)(
    "deleting the $parent clears $child.$column",
    async ({ parent, child, column }) => {
      const remaining = await inRolledBackTransaction(async (tx) => {
        const parentId = await fkInsert(tx, parent, {});
        const childId = await fkInsert(tx, child, { [column]: parentId });
        await tx.$executeRawUnsafe(
          `DELETE FROM "${parent}" WHERE "id" = $1`,
          parentId,
        );
        const rows = await tx.$queryRawUnsafe<Record<string, string | null>[]>(
          `SELECT "${column}" AS ref FROM "${child}" WHERE "id" = $1`,
          childId,
        );
        return rows[0]?.ref;
      });
      expect(remaining).toBeNull();
    },
  );

  it("one executed log row backs at most one proposal", async () => {
    const error = await inRolledBackTransaction(async (tx) => {
      const logId = await fkInsert(tx, "ops_action_logs", {});
      await fkInsert(tx, "ops_action_proposals", {
        executedOpsActionLogId: logId,
      });
      return refusal(
        fkInsert(tx, "ops_action_proposals", { executedOpsActionLogId: logId }),
      );
    });
    expect(isUniqueViolation(error)).toBe(true);
  });
});
