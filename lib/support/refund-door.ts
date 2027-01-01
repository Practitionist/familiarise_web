import { z } from "zod";

import prisma, { type Tx } from "@/lib/prisma";
import { assertTypedConfirm } from "@/lib/backoffice/typed-confirm-door";
import { TYPED_CONFIRM_WORDS, needsTypedConfirm } from "@/lib/ui/typed-confirm";
import { assertMoneyOpsBudget } from "@/lib/backoffice/money-limit";
import { assertMoneyDoorsOpen } from "@/lib/backoffice/maintenance-gate";
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { GOODWILL_OWED_FIRST } from "@/lib/payments/operations/owed-refund-failure";
import { RefundValidationError } from "@/lib/payments/operations/refund";
import { UserRoleEnum } from "@/schemas/user";
import { refundPurposeSchema } from "@/schemas/refund-purpose";
import {
  CaseRefundReviewSchema,
  hasRefundablePreview,
  REFUNDABLE_PREVIEW_REQUIRED,
} from "@/schemas/support-refund-review";
import { canCorrespondOnCase } from "./case-access";
import { lockStaffRefunds } from "./money-policy";
import {
  type AcceptedRefund,
  assertCaseRefundReviewable,
  CaseActionError,
  performCaseAction,
} from "./case-actions";

const Params = z.object({ caseId: z.string().min(1).max(64) });

/** An approval that sends a cash refund at or above the typed-confirm line carries REFUND. */
async function assertReviewConfirmed(
  tx: Pick<Tx, "supportFinancialRecommendation">,
  caseId: string,
  body: { recommendationId: string; confirm?: string },
): Promise<void> {
  const recommendation = await tx.supportFinancialRecommendation.findFirst({
    where: { id: body.recommendationId, caseId },
    select: { amountPaise: true },
  });
  assertTypedConfirm(
    body.confirm,
    TYPED_CONFIRM_WORDS.refund,
    recommendation !== null && needsTypedConfirm(recommendation.amountPaise),
  );
}

/** What the refund lock names: the booking the recommendation's payment is for, or the payment itself on none. */
async function bookingRefOf(
  caseId: string,
  { recommendationId }: { recommendationId: string },
): Promise<string> {
  const row = await prisma.supportFinancialRecommendation.findFirst({
    where: { id: recommendationId, caseId },
    select: { payment: { select: { id: true, appointmentId: true } } },
  });
  return row?.payment.appointmentId ?? row?.payment.id ?? recommendationId;
}

export function rethrowCaseRefusal(error: unknown): never {
  if (error instanceof CaseActionError)
    throw new OpsRefusal(error.code, error.message, error.status);
  throw error;
}

/** Decided in the refund's own reservation, before the bank is asked. */
const isGoodwillOwedFirst = (error: unknown): error is RefundValidationError =>
  error instanceof RefundValidationError && error.code === GOODWILL_OWED_FIRST;

function refusedBeforeMoney(error: unknown): boolean {
  if (isGoodwillOwedFirst(error)) return true;
  if (error instanceof CaseActionError) return error.status < 500;
  return error instanceof OpsRefusal && error.httpStatus < 500;
}

/** A refusal decided before money moved; its FAILED audit row releases the reservation. */
function rethrowReleasingReservation(error: unknown): never {
  if (isGoodwillOwedFirst(error))
    throw new OpsRefusal(error.code, error.message, 409, undefined, {
      reservedPaise: 0,
    });
  if (error instanceof CaseActionError)
    throw new OpsRefusal(error.code, error.message, error.status, undefined, {
      reservedPaise: 0,
    });
  if (error instanceof OpsRefusal)
    throw new OpsRefusal(
      error.code,
      error.message,
      error.httpStatus,
      error.detail,
      { reservedPaise: 0 },
    );
  throw error;
}

const ReviewOutcome = z.object({
  paymentId: z.string(),
  amountPaise: z.coerce.number(),
  movedPaise: z.number().optional(),
  purpose: refundPurposeSchema.nullish(),
  refund: z
    .object({
      refundId: z.string(),
      rail: z.string(),
      status: z.string().optional(),
    })
    .optional(),
});

const totalOf = ({ paise, memberPaise }: AcceptedRefund) => paise + memberPaise;

/**
 * What stays reserved after a success. The limit counts the larger of this and `movedPaise`, so it holds both amounts
 * when the refund also gives a member money back, and all of it when the success does not say what it moved.
 */
function stillReserved(
  reserved: AcceptedRefund,
  movedPaise: number | undefined,
): number {
  if (movedPaise === undefined) return totalOf(reserved);
  return movedPaise > 0 && reserved.memberPaise > 0
    ? movedPaise + reserved.memberPaise
    : 0;
}

