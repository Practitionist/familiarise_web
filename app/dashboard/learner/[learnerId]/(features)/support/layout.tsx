import { HelpSupportLayout } from "@/components/dashboard/shared/support/HelpSupportLayout";
import { requirePersonalDashboard } from "@/lib/dashboard/profile-access";
export default async function HelpLayout({
  children,
  params,
}: Readonly<{
  children: React.ReactNode;
  params: Promise<{ learnerId: string }>;
}>) {
  const { learnerId } = await params;
  await requirePersonalDashboard("learner", learnerId);
  return (
    <HelpSupportLayout basePath={`/dashboard/learner/${learnerId}`}>
      {children}
    </HelpSupportLayout>
  );
}
