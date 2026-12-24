import { notFound, redirect } from "next/navigation";

import { requirePersonalProfileAccess } from "@/lib/auth/personal-dashboard-access";
import prisma from "@/lib/prisma";
import { isEventIdFormat } from "@/schemas/slotAllocation/validationSchemas";

type PageProps = {
  params: Promise<{ expertId: string; requestId: string }>;
};

/**
 * /requests/[requestId] has no page of its own; the breadcrumb under the
 * allocate page links here, and it used to 404 (QA #1783 case 12). A request
 * is answered from the inbox, so this resolves the row's type and sends the
 * viewer to the inbox filtered to that tab with the row focused.
 */
export default async function RequestRedirectPage({
  params,
}: Readonly<PageProps>) {
  const { expertId, requestId } = await params;
  await requirePersonalProfileAccess("expert", expertId);
  if (!isEventIdFormat(requestId)) notFound();

  const consultation = await prisma.consultation.findUnique({
    where: { id: requestId },
    select: { consultationPlan: { select: { expertProfileId: true } } },
  });
  let type: "consultation" | "mentorship" | null = null;
  if (consultation?.consultationPlan.expertProfileId === expertId) {
    type = "consultation";
  } else {
    const mentorship = await prisma.mentorship.findUnique({
      where: { id: requestId },
      select: { mentorshipPlan: { select: { expertProfileId: true } } },
    });
    if (mentorship?.mentorshipPlan.expertProfileId === expertId) {
      type = "mentorship";
    }
  }
  if (!type) notFound();

  redirect(
    `/dashboard/consultant/${encodeURIComponent(expertId)}/requests?type=${type}&focus=${encodeURIComponent(requestId)}`,
  );
}
