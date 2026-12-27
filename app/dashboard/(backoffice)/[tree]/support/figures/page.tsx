import { requireBackofficePage } from "@/lib/auth-guard";
import SupportFiguresClient from "./SupportFiguresClient";

/** How support is doing: whether people get an answer in time, in both trees. */
export default async function Page({
  params,
}: Readonly<{ params: Promise<{ tree: string }> }>) {
  await requireBackofficePage("analytics.read", (await params).tree);
  return <SupportFiguresClient />;
}
