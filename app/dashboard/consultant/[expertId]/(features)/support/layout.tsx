import { HelpSupportLayout } from "@/components/dashboard/shared/support/HelpSupportLayout";
import { notFound } from "next/navigation";
import { requireOnboarded } from "@/lib/auth-guard";
export default async function HelpLayout({
  children,
  params,
}: Readonly<{
  children: React.ReactNode;
  params: Promise<{ expertId: string }>;
}>) {
  const { expertId } = await params;
  const { user } = await requireOnboarded();
  if (
    user.expertProfileId !== expertId &&
    user.role !== "ADMIN" &&
    user.role !== "STAFF"
  )
    notFound();
  return (
    <HelpSupportLayout basePath={`/dashboard/consultant/${expertId}`}>
      {children}
    </HelpSupportLayout>
  );
}
