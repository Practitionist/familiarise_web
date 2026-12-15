import { notFound } from "next/navigation";

import { requireBackofficePage } from "@/lib/auth-guard";
import { readUser360 } from "@/lib/backoffice/user-360";
import { isId } from "@/schemas/common/id";
import { User360Client } from "./User360Client";

/** User 360, for both trees (actions are admin-only); an id that names no user is the tree's not-found. */
export default async function BackofficeUser360Page({
  params,
}: Readonly<{ params: Promise<{ tree: string; userId: string }> }>) {
  const { tree, userId } = await params;
  await requireBackofficePage("users.read", tree);
  if (!isId(userId)) notFound();
  const data = await readUser360(userId);
  if (!data) notFound();
  return <User360Client data={data} />;
}
