import { PersonalSupportRequests } from "@/app/support/_components/PersonalSupportRequests";
export default async function SupportPage({
  params,
}: Readonly<{ params: Promise<{ expertId: string }> }>) {
  const { expertId } = await params;
  return <PersonalSupportRequests tree="expert" profileId={expertId} />;
}
