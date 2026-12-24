import { redirect } from "next/navigation";

type PageProps = {
  params: Promise<{ learnerId: string }>;
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
};

/**
 * Server-side redirect to the learner home tab. Resolves during the RSC
 * render — one hop, no skeleton paint + hydration + client replace chain
 * (the old client stub flashed DashboardShellSkeleton on every
 * direct visit to /dashboard/consultee/<id>).
 */
export default async function LearnerPage({ params }: Readonly<PageProps>) {
  const { learnerId } = await params;
  redirect(`/dashboard/consultee/${learnerId}/home`);
}
