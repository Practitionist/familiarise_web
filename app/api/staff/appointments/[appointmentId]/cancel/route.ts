import { z } from "zod";

import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { requiredConfirmShape } from "@/lib/backoffice/typed-confirm-door";
import { TYPED_CONFIRM_WORDS } from "@/lib/ui/typed-confirm";
import { CancellationReasonEnum } from "@/schemas/enums";
import { runPlatformCancel } from "@/app/api/staff/appointments/platform-cancel";

const Params = z.object({ appointmentId: z.string().uuid() });

const REFUND_PREVIEW_MESSAGE =
  "Open the cancel preview to see the refund, then confirm the cancel.";

const Body = z.object({
  cancellationReason: CancellationReasonEnum.optional(),
  notes: z.string().max(2000).optional(),
  expectedRefundPaise: z
    .number({
      error: REFUND_PREVIEW_MESSAGE,
    })
    .int()
    .nonnegative()
    .safe(),
  expectedMemberRefundPaise: z.number().int().nonnegative().safe().optional(),
  expectedMemberCancelledPaise: z
    .number()
    .int()
    .nonnegative()
    .safe()
    .optional(),
  expectedCreditRestoresInFull: z.boolean().optional(),
  expectedPaid: z.boolean().optional(),
  ...requiredConfirmShape(TYPED_CONFIRM_WORDS.cancel),
});

/**
 * A platform cancel by an operator who is not a party to the booking. It runs
 * the participant cancel route under a one-request grant, after the bounded
 * refund policy priced the refunds the cancel will send.
 */
export const POST = withOpsAction(
  "appointments.cancelForPlatform",
  "appointment.cancel.platform",
  Body.shape,
  {
    mode: "gateway",
    target: ({ params }) => ({ kind: "Appointment", id: params.appointmentId }),
    run: async ({ body, actor, params, opsActionId }, recordIntent) => {
      const { appointmentId } = Params.parse(params);
      const { payload, charges, release } = await runPlatformCancel(
        appointmentId,
        {
          reason: body.cancellationReason,
          notes: body.notes,
          expectedRefundPaise: body.expectedRefundPaise,
          expectedMemberRefundPaise: body.expectedMemberRefundPaise,
          expectedMemberCancelledPaise: body.expectedMemberCancelledPaise,
          expectedCreditRestoresInFull: body.expectedCreditRestoresInFull,
          expectedPaid: body.expectedPaid,
        },
        { actor, opsActionId, recordIntent },
      );
      return {
        target: { kind: "Appointment", id: appointmentId },
        after: {
          paymentIds: charges.map((charge) => charge.paymentId),
          movedPaise: charges.reduce((sum, charge) => sum + charge.newPaise, 0),
          reservedPaise: 0,
          charges: charges.map(({ paymentId, newPaise }) => ({
            paymentId,
            newPaise,
          })),
        },
        response: { data: payload },
        afterCommit: release,
      };
    },
  },
  { stepUp: true },
);
