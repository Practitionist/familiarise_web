/**
 * PATCH /api/admin/data-breaches/[breachId]
 *
 * Records one notification step of a breach: the Data Protection Board's
 * (`reportedAt` + `dpbReference`) or the affected people's
 * (`principalsNotifiedAt` + channel + note). A step is written once, by a
 * conditional update on the step still being empty; a breach with both
 * recorded is closed.
 */

import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { breachNoticeShape } from "@/schemas/backoffice/data-breach";

/** A typed time may run this far ahead of the server clock. */
const CLOCK_SKEW_MS = 5 * 60 * 1000;

export const PATCH = withOpsAction(
  "compliance.manage",
  (body) =>
    body.step === "board"
      ? "data-breach.record-board-notice"
      : "data-breach.record-people-notice",
  breachNoticeShape,
  {
    mode: "tx",
    run: async (tx, { body, params }) => {
      const id = params.breachId;
      const breach = await tx.dataBreach.findUnique({
        where: { id },
        select: { detectedAt: true },
      });
      if (!breach) {
        throw new OpsRefusal("BREACH_NOT_FOUND", "Breach not found.", 404);
      }

      const notifiedAt = new Date(body.notifiedAt);
      if (notifiedAt.getTime() > Date.now() + CLOCK_SKEW_MS) {
        throw new OpsRefusal(
          "NOTICE_IN_FUTURE",
          "The notice time is in the future.",
          400,
        );
      }
      if (notifiedAt < breach.detectedAt) {
        throw new OpsRefusal(
          "NOTICE_BEFORE_DETECTION",
          "The notice time is before the breach was detected.",
          400,
        );
      }

      if (body.step === "board") {
        if (!body.dpbReference) {
          throw new OpsRefusal(
            "REFERENCE_REQUIRED",
            "Enter the Board's acknowledgement reference.",
            400,
          );
        }
        const { count } = await tx.dataBreach.updateMany({
          where: { id, reportedAt: null },
          data: { reportedAt: notifiedAt, dpbReference: body.dpbReference },
        });
        if (count === 0) {
          throw new OpsRefusal(
            "STEP_RECORDED",
            "The Board notice is already recorded.",
          );
        }
        return {
          target: { kind: "DataBreach", id },
          before: { reportedAt: null },
          after: {
            reportedAt: notifiedAt.toISOString(),
            dpbReference: body.dpbReference,
          },
          response: {
            id,
            reportedAt: notifiedAt.toISOString(),
            dpbReference: body.dpbReference,
          },
        };
      }

      if (!body.channel) {
        throw new OpsRefusal(
          "CHANNEL_REQUIRED",
          "Choose how the affected people were told.",
          400,
        );
      }
      const { count } = await tx.dataBreach.updateMany({
        where: { id, principalsNotifiedAt: null },
        data: {
          principalsNotifiedAt: notifiedAt,
          principalNotificationChannel: body.channel,
          principalNotificationNote: body.note ?? null,
        },
      });
      if (count === 0) {
        throw new OpsRefusal(
          "STEP_RECORDED",
          "The notice to affected people is already recorded.",
        );
      }
      return {
        target: { kind: "DataBreach", id },
        before: { principalsNotifiedAt: null },
        after: {
          principalsNotifiedAt: notifiedAt.toISOString(),
          principalNotificationChannel: body.channel,
        },
        response: {
          id,
          principalsNotifiedAt: notifiedAt.toISOString(),
          principalNotificationChannel: body.channel,
        },
      };
    },
  },
);
