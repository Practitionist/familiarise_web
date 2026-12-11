"use client";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { UrlTabs, type UrlTab } from "@/components/dashboard/UrlTabs";

import { NewsletterCompose } from "./NewsletterCompose";
import { NewsletterSubscribers } from "./NewsletterSubscribers";

/**
 * The newsletter: one tab writes and sends a message, the other lists who is
 * on the mailing list. The tab lives in the URL; only a viewer who may send
 * sees Compose.
 */
export function NewsletterManagement() {
  const canSend = useBackofficeCapability().can("newsletter.send");
  const tabs: UrlTab[] = [
    {
      value: "compose",
      label: "Compose",
      content: <NewsletterCompose />,
      show: canSend,
    },
    {
      value: "subscribers",
      label: "Subscribers",
      content: <NewsletterSubscribers />,
    },
  ];
  return (
    <div className="space-y-6">
      <PageHeader title="Newsletter" />
      <UrlTabs tabs={tabs} />
    </div>
  );
}
