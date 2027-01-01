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
  type ErasureIdentity,
} from "@/lib/compliance/locked-out-rights";
import type { IdentityFact } from "@/lib/compliance/privacy-link";

const REFUSED =
  "Check two facts and make a video call, or use the code sent to their email.";
const CALL_REASON_MIN = 20;

function identityOf(body: {
  identity: "EMAIL_CODE" | "FACTS_AND_CALL" | "CALL_ONLY";
  facts?: IdentityFact[];
}): ErasureIdentity {
  if (body.identity === "EMAIL_CODE") return { by: "code" };
  if (body.identity === "CALL_ONLY") return { by: "call" };
  return { by: "facts", facts: body.facts ?? [] };
}

/**
 * POST /api/admin/users/[userId]/privacy/erasure-request — for a person who cannot sign in. They read
 * back the emailed code or, without their mailbox, pass two facts about bookings or payments and a
 * video call. When the account holds no such facts, a call and a fuller reason open it, and a second
 * staff member has to agree.
 */
export const POST = withOpsAction(
  "compliance.manage",
  "erasure.open",
  {
    identity: z.enum(["EMAIL_CODE", "FACTS_AND_CALL", "CALL_ONLY"]),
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
        identity: identityOf(body),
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
      } else if (body.identity === "FACTS_AND_CALL") {
        assertFactsAndCall(body, REFUSED);
      } else if (!body.videoCallMade || body.reason.length < CALL_REASON_MIN) {
        throw new OpsRefusal(
          "IDENTITY_NOT_CHECKED",
          `Make a video call, and write in at least ${CALL_REASON_MIN} characters why you believe it is them.`,
          400,
        );
      }
    },
  },
);
