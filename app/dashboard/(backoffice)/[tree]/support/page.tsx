import { SupportInboxShell } from "@/components/dashboard/backoffice/support/SupportInboxShell";
import {
  articleLinksByTopic,
  helpCenterArticleLinks,
} from "@/app/support/_data/support-content";
import { requireBackofficePage } from "@/lib/auth-guard";

export default async function SupportInboxPage({
  params,
}: Readonly<{ params: Promise<{ tree: string }> }>) {
  // Page-level back-office gate: sidebar hiding is not access control.
  await requireBackofficePage("tickets.manage", (await params).tree);
  return (
    <SupportInboxShell
      articles={articleLinksByTopic()}
      helpArticles={helpCenterArticleLinks()}
    />
  );
}
