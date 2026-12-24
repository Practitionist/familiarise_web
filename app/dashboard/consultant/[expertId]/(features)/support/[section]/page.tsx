import { HelpSectionPage } from "@/app/support/_components/HelpSectionPage";
export default async function HelpPage({
  params,
}: Readonly<{ params: Promise<{ expertId: string; section: string }> }>) {
  const { expertId, section } = await params;
  return (
    <HelpSectionPage
      section={section}
      basePath={`/dashboard/consultant/${expertId}`}
    />
  );
}
