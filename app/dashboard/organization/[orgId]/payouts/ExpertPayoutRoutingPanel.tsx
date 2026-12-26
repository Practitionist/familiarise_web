"use client";

/**
 * Payouts › Shares: whether each expert's share is paid to them or to the
 * organisation. Finance changes it here without reading the member list.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { z } from "zod";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import { PanelRowsSkeleton } from "@/components/dashboard/PanelRowsSkeleton";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { toast } from "@/hooks/use-toast";
import { getJson, orgApi } from "@/lib/dashboard/org-commerce/request";
import { getInitials } from "@/utils/formatting";
import { payoutsKey, sendPayoutChange } from "./payout-api";

const routing = z.object({
  data: z.array(
    z.object({
      orgMembershipId: z.string(),
      name: z.string().nullable(),
      payoutRecipient: z.enum(["SELF", "ORGANIZATION"]),
    }),
  ),
});
type Expert = z.output<typeof routing>["data"][number];

export function ExpertPayoutRoutingPanel({
  orgId,
  orgName,
  canManage,
}: Readonly<{ orgId: string; orgName: string; canManage: boolean }>) {
  const queryClient = useQueryClient();
  const [changing, setChanging] = useState<Expert | null>(null);
  const read = useQuery({
    queryKey: [...payoutsKey(orgId), "routing"],
    queryFn: () => getJson(orgApi(orgId, "expert-payout-routing"), routing),
  });

  if (read.isError && !read.data) {
    return (
      <ErrorState
        title="We couldn’t load where each expert is paid"
        description="Nothing has changed. Check your connection and try again."
        onRetry={() => void read.refetch()}
      />
    );
  }
  if (!read.data) return <PanelRowsSkeleton rows={2} />;

  const nameOf = (e: Expert | null) => e?.name ?? "this expert";
  const toOrg = changing?.payoutRecipient === "SELF";
  return (
    <>
      <Panel title="Where each expert’s share goes">
        {read.data.data.length === 0 ? (
          <EmptyState
            className="px-5"
            title="No experts yet"
            description="Once an expert joins, choose here who their share is paid to."
          />
        ) : (
          <PanelRows>
            {read.data.data.map((e) => (
              <PanelRow
                key={e.orgMembershipId}
                leading={
                  <Avatar className="h-8 w-8">
                    <AvatarFallback className="text-xs">
                      {getInitials(e.name ?? "Expert")}
                    </AvatarFallback>
                  </Avatar>
                }
                title={e.name ?? "An expert"}
                detail={
                  e.payoutRecipient === "SELF"
                    ? "To the expert’s own bank account"
                    : `To ${orgName}, which pays the expert`
                }
                actions={
                  canManage && (
                    <Button
                      variant="outline"
                      className="min-h-10"
                      aria-label={`Change where ${nameOf(e)}’s share goes`}
                      onClick={() => setChanging(e)}
                    >
                      Change
                    </Button>
                  )
                }
              />
            ))}
          </PanelRows>
        )}
      </Panel>
      <ConfirmDialog
        open={changing !== null}
        onOpenChange={(open) => !open && setChanging(null)}
        title={
          toOrg
            ? `Pay ${nameOf(changing)}’s share to ${orgName}?`
            : `Pay ${nameOf(changing)} directly?`
        }
        description={
          toOrg
            ? "From the next booking, their share comes to you and you pay them yourself. What they’ve already earned still goes to them."
            : "From the next booking, their share goes to their own bank account. What’s already recorded for you still comes to you."
        }
        confirmLabel="Change it"
        onConfirm={async () => {
          if (!changing) return;
          await sendPayoutChange(orgId, "expert-payout-routing", "PATCH", {
            orgMembershipId: changing.orgMembershipId,
            payoutRecipient: toOrg ? "ORGANIZATION" : "SELF",
          });
          toast({ title: "Changed for bookings from now on" });
          await queryClient.invalidateQueries({ queryKey: payoutsKey(orgId) });
        }}
      />
    </>
  );
}
