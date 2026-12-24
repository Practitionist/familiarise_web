import { z } from "zod";

import type { RemovalObligations } from "./membership-guards";

/**
 * What the removal guard refuses on, in the words both the obligations read and
 * a 409 use. Pure (no Prisma client), so the members page can import it.
 */

/** One booking an expert still has to host; `startsAt` is null when it has no time yet. */
export const HostedSessionSchema = z.object({
  appointmentId: z.string(),
  kind: z.enum(["CONSULTATION", "MENTORSHIP", "WEBINAR", "CLASS", "TRIAL"]),
  title: z.string(),
  startsAt: z.string().nullable(),
});
export type HostedSession = z.infer<typeof HostedSessionSchema>;

/** The bookings a refusal body names; empty when it names none. */
export function refusedSessions(body: unknown): HostedSession[] {
  const parsed = z
    .object({ sessions: z.array(HostedSessionSchema) })
    .safeParse(body);
  return parsed.success ? parsed.data.sessions : [];
}

/** The refusal an organisation reads while it removes or suspends an expert who still hosts its sessions. */
export const EXPERT_HOSTS_SESSIONS_MESSAGE =
  "This expert still hosts sessions on your organization's offerings. Cancel those bookings, or let the sessions finish, and then try again.";

/** The same refusal, read by the expert who is leaving. */
export const LEAVER_HOSTS_SESSIONS_MESSAGE =
  "You still host sessions on this organization's offerings. Cancel those bookings, or let the sessions finish, before leaving.";

/** Display order; `satisfies` keeps it in step with the guard's counts. */
export const REMOVAL_OBLIGATION_KEYS = [
  "upcomingSessions",
  "liveSeats",
  "overageInflight",
  "unpaidEarnings",
  "pendingRefunds",
  "openDisputes",
] as const satisfies readonly (keyof RemovalObligations)[];

export type RemovalObligationKey = (typeof REMOVAL_OBLIGATION_KEYS)[number];

export interface RemovalObligationItem {
  key: RemovalObligationKey;
  count: number;
  label: string;
}

const NOUNS: Record<RemovalObligationKey, [string, string]> = {
  upcomingSessions: ["upcoming session", "upcoming sessions"],
  liveSeats: ["live program seat", "live program seats"],
  overageInflight: [
    "overage charge in progress",
    "overage charges in progress",
  ],
  unpaidEarnings: ["unpaid earning", "unpaid earnings"],
  pendingRefunds: ["pending refund", "pending refunds"],
  openDisputes: ["open dispute", "open disputes"],
};

/** How an operator clears each obligation, shown under its label. */
export const REMOVAL_OBLIGATION_RESOLUTION: Record<
  RemovalObligationKey,
  string
> = {
  upcomingSessions:
    "Cancel these sessions from the Appointments page, or let them finish.",
  liveSeats: "End the seat from the program's assignments.",
  overageInflight: "Settle the overage charges from Billing first.",
  unpaidEarnings: "Settle these earnings from Payouts first.",
  pendingRefunds: "Wait for the refunds to finish.",
  openDisputes: "Settle the open disputes first.",
};

/** The non-zero obligations, in a fixed order, with a short counted label. */
export function describeRemovalObligations(
  counts: Readonly<Partial<Record<RemovalObligationKey, number>>>,
): RemovalObligationItem[] {
  return REMOVAL_OBLIGATION_KEYS.flatMap((key) => {
    const count = counts[key] ?? 0;
    if (count <= 0) return [];
    const [one, many] = NOUNS[key];
    return [{ key, count, label: `${count} ${count === 1 ? one : many}` }];
  });
}
