import { ReferralsPage } from "@/components/dashboard/shared/ReferralsPage";

/** Invite & earn — shared with the expert dashboard; see the component. */
export default async function LearnerReferralsPage({
  params,
}: Readonly<{ params: Promise<{ learnerId: string }> }>) {
  const { learnerId } = await params;
  return (
    <ReferralsPage
      persona="LEARNER"
      creditsHref={`/dashboard/consultee/${learnerId}/payments?tab=credits`}
    />
  );
}
