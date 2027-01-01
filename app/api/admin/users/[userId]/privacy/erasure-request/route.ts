import { z } from "zod";

import {
  assertFactsAndCall,
  identityCheckShape,
} from "@/lib/backoffice/identity-check";
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { sendNotice } from "@/lib/compliance/erasure/notices";
import {
  openErasureForPerson,
  takeIdentityCode,
} from "@/lib/compliance/locked-out-rights";

const REFUSED =
  "Check two facts and make a video call, or use the code sent to their email.";

/**
 * POST /api/admin/users/[userId]/privacy/erasure-request — for a person who cannot sign in. They read
 * back the emailed code or, without their mailbox, pass two facts about bookings or payments and a video call.
 */
export const POST = withOpsAction(
  "compliance.manage",
  "erasure.open",
  {
    identity: z.enum(["EMAIL_CODE", "FACTS_AND_CALL"]),
    code: z
      .string()
      .trim()
      .regex(/^\d{6}$/, "Enter the 6-digit code.")
      .optional(),
    ...identityCheckShape,
  },
  {
    mode: "tx",
    run: async (tx, { params, body, actor }) => {
      const { id, processAfter, notice } = await openErasureForPerson(tx, {
        userId: params.userId,
        openedById: actor.userId,
        facts:
          body.identity === "FACTS_AND_CALL" ? (body.facts ?? []) : undefined,
      });
      return {
        target: { kind: "ErasureRequest", id },
        after: {
          accountId: params.userId,
          identity: body.identity,
          ...(body.identity === "FACTS_AND_CALL" ? { facts: body.facts } : {}),
          processAfter: processAfter.toISOString(),
        },
        response: { requestId: id, processAfter },
        afterCommit: () => sendNotice(notice),
      };
    },
  },
  {
    stepUp: true,
    reasonWithoutEmail: true,
    strictBody: true,
    precheck: async ({ params, body }) => {
      if (body.identity === "EMAIL_CODE") {
        if (!body.code) {
          throw new OpsRefusal(
            "IDENTITY_CODE_WRONG",
            "Enter the 6-digit code.",
            400,
          );
        }
        await takeIdentityCode(params.userId, body.code);
      } else {
        assertFactsAndCall(body, REFUSED);
      }
    },
  },
);
