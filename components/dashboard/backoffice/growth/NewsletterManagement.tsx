"use client";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { UrlTabs, type UrlTab } from "@/components/dashboard/UrlTabs";

import { NewsletterCompose } from "./NewsletterCompose";
import { NewsletterSubscribers } from "./NewsletterSubscribers";

/**
 * The newsletter tab of Announcements: one view writes and sends a message, the
 * other lists who is on the mailing list. The view lives in the URL; only a
 * viewer who may send sees Compose.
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
      {/* Its own URL key: the page around it already uses `tab`. */}
      <UrlTabs tabs={tabs} paramName="show" />
    </div>
  );
}
