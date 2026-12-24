"use client";

import { useQuery } from "@tanstack/react-query";

import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { readListBody } from "@/lib/backoffice/money-list-schemas";
import { campaignListSchema } from "@/lib/backoffice/people-list-schemas";
import { OperatorTime } from "@/lib/time/operator-time";

import { campaignCountsLine, NEWSLETTER_API } from "./newsletter-requests";

export const CAMPAIGNS_QUERY_KEY = ["admin-newsletter-campaigns"];

/** While a campaign is sending, its counts are re-read once a minute. */
const SENDING_REFRESH_MS = 60_000;

/** The latest campaigns: each one's status and its recipients queued, sent, skipped by reason, failed and unconfirmed. */
export function NewsletterCampaigns() {
  const campaigns = useQuery({
    queryKey: CAMPAIGNS_QUERY_KEY,
    queryFn: async () =>
      readListBody(
        await fetch(`${NEWSLETTER_API}/broadcast`),
        campaignListSchema,
        "The campaigns did not load.",
      ),
    refetchInterval: (query) =>
      query.state.data?.campaigns.some((c) => c.status === "SENDING")
        ? SENDING_REFRESH_MS
        : false,
  });

  const list = campaigns.data?.campaigns ?? [];
  return (
    <section className="space-y-3" aria-labelledby="newsletter-campaigns">
      <h2 id="newsletter-campaigns" className="text-base font-semibold">
        Campaigns
      </h2>
      {campaigns.isError && (
        <p className="text-sm text-destructive">{campaigns.error.message}</p>
      )}
      {campaigns.isSuccess && list.length === 0 && (
        <p className="text-sm text-muted-foreground">No campaign yet.</p>
      )}
      {list.length > 0 && (
        <ul className="divide-y rounded-md border">
          {list.map((campaign) => (
            <li key={campaign.id} className="space-y-1 p-3 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{campaign.subject}</span>
                <StatusBadge
                  label={campaign.status === "SENDING" ? "Sending" : "Finished"}
                  tone={campaign.status === "SENDING" ? "info" : "success"}
                  size="sm"
                />
                <span className="text-muted-foreground">
                  <OperatorTime value={campaign.createdAt} />
                </span>
              </div>
              <p className="text-muted-foreground">
                {campaignCountsLine(campaign)}
              </p>
            </li>
          ))}
        </ul>
      )}
      {list.some((campaign) => campaign.unconfirmed > 0) && (
        <p className="text-sm text-muted-foreground">
          An unconfirmed message may have been delivered, so it is not sent
          again. Check its delivery in Resend before mailing that person.
        </p>
      )}
    </section>
  );
}
