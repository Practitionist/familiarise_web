import { redirect } from "next/navigation";

type PageProps = {
  params: Promise<{ expertId: string }>;
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
};

/**
 * Server-side redirect to the expert home tab. Resolves during the RSC
 * render — one hop, no skeleton paint + hydration + client replace chain
 * (the old client stub flashed skeletons on every direct visit to
 * /dashboard/consultant/<id>).
 */
export default async function ExpertDashboard({ params }: Readonly<PageProps>) {
  const { expertId } = await params;
  redirect(`/dashboard/consultant/${expertId}/home`);
}
