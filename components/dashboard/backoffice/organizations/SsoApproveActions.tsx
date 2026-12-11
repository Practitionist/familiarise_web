"use client";

import { useQueryClient } from "@tanstack/react-query";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import type {
  OrganizationListItem,
  PendingSsoProvider,
} from "@/lib/backoffice/people-list-schemas";

import { setSsoApproval } from "./sso-approval";

export const ORGANIZATIONS_QUERY_KEY = ["admin-organizations"] as const;

function ApproveProvider({
  org,
  provider,
  label,
}: Readonly<{
  org: OrganizationListItem;
  provider: PendingSsoProvider;
  label: string;
}>) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  return (
    <ConfirmDialog
      trigger={
        <Button variant="outline" size="sm" className="whitespace-nowrap">
          {label}
        </Button>
      }
      title={`Approve ${provider.providerId} for ${org.name}?`}
      description={`Users at ${provider.domains.join(", ")} will be able to sign in through ${provider.issuer}. The organisation's owners are emailed.`}
      confirmLabel="Approve"
      requireReason={{ label: "Reason" }}
      onConfirm={async ({ reason }) => {
        await setSsoApproval({
          orgId: org.id,
          providerId: provider.providerId,
          approve: true,
          reason: reason ?? "",
        });
        toast({ title: `${provider.providerId} approved` });
        void queryClient.invalidateQueries({
          queryKey: ORGANIZATIONS_QUERY_KEY,
        });
      }}
    />
  );
}

/** Approve, for each SSO provider of the organisation still waiting for it. */
export function SsoApproveActions({
  org,
}: Readonly<{ org: OrganizationListItem }>) {
  const pending = org.needsAction?.pendingSso ?? [];
  if (pending.length === 0) return null;
  return (
    <div className="flex flex-wrap justify-end gap-2">
      {pending.map((provider) => (
        <ApproveProvider
          key={provider.providerId}
          org={org}
          provider={provider}
          // One provider needs no name on its button; several do.
          label={
            pending.length === 1
              ? "Approve SSO"
              : `Approve ${provider.providerId}`
          }
        />
      ))}
    </div>
  );
}
