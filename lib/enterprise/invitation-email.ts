import type { OutboxStatus } from "@prisma/client";
import type { Tx } from "@/lib/prisma";
import type { InvitationEmailDelivery } from "@/schemas/organizations";

/** Invitation emails one organisation may send in any rolling 24 hours, so one import cannot spend the account's daily quota. */
export const ORG_INVITATION_DAILY_EMAILS = 30;

const WINDOW_MS = 24 * 60 * 60 * 1000;

/** `lastError` of an invitation email not sent because its organisation reached the daily limit. */
export const ORG_DAILY_LIMIT_REFUSAL =
  "capped:org_daily_invitations: not sent, the organisation's daily invitation email limit is reached";

export const invitationEntityRef = (invitationId: string) =>
  `orgInvite:${invitationId}`;

/** The newest outbox row of an invitation, as a manager may see it: never its error text. */
export function emailDeliveryOf(
  row: { status: OutboxStatus; lastError: string | null } | undefined,
): InvitationEmailDelivery {
  if (!row) return "not_sent";
  if (row.status === "SENT") return "sent";
  if (row.lastError?.startsWith("capped:")) return "daily_limit";
  const unsettled = row.status === "PENDING" || row.status === "RETRY";
  return unsettled && row.lastError === null ? "sending" : "not_sent";
}

interface InvitationEmailState {
  delivery: InvitationEmailDelivery;
  /** When its newest email was issued; null when none was. */
  triedAt: Date | null;
}

/** Each invitation's delivery and last try, from its newest email row, in one read. */
export async function readInvitationEmailStates(
  db: Pick<Tx, "emailOutbox">,
  invitationIds: readonly string[],
): Promise<Map<string, InvitationEmailState>> {
  const states = new Map<string, InvitationEmailState>();
  if (invitationIds.length === 0) return states;
  const rows = await db.emailOutbox.findMany({
    where: {
      entityRef: { in: invitationIds.map(invitationEntityRef) },
      emailType: "ORG_INVITATION",
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { entityRef: true, status: true, lastError: true, createdAt: true },
  });
  const newest = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    if (row.entityRef && !newest.has(row.entityRef)) {
      newest.set(row.entityRef, row);
    }
  }
  for (const id of invitationIds) {
    const row = newest.get(invitationEntityRef(id));
    states.set(id, {
      delivery: emailDeliveryOf(row),
      triedAt: row?.createdAt ?? null,
    });
  }
  return states;
}

/** Each invitation's delivery alone. */
export async function readInvitationEmailDelivery(
  db: Pick<Tx, "emailOutbox">,
  invitationIds: readonly string[],
): Promise<Map<string, InvitationEmailDelivery>> {
  const states = await readInvitationEmailStates(db, invitationIds);
  return new Map([...states].map(([id, { delivery }]) => [id, delivery]));
}

export interface InvitationEmailUse {
  used: number;
  /** When the oldest counted email leaves the window; null when none counts. */
  freesAt: Date | null;
}

/** Review states of an email Resend may have taken, whatever became of its anchor. */
const MAYBE_DELIVERED = [
  "review:delivery_unconfirmed%",
  "review:provider_acceptance_unknown%",
  "review:idempotency_mismatch%",
];

/**
 * The organisation's invitation emails that were sent, may have been sent, or
 * are on their way, each for the 24 hours after its send started (after its
 * staging while it has not). A started send keeps its `firstAttemptAt` until
 * Resend definitely refuses it. One read; inside a Serializable transaction a
 * concurrent issue that would pass the limit too is aborted.
 */
export async function orgInvitationEmailUse(
  db: Pick<Tx, "$queryRaw">,
  orgId: string,
  now: Date,
): Promise<InvitationEmailUse> {
  const since = new Date(now.getTime() - WINDOW_MS);
  // An invitation lives at least a day from its staging, longer than its send can take, so one sent in the window expires after the window began.
  const [row] = await db.$queryRaw<
    { used: number; oldest: Date | null }[]
  >`SELECT count(*)::int AS used, min(COALESCE(e."firstAttemptAt", e."createdAt")) AS oldest
    FROM "Invitation" i
    JOIN "EmailOutbox" e ON e."entityRef" = 'orgInvite:' || i.id::text
    WHERE i."organizationId" = ${orgId}::uuid
      AND i."expiresAt" >= ${since}
      AND e."emailType" = 'ORG_INVITATION'
      AND COALESCE(e."firstAttemptAt", e."createdAt") >= ${since}
      AND (
        e.status = 'SENT'
        OR (e.status IN ('PENDING', 'RETRY') AND e."lastError" IS NULL)
        OR e."firstAttemptAt" IS NOT NULL
        OR e."lastError" LIKE ANY (${MAYBE_DELIVERED})
      )`;
  const used = row?.used ?? 0;
  const oldest = row?.oldest ?? null;
  return {
    used,
    freesAt: oldest ? new Date(new Date(oldest).getTime() + WINDOW_MS) : null,
  };
}
