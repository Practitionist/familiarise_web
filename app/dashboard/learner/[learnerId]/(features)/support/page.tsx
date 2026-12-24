import { PersonalSupportRequests } from "@/app/support/_components/PersonalSupportRequests";
export default async function SupportPage({
  params,
}: Readonly<{ params: Promise<{ learnerId: string }> }>) {
  const { learnerId } = await params;
  return <PersonalSupportRequests tree="learner" profileId={learnerId} />;
}
