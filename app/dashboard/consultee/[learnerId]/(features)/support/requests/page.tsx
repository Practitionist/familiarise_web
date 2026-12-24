import { redirect } from "next/navigation";

/** #1527 — requests are listed on Support; only each request has a page here. */
export default async function SupportRequestsIndex({
  params,
}: Readonly<{ params: Promise<{ learnerId: string }> }>) {
  const { learnerId } = await params;
  redirect(`/dashboard/consultee/${learnerId}/support`);
}
