/**
 * Sign-in slots: an admitted request for a sign-up code, a new code or a reset
 * link takes one slot of the quota in the same statement that decides the
 * gate, so the mail it was promised is never crowded out. A slot lives on the
 * account row with its own expiry; one past it no longer counts toward room,
 * so a slot a crash left behind frees itself. With no limit known, every
 * request is admitted and nothing is reserved.
 */
import { z } from "zod";
import {
  CREDENTIAL_WAIT_MS,
  RESEND_ACCOUNT,
  type SendingStopTx,
} from "./sending-stop";
import type { SendingStopNotice } from "./sending-stop-copy";
import { READ_LIMIT_CURRENT_MS } from "./mail-tier";

/** A slot is held this long; the request's send runs within seconds of its answer. */
export const SIGN_IN_SLOT_MS = 10 * 60_000;

/** A slot an admitted request holds, passed through the send that uses it. */
export interface SignInSlot {
  token: string;
  /** Its send may have used quota that no recording counted: the slot stands for it until it expires. */
  awaitingUsage?: boolean;
}

const admissionSchema = z.array(
  z.object({
    admitted: z.boolean(),
    reserved: z.boolean(),
    reason: z.enum(["DAILY_QUOTA", "MONTHLY_QUOTA", "RATE_LIMIT"]).nullable(),
    until: z.date().nullable(),
  }),
);

export type Admission =
  | { admitted: true; slot: SignInSlot | null }
  | { admitted: false; notice: SendingStopNotice };

/**
 * One statement on the locked account row: refused while the stop has more
 * than the credential wait left, or its trial is held; otherwise admitted
 * while every window with a limit in force still has room once recorded use
 * and live slots are counted, taking a slot when `token` is given. Concurrent
 * requests queue on the row lock, so only one takes the last slot.
 */
export async function admitSignInMail(
  db: Pick<SendingStopTx, "$queryRaw">,
  token: string | null,
): Promise<Admission> {
  const rows = admissionSchema.parse(
    await db.$queryRaw`
      WITH cur AS (
        SELECT * FROM "EmailSendingStop" WHERE "provider" = ${RESEND_ACCOUNT} FOR UPDATE
      ), live AS (
        SELECT cur."provider",
          COALESCE((SELECT jsonb_object_agg(e.key, e.value) FROM jsonb_each_text(cur."signInSlots") e
                     WHERE e.value::timestamptz > now()), '{}'::jsonb) AS slots
        FROM cur
      ), calc AS (
        SELECT cur."provider", live.slots,
          (SELECT count(*) FROM jsonb_object_keys(live.slots)) AS held,
          (COALESCE(cur."until" > now() + ${`${CREDENTIAL_WAIT_MS} milliseconds`}::interval, false)
            OR COALESCE(cur."trialUntil" > now(), false)) AS blocked,
          cur."reason", cur."until",
          CASE WHEN cur."usageReadAt" > now() - ${`${READ_LIMIT_CURRENT_MS} milliseconds`}::interval
               THEN cur."dailyReadLimit" ELSE cur."dailyPlanLimit" END AS d_limit,
          CASE WHEN cur."usageReadAt" > now() - ${`${READ_LIMIT_CURRENT_MS} milliseconds`}::interval
               THEN cur."monthlyReadLimit" ELSE cur."monthlyPlanLimit" END AS m_limit,
          CASE WHEN cur."dailyResetsAt" IS NULL OR cur."dailyResetsAt" > now()
               THEN COALESCE(cur."dailyUsed", 0) ELSE 0 END AS d_used,
          CASE WHEN cur."monthlyResetsAt" IS NULL OR cur."monthlyResetsAt" > now()
               THEN COALESCE(cur."monthlyUsed", 0) ELSE 0 END AS m_used,
          cur."dailyResetsAt", cur."monthlyResetsAt"
        FROM cur JOIN live USING ("provider")
      ), dec AS (
        SELECT calc.*,
          (d_limit IS NOT NULL OR m_limit IS NOT NULL) AS limited,
          (d_limit IS NULL OR d_used + held < d_limit) AS d_room,
          (m_limit IS NULL OR m_used + held < m_limit) AS m_room
        FROM calc
      ), upd AS (
        UPDATE "EmailSendingStop" AS s SET "signInSlots" = dec.slots || CASE
            WHEN NOT dec.blocked AND dec.d_room AND dec.m_room AND dec.limited AND ${token}::text IS NOT NULL
            THEN jsonb_build_object(${token}::text, now() + ${`${SIGN_IN_SLOT_MS} milliseconds`}::interval)
            ELSE '{}'::jsonb END
        FROM dec WHERE s."provider" = dec."provider"
        RETURNING s."provider"
      )
      SELECT (NOT blocked AND d_room AND m_room) AS admitted,
        (NOT blocked AND d_room AND m_room AND limited AND ${token}::text IS NOT NULL) AS reserved,
        CASE WHEN blocked THEN "reason"
             WHEN NOT d_room THEN 'DAILY_QUOTA'
             WHEN NOT m_room THEN 'MONTHLY_QUOTA' END AS "reason",
        CASE WHEN blocked THEN "until"
             WHEN NOT d_room THEN "dailyResetsAt"
             WHEN NOT m_room THEN COALESCE("monthlyResetsAt", now() + interval '1 hour') END AS "until"
      FROM dec`,
  );
  const row = rows[0];
  // No account row yet: no stop and no limit, so admitted with nothing to hold.
  if (!row) return { admitted: true, slot: null };
  if (row.admitted) {
    return { admitted: true, slot: row.reserved && token ? { token } : null };
  }
  return {
    admitted: false,
    notice: {
      reason: row.reason ?? "RATE_LIMIT",
      until: (
        row.until ?? new Date(Date.now() + SIGN_IN_SLOT_MS)
      ).toISOString(),
    },
  };
}

/**
 * Gives a slot back once its mail's usage is recorded, or there was none to
 * send; otherwise the recorded use is stale and the same room would be given
 * twice. Best-effort; an unreturned slot expires.
 */
export async function releaseSignInSlot(
  db: Pick<SendingStopTx, "$queryRaw">,
  slot: SignInSlot,
): Promise<void> {
  if (slot.awaitingUsage) return;
  try {
    await db.$queryRaw`
      UPDATE "EmailSendingStop" SET "signInSlots" = "signInSlots" - ${slot.token}::text
      WHERE "provider" = ${RESEND_ACCOUNT}
      RETURNING "provider"`;
  } catch (error) {
    console.error("[email] sign-in slot not returned; it expires:", error);
  }
}
