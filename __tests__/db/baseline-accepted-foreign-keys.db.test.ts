/**
 * The accepted foreign keys on real Postgres: a new key refuses a dangling id,
 * a Restrict relation refuses to delete a parent that a child names, and a
 * SetNull relation clears the child's column instead.
 */
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";

import {
  isForeignKeyViolation,
  isUniqueViolation,
} from "../../lib/db/pg-errors";
import { mintInvoiceRefundCreditNote } from "../../lib/payments/operations/refund";
import { unverifiedUserPurgeWhere } from "../../lib/auth/unfinished-account-rules";
import { fkInsert } from "./fk-insert-harness";
import { inRolledBackTransaction } from "./rollback-harness";

interface Relation {
  parent: string;
  child: string;
  column: string;
}

/** "parent <- child.column": the child's column names the parent's id. */
const relations = (...specs: string[]): Relation[] =>
  specs.map((spec) => {
    const [, parent, child, column] =
      /^(\S+) <- (\S+)\.(\S+)$/.exec(spec) ?? [];
    return { parent, child, column };
  });

/** Columns a parent row needs: the append-only guard refuses to delete a log row younger than two years. */
const PARENT_VALUES: Record<string, Record<string, unknown>> = {
  OpsActionLog: { createdAt: new Date("2020-01-01T00:00:00Z") },
};

const RESTRICT = relations(
  "OrganizationPayout <- OrganizationEarnings.releasedFromPayoutId",
  "Payment <- ParkedCapture.paymentId",
  "OpsActionLog <- OpsActionProposal.executedOpsActionLogId",
  "Payment <- PaymentLeg.paymentId",
  "Payment <- ReferralCreditUsage.paymentId",
  "ReferralCredit <- ReferralCreditUsage.creditId",
  "Payment <- ExpertCustomerRelationship.firstPaymentId",
  "Organization <- Payment.organizationId",
  "Organization <- Payment.hostOrganizationId",
  "BillingAccount <- Payment.billingAccountId",
  "User <- Referral.referredUserId",
  "Referral <- ExpertFeeWaiver.referralId",
  "ConsultationPlan <- Consultation.consultationPlanId",
  "MentorshipPlan <- Mentorship.mentorshipPlanId",
  "WebinarPlan <- Webinar.webinarPlanId",
  "ClassPlan <- Class.classPlanId",
  "LearnerProfile <- Consultation.requestedById",
  "LearnerProfile <- Mentorship.requestedById",
  "Refund <- CreditNote.refundId",
  "Dispute <- CreditNote.disputeId",
  "OverageEvent <- CreditNote.overageEventId",
  "OrganizationInvoice <- CreditNote.voidedInvoiceId",
  "Refund <- ConsumerCreditNote.refundId",
  "Dispute <- ConsumerCreditNote.disputeId",
);

const SET_NULL = relations(
  "Organization <- OrgWorkspaceProfile.defaultLandingOrganizationId",
  "User <- ModerationReport.assignedToId",
);

const NEW_KEYS = [...RESTRICT.slice(0, 3), ...RESTRICT.slice(-6), ...SET_NULL];

/** Vitest reads `$child.$column` in a title as one path, so the two are joined here. */
const named = (rows: Relation[]) =>
  rows.map((row) => ({ ...row, name: `${row.child}${row.column}` }));

const refusal = (run: Promise<unknown>) =>
  run.then(
    () => null,
    (error: unknown) => error,
  );

describe("baseline accepted foreign keys", () => {
  it.each(named(NEW_KEYS))(
    "$name refuses an id that names no $parent row",
    async ({ child, column }) => {
      const error = await inRolledBackTransaction((tx) =>
        refusal(fkInsert(tx, child, { [column]: randomUUID() })),
      );
      expect(isForeignKeyViolation(error)).toBe(true);
    },
  );

  it.each(RESTRICT)(
    "$parent cannot be deleted while a $child row names it by $column",
    async ({ parent, child, column }) => {
      const error = await inRolledBackTransaction(async (tx) => {
        const parentId = await fkInsert(
          tx,
          parent,
          PARENT_VALUES[parent] ?? {},
        );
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

  it.each(named(SET_NULL))(
    "deleting the $parent clears $name",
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
      const logId = await fkInsert(tx, "OpsActionLog", {});
      await fkInsert(tx, "OpsActionProposal", {
        executedOpsActionLogId: logId,
      });
      return refusal(
        fkInsert(tx, "OpsActionProposal", { executedOpsActionLogId: logId }),
      );
    });
    expect(isUniqueViolation(error)).toBe(true);
  });

  it("a gateway refund of a paid invoice mints its credit note once, with no local Refund row", async () => {
    const notes = await inRolledBackTransaction(async (tx) => {
      const organizationId = await fkInsert(tx, "Organization", {
        name: "Invoice refund org",
        slug: `invoice-refund-${randomUUID()}`,
      });
      const invoiceId = await fkInsert(tx, "OrganizationInvoice", {
        organizationId,
        invoiceNumber: "INV-1",
        issuedAt: new Date(),
        subtotalPaise: 42_373,
        igstPaise: 7_627,
        cgstPaise: 0,
        sgstPaise: 0,
        totalPaise: 50_000,
      });
      await tx.$executeRawUnsafe(
        `UPDATE "OrganizationInvoice" SET "status" = 'PAID' WHERE "id" = $1`,
        invoiceId,
      );
      const mint = () =>
        mintInvoiceRefundCreditNote(tx, {
          invoiceId,
          gatewayRefundId: "rfnd_invoice_direct",
          amountPaise: 5_000,
          reason: "Invoice INV-1 refund",
        });
      const first = await mint();
      const second = await mint();
      const rows = await tx.creditNote.findMany({
        where: { invoiceId },
        select: {
          id: true,
          refundId: true,
          gatewayRefundId: true,
          totalPaise: true,
        },
      });
      return { first, second, rows };
    });
    expect(notes.second).toEqual(notes.first);
    expect(notes.rows).toMatchObject([
      {
        id: notes.first.creditNoteId,
        refundId: null,
        gatewayRefundId: "rfnd_invoice_direct",
        totalPaise: 5_000,
      },
    ]);
  });

  it("the unverified-user purge never selects a user a referral names", async () => {
    const selected = await inRolledBackTransaction(async (tx) => {
      const now = new Date();
      const user = (email: string) =>
        fkInsert(tx, "User", {
          email,
          emailVerified: false,
          createdAt: new Date(now.getTime() - 30 * 86_400_000),
        });
      const referredId = await user(`referred-${randomUUID()}@example.com`);
      const plainId = await user(`plain-${randomUUID()}@example.com`);
      await fkInsert(tx, "Referral", { referredUserId: referredId });
      const rows = await tx.user.findMany({
        where: {
          AND: [
            unverifiedUserPurgeWhere(now),
            { id: { in: [referredId, plainId] } },
          ],
        },
        select: { id: true },
      });
      return { ids: rows.map((row) => row.id), plainId };
    });
    expect(selected.ids).toEqual([selected.plainId]);
  });
});
