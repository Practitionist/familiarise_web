import { getViewerZone } from "@/lib/time/viewer-zone-server";
import { notFound } from "next/navigation";
import prisma from "@/lib/prisma";
import { requirePersonalProfileAccess } from "@/lib/auth/personal-dashboard-access";
import { readLearnerPaymentDetail } from "@/lib/data/learner-payment-detail";
import { PaymentDetailClient } from "./PaymentDetailClient";

type PageProps = {
  params: Promise<{ learnerId: string; paymentId: string }>;
};

/**
 * /dashboard/consultee/[learnerId]/payments/[paymentId] — #1527 Q5.
 *
 * Ownership is enforced HERE, not by the layout (a client component): the
 * session must own the profile, and the read only answers for a charge that
 * profile's user paid. Anything else is a 404.
 */
export default async function PaymentDetailPage({
  params,
}: Readonly<PageProps>) {
  const { learnerId, paymentId } = await params;
  await requirePersonalProfileAccess("learner", learnerId);
  const profile = await prisma.learnerProfile.findUnique({
    where: { id: learnerId },
    select: { userId: true },
  });
  if (!profile) notFound();

  const detail = await readLearnerPaymentDetail({
    paymentId,
    learnerId,
    userId: profile.userId,
    viewerZone: (await getViewerZone()).zone,
  });
  if (!detail) notFound();

  return <PaymentDetailClient learnerId={learnerId} detail={detail} />;
}
