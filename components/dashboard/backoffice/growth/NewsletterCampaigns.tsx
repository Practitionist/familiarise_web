"use client";

import { useQuery } from "@tanstack/react-query";

import { When } from "@/components/dashboard/backoffice/money/money-parts";
import {
  ListPanel,
  ListRow,
} from "@/components/dashboard/backoffice/record-parts";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import { readListBody } from "@/lib/backoffice/money-list-schemas";
import { campaignListSchema } from "@/lib/backoffice/people-list-schemas";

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
        "Sent newsletters could not be loaded.",
      ),
    refetchInterval: (query) =>
      query.state.data?.campaigns.some((c) => c.status === "SENDING")
        ? SENDING_REFRESH_MS
        : false,
  });

  const list = campaigns.data?.campaigns ?? [];
  return (
    <div>
      <ListPanel
        title="Sent"
        loading={campaigns.isPending}
        failed={campaigns.isError && list.length === 0}
        onRetry={() => void campaigns.refetch()}
        errorTitle="Sent newsletters could not be loaded"
        isEmpty={list.length === 0}
        empty={
          <EmptyState
            title="No newsletter sent yet"
            description="Each one shows here with who got it."
          />
        }
      >
        {list.map((campaign) => (
          <ListRow
            roomy
            key={campaign.id}
            lead={<When at={campaign.createdAt} />}
            title={campaign.subject}
            detail={campaignCountsLine(campaign)}
            meta={
              <StatusBadge
                label={campaign.status === "SENDING" ? "Sending" : "Finished"}
                tone={campaign.status === "SENDING" ? "info" : "success"}
              />
            }
          />
        ))}
      </ListPanel>
      {campaigns.isError && list.length > 0 && (
        <div
          role="alert"
          className="mt-3 flex flex-wrap items-center gap-2 px-1 text-sm text-rose-700"
        >
          This list could not be loaded again, so it may be out of date.
          <Button
            variant="outline"
            className="min-h-10"
            onClick={() => void campaigns.refetch()}
          >
            Try again
          </Button>
        </div>
      )}
      {list.some((campaign) => campaign.unconfirmed > 0) && (
        <p className="mt-3 px-1 text-[13px] text-muted-foreground">
          “Not known” means it may have arrived, so we don’t send it again. Look
          it up in Resend before you write to that person.
        </p>
      )}
    </div>
  );
}
