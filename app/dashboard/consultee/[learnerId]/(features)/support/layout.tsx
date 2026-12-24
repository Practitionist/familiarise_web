import { HelpSupportLayout } from "@/components/dashboard/shared/support/HelpSupportLayout";
import { notFound } from "next/navigation";
import { requireOnboarded } from "@/lib/auth-guard";
export default async function HelpLayout({
  children,
  params,
}: Readonly<{
  children: React.ReactNode;
  params: Promise<{ learnerId: string }>;
}>) {
  const { learnerId } = await params;
  const { user } = await requireOnboarded();
  if (
    user.learnerProfileId !== learnerId &&
    user.role !== "ADMIN" &&
    user.role !== "STAFF"
  )
    notFound();
  return (
    <HelpSupportLayout basePath={`/dashboard/consultee/${learnerId}`}>
      {children}
    </HelpSupportLayout>
  );
}
