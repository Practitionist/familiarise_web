/**
 * PATCH /api/admin/data-breaches/[breachId]
 *
 * Records one of a breach's three duties: the Board's first notice
 * (`boardInitialNoticeAt`), the Board's detailed report (`reportedAt` +
 * `dpbReference`, due within 72 hours of awareness) or the notice to the
 * affected people (`principalsNotifiedAt` + channel + note). A step is written
 * once, by a conditional update on the step still being empty. The breach
 * stays open, and its deadline alert active, until the detailed report and the
 * people's notice are both recorded.
 */

import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import {
  BREACH_CLOCK_SKEW_MS,
  breachStepShape,
  type BreachStep,
} from "@/schemas/backoffice/data-breach";

const ACTION: Record<BreachStep, string> = {
  "board-notice": "data-breach.record-board-notice",
  "board-report": "data-breach.record-board-report",
  people: "data-breach.record-people-notice",
};

const ALREADY_RECORDED: Record<BreachStep, string> = {
  "board-notice": "The Board's first notice is already recorded.",
  "board-report": "The Board's detailed report is already recorded.",
  people: "The notice to affected people is already recorded.",
};

/** Times are entered to the second, so they are compared to the second. */
const toSecond = (at: Date) => Math.floor(at.getTime() / 1000);

export const PATCH = withOpsAction(
  "compliance.manage",
  (body) => ACTION[body.step],
  breachStepShape,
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
      if (notifiedAt.getTime() > Date.now() + BREACH_CLOCK_SKEW_MS) {
        throw new OpsRefusal(
          "NOTICE_IN_FUTURE",
          "That time is in the future.",
          400,
        );
      }
      if (toSecond(notifiedAt) < toSecond(breach.detectedAt)) {
        throw new OpsRefusal(
          "NOTICE_BEFORE_AWARENESS",
          "That time is before the team became aware of the breach.",
          400,
        );
      }

      const { step } = body;
      const at = notifiedAt.toISOString();
      const target = { kind: "DataBreach", id };
      const refuseRecorded = (count: number) => {
        if (count === 0) {
          throw new OpsRefusal("STEP_RECORDED", ALREADY_RECORDED[step]);
        }
      };

      if (step === "board-notice") {
        const { count } = await tx.dataBreach.updateMany({
          where: { id, boardInitialNoticeAt: null },
          data: { boardInitialNoticeAt: notifiedAt },
        });
        refuseRecorded(count);
        // The acknowledgement number, when the Board gave one at first notice,
        // is kept only while the row has none and no detailed report: the
        // report's own reference is never replaced.
        const kept = body.dpbReference
          ? await tx.dataBreach.updateMany({
              where: { id, dpbReference: null, reportedAt: null },
              data: { dpbReference: body.dpbReference },
            })
          : { count: 0 };
        const reference =
          body.dpbReference && kept.count === 1
            ? { dpbReference: body.dpbReference }
            : {};
        return {
          target,
          before: { boardInitialNoticeAt: null },
          after: { boardInitialNoticeAt: at, ...reference },
          response: { id, boardInitialNoticeAt: at, ...reference },
        };
      }

      if (step === "board-report") {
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
        refuseRecorded(count);
        return {
          target,
          before: { reportedAt: null },
          after: { reportedAt: at, dpbReference: body.dpbReference },
          response: { id, reportedAt: at, dpbReference: body.dpbReference },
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
      refuseRecorded(count);
      return {
        target,
        before: { principalsNotifiedAt: null },
        after: {
          principalsNotifiedAt: at,
          principalNotificationChannel: body.channel,
        },
        response: {
          id,
          principalsNotifiedAt: at,
          principalNotificationChannel: body.channel,
        },
      };
    },
  },
);
