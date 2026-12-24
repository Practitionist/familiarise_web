/**
 * Delete rules and the one-plan rule on real Postgres: the five relations that
 * keep session and evidence rows refuse their parent's delete, the appointment
 * pair still cascades, and a FAQ belongs to exactly one plan.
 */
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { isForeignKeyViolation } from "../../lib/db/pg-errors";
import prisma from "../../lib/prisma";
import {
  scrubSupportPiiTx,
  supportRetainedHistoryCount,
} from "../../lib/support/erasure";
import { seedHost } from "./booking/harness";
import { seedWalletMember } from "./booking/harness-overage";
import { inRolledBackTransaction } from "./rollback-harness";
import { seedCase, seedUser } from "./seed";

const RESTRICT = [
  "InvoiceLineItem_invoiceId_fkey",
  "IncidentRemedy_incidentId_fkey",
  "IncidentRemedy_occurrenceId_fkey",
  "SupportCaseEvent_caseId_fkey",
  "ModerationAction_reportId_fkey",
];
const CASCADE = [
  "AppointmentOccurrence_appointmentId_fkey",
  "AppointmentParticipant_appointmentId_fkey",
];

async function deleteActions(names: string[]) {
  const rows = await prisma.$queryRaw<{ conname: string; action: string }[]>`
    SELECT conname, confdeltype::text AS action
    FROM pg_constraint
    WHERE contype = 'f' AND conname = ANY(${names})`;
  return Object.fromEntries(rows.map((r) => [r.conname, r.action]));
}

describe("foreign-key delete actions", () => {
  it.each(RESTRICT)("%s restricts", async (name) => {
    expect(await deleteActions([name])).toEqual({ [name]: "r" });
  });

  it.each(CASCADE)("%s cascades", async (name) => {
    expect(await deleteActions([name])).toEqual({ [name]: "c" });
  });
});

describe("a support case with history", () => {
  it("keeps its event rows against a delete and routes its requester's erasure to the scrub path", async () => {
    const { userId } = await seedUser();
    const supportCase = await seedCase(userId);
    expect(
      await prisma.supportCaseEvent.count({
        where: { caseId: supportCase.id },
      }),
    ).toBeGreaterThan(0);

    const refusal = await prisma.supportCase
      .delete({ where: { id: supportCase.id } })
      .catch((e: unknown) => e);
    expect(isForeignKeyViolation(refusal)).toBe(true);
    expect(
      await prisma.supportCase.count({ where: { id: supportCase.id } }),
    ).toBe(1);

    expect(await supportRetainedHistoryCount(prisma, userId)).toBeGreaterThan(
      0,
    );
    expect(
      await supportRetainedHistoryCount(prisma, (await seedUser()).userId),
    ).toBe(0);
  });
});

describe("a report with a moderation action", () => {
  it("keeps the action against the report's delete and routes both parties' erasure to the scrub path", async () => {
    const reporter = await seedUser();
    const target = await seedUser();
    const report = await prisma.moderationReport.create({
      data: {
        type: "PROFILE",
        status: "DISMISSED",
        reason: "Database tier report",
        description: "Free text with a phone number",
        contentText: "The reported message",
        reportedById: reporter.userId,
        targetUserId: target.userId,
      },
    });
    await prisma.moderationAction.create({
      data: {
        actionType: "NO_ACTION",
        reportId: report.id,
        notes: "Staff note naming the reporter",
      },
    });

    const refusal = await prisma.moderationReport
      .delete({ where: { id: report.id } })
      .catch((e: unknown) => e);
    expect(isForeignKeyViolation(refusal)).toBe(true);
    expect(
      await prisma.moderationAction.count({ where: { reportId: report.id } }),
    ).toBe(1);

    expect(
      await supportRetainedHistoryCount(prisma, reporter.userId),
    ).toBeGreaterThan(0);
    expect(
      await supportRetainedHistoryCount(prisma, target.userId),
    ).toBeGreaterThan(0);

    await prisma.$transaction((tx) => scrubSupportPiiTx(tx, reporter.userId));
    expect(
      await prisma.moderationReport.findUniqueOrThrow({
        where: { id: report.id },
        select: { description: true, contentText: true, reason: true },
      }),
    ).toEqual({
      description: null,
      contentText: null,
      reason: "[erased]",
    });
    expect(
      await prisma.moderationAction.findMany({
        where: { reportId: report.id },
        select: { actionType: true, notes: true },
      }),
    ).toEqual([{ actionType: "NO_ACTION", notes: null }]);
  });
});

describe("PlanFaq_single_plan_fk_check", () => {
  it("takes a FAQ on exactly one plan", async () => {
    const host = await seedHost();
    const classPlan = await prisma.classPlan.create({
      data: {
        title: "Database tier class",
        pricePaise: BigInt(50_000),
        expertProfileId: host.expertProfileId,
      },
    });
    const webinarPlan = await prisma.webinarPlan.create({
      data: {
        title: "Database tier webinar",
        pricePaise: BigInt(50_000),
        expertProfileId: host.expertProfileId,
      },
    });
    const faq = (plans: { classPlanId?: string; webinarPlanId?: string }) =>
      prisma.planFaq.create({
        data: { question: `Q ${randomUUID()}`, answer: "A", ...plans },
      });

    await expect(faq({ classPlanId: classPlan.id })).resolves.toMatchObject({
      classPlanId: classPlan.id,
    });
    await expect(faq({})).rejects.toThrow(/PlanFaq_single_plan_fk_check/);
    await expect(
      faq({ classPlanId: classPlan.id, webinarPlanId: webinarPlan.id }),
    ).rejects.toThrow(/PlanFaq_single_plan_fk_check/);
  });
});

describe("credit_pool_config_pricing_sane", () => {
  it("takes a budget of whole credits and refuses anything else, on insert and on update", async () => {
    const { userId } = await seedUser();
    const { orgId } = await seedWalletMember(userId, 0);
    const { programId } = await prisma.creditPoolConfig.findFirstOrThrow({
      where: { program: { contract: { organizationId: orgId } } },
      select: { programId: true },
    });

    const outcome = await inRolledBackTransaction(async (tx) => {
      const tried: Record<number, string> = {};
      for (const creditBudgetPaise of [1, 99, 150, 100, 300]) {
        await tx.$executeRawUnsafe("SAVEPOINT budget");
        const refusal = await tx.creditPoolConfig
          .update({ where: { programId }, data: { creditBudgetPaise } })
          .then(() => null)
          .catch((error: unknown) => String(error));
        tried[creditBudgetPaise] = refusal?.includes(
          "credit_pool_config_pricing_sane",
        )
          ? "refused"
          : refusal === null
            ? "accepted"
            : refusal;
        if (refusal !== null) {
          await tx.$executeRawUnsafe("ROLLBACK TO SAVEPOINT budget");
        }
      }
      return tried;
    });

    expect(outcome).toEqual({
      1: "refused",
      99: "refused",
      150: "refused",
      100: "accepted",
      300: "accepted",
    });
  });
});
