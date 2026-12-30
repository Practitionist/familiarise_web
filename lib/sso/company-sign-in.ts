import { sessionAccessLogReady } from "@/lib/auth/session-access-log";
import prisma from "@/lib/prisma";
import { isSsoProviderId } from "@/lib/sso/account-domain";

/**
 * The company sign-ins on an account and the few facts an operator compares before removing one;
 * null when there is none.
 */
export async function companySignInOf(userId: string) {
  const accounts = await prisma.account.findMany({
    where: { userId },
    select: { providerId: true, createdAt: true },
  });
  const linked = accounts.filter((a) => isSsoProviderId(a.providerId));
  if (linked.length === 0) return null;
  const providers = await prisma.ssoProvider.findMany({
    where: { providerId: { in: linked.map((a) => a.providerId) } },
    select: { providerId: true, organization: { select: { name: true } } },
  });
  const identities = linked.flatMap(({ providerId, createdAt }) => {
    const provider = providers.find((p) => p.providerId === providerId);
    return provider?.organization
      ? [
          {
            providerId,
            organizationName: provider.organization.name,
            linkedAt: createdAt,
          },
        ]
      : [];
  });
  if (identities.length === 0) return null;

  const lastSignIn = (await sessionAccessLogReady(prisma))
    ? await prisma.sessionAccessLog.findFirst({
        where: { userId },
        orderBy: { startedAt: "desc" },
        select: { startedAt: true },
      })
    : null;
  const paid = { userId, paymentStatus: "SUCCEEDED" } as const;
  return {
    identities,
    lastSignInAt: lastSignIn?.startedAt ?? null,
    bookings: await prisma.appointmentParticipant.count({ where: { userId } }),
    payments: await prisma.payment.count({ where: paid }),
  };
}
