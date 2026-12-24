import type { ReactNode } from "react";
import { notFound } from "next/navigation";
import { getExpertDetail } from "@/lib/data/expert-detail";

// Runs above this segment's loading.tsx, so a missing item answers 404 before any
// Suspense fallback commits a 200.
export default async function ExpertLayout({
  children,
  params,
}: Readonly<{
  children: ReactNode;
  params: Promise<{ expertId: string }>;
}>) {
  const { expertId } = await params;
  const expert = await getExpertDetail(expertId);
  if (!expert?.user) notFound();

  return children;
}
