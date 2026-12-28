import { HelpSupportLayout } from "@/components/dashboard/shared/support/HelpSupportLayout";
import { requirePersonalDashboard } from "@/lib/dashboard/profile-access";
export default async function HelpLayout({
  children,
  params,
}: Readonly<{
  children: React.ReactNode;
  params: Promise<{ expertId: string }>;
}>) {
  const { expertId } = await params;
  await requirePersonalDashboard("expert", expertId);
  return (
    <HelpSupportLayout basePath={`/dashboard/expert/${expertId}`}>
      {children}
    </HelpSupportLayout>
  );
}