/**
 * Case refunds share the admin money doors' step-up, audit and budget. STAFF
 * execute within the bounded limits; above them the door asks for an ADMIN.
 */
export const reviewSupportRefundDoor = withOpsAction(
  "supportRefunds.executeBounded",
  "support.refund.review",
  CaseRefundReviewSchema.shape,
  {
    mode: "gateway",
    target: ({ body }) => ({
      kind: "SupportFinancialRecommendation",
      id: body.recommendationId,
    }),
    run: async ({ body, actor, params, opsActionId }, recordIntent) => {
      if (!hasRefundablePreview(body))
        throw new OpsRefusal("INVALID_BODY", REFUNDABLE_PREVIEW_REQUIRED, 400);
      await assertMoneyOpsBudget(actor.userId);
      if (body.approve) await assertMoneyDoorsOpen();
      const { caseId } = Params.parse(params);
      const reviewer = {
        userId: actor.userId,
        role: UserRoleEnum.parse(actor.role),
      };
      // Under the locks and before money can move, a STAFF approval reserves its priced
      // value on its own audit row, so the rolling limit counts it whatever happens next.
      const reserves = body.approve && reviewer.role === "STAFF";
      const release = reserves
        ? await lockStaffRefunds(reviewer, await bookingRefOf(caseId, body))
        : () => Promise.resolve();
      let reserved: AcceptedRefund = { paise: 0, memberPaise: 0 };
      if (reserves) {
        reserved = await prisma
          .$transaction((tx) =>
            assertCaseRefundReviewable(tx, caseId, reviewer, body),
          )
          .then(async (priced) => {
            await recordIntent({ reservedPaise: totalOf(priced) });
            return priced;
          })
          .catch(async (error: unknown) => {
            await release();
            return rethrowCaseRefusal(error);
          });
      }
      // The run's own limit check counts this row once, as the reservation.
      const runner = reserves
        ? { ...reviewer, reservingOpsActionId: opsActionId }
        : reviewer;
      // A charge its member paid since the reservation counts as the claim accepted it, whatever happens next.
      const onClaimed = async (accepted: AcceptedRefund) => {
        if (!reserves) return;
        reserved = accepted;
        await recordIntent({ reservedPaise: totalOf(accepted) });
      };
      const data = await performCaseAction(
        caseId,
        runner,
        body,
        onClaimed,
      ).catch(async (error: unknown) => {
        // A typed 4xx refusal is decided before money moves and releases the locks and
        // the reservation; anything else keeps both, so an unknown refund stays counted.
        if (!refusedBeforeMoney(error)) return rethrowCaseRefusal(error);
        await release();
        return rethrowReleasingReservation(error);
      });
      // The money already moved; an unexpected shape thins the audit row, never fails it.
      const parsed = ReviewOutcome.safeParse(data);
      const outcome = parsed.success ? parsed.data : null;
      return {
        target: {
          kind: "SupportFinancialRecommendation",
          id: body.recommendationId,
        },
        after: {
          caseId,
          approved: body.approve,
          paymentId: outcome?.paymentId ?? null,
          amountPaise: outcome?.amountPaise ?? null,
          movedPaise: outcome?.movedPaise ?? 0,
          purpose: outcome?.purpose ?? null,
          reservedPaise: stillReserved(reserved, outcome?.movedPaise),
          refundId: outcome?.refund?.refundId ?? null,
          rail: outcome?.refund?.rail ?? null,
          refundStatus: outcome?.refund?.status ?? null,
        },
        response: { data },
        afterCommit: release,
      };
    },
  },
  {
    stepUp: true,
    // A review the run would refuse is refused before any audit row, budget or lock.
    precheck: async ({ body, actor, params }) => {
      if (!hasRefundablePreview(body))
        throw new OpsRefusal("INVALID_BODY", REFUNDABLE_PREVIEW_REQUIRED, 400);
      const { caseId } = Params.parse(params);
      await prisma
        .$transaction(async (tx) => {
          const supportCase = await tx.supportCase.findFirst({
            where: { id: caseId, deletedAt: null },
          });
          const reviewer = {
            userId: actor.userId,
            role: UserRoleEnum.parse(actor.role),
          };
          if (
            !supportCase ||
            !(await canCorrespondOnCase(supportCase, reviewer, tx))
          )
            throw new OpsRefusal("NOT_FOUND", "Support case not found.", 404);
          const moving = await assertCaseRefundReviewable(
            tx,
            caseId,
            reviewer,
            body,
          );
          if (moving.paise > 0) await assertReviewConfirmed(tx, caseId, body);
        })
        .catch(rethrowCaseRefusal);
    },
  },
);
