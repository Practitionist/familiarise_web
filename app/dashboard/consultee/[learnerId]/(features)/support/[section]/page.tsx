import { HelpSectionPage } from "@/app/support/_components/HelpSectionPage";
export default async function HelpPage({
  params,
}: Readonly<{ params: Promise<{ learnerId: string; section: string }> }>) {
  const { learnerId, section } = await params;
  return (
    <HelpSectionPage
      section={section}
      basePath={`/dashboard/consultee/${learnerId}`}
    />
  );
}
