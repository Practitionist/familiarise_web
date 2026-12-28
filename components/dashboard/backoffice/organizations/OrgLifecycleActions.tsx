"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { callOpsDoor } from "@/components/dashboard/backoffice/money/ops-door";

type OrgAction = "VERIFY" | "REJECT" | "SUSPEND" | "REACTIVATE" | "DEACTIVATE";

/** What the verify route allows from each status (its `allowedFrom`). */
const ALLOWED: Record<string, OrgAction[]> = {
  PENDING_VERIFICATION: ["VERIFY", "REJECT", "DEACTIVATE"],
  ACTIVE: ["SUSPEND", "DEACTIVATE"],
  SUSPENDED: ["REACTIVATE", "DEACTIVATE"],
  DEACTIVATED: [],
};

const COPY: Record<
  OrgAction,
  { label: string; title: string; description: string; destructive?: boolean }
> = {
  VERIFY: {
    label: "Verify",
    title: "Verify this organisation?",
    description:
      "It becomes active: it can sign contracts, invite members and receive payouts.",
  },
  REJECT: {
    label: "Turn down",
    title: "Send the verification back?",
    description:
      "It stays pending; the owner sees your reason and can fix and resubmit.",
    destructive: true,
  },
  SUSPEND: {
    label: "Suspend",
    title: "Suspend this organisation?",
    description: "Members lose access until it is reactivated.",
    destructive: true,
  },
  REACTIVATE: {
    label: "Reactivate",
    title: "Reactivate this organisation?",
    description: "Members get their access back.",
  },
  DEACTIVATE: {
    label: "Close it",
    title: "Close this organisation for good?",
    description: "This can't be undone from here.",
    destructive: true,
  },
};

/**
 * #1527 Q10 — the org lifecycle doors (`/api/admin/organizations/[id]/verify`)
 * behind ConfirmDialog: every action asks why, Reject sends the reason to the
 * owner, and Deactivate — terminal — is typed-confirmed with the org's slug.
 */
export function OrgLifecycleActions({
  org,
  size = "sm",
}: Readonly<{
  org: { id: string; name: string; slug: string; status: string };
  size?: "sm" | "default";
}>) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const router = useRouter();
  const actions = ALLOWED[org.status] ?? [];

  const run = async (action: OrgAction, reason?: string) => {
    await callOpsDoor(`/api/admin/organizations/${org.id}/verify`, {
      action,
      reason,
    });
    toast({ title: `${org.name}: ${COPY[action].label.toLowerCase()} done` });
    for (const key of [
      ["admin-organizations"],
      ["admin-organization", org.id],
      ["backoffice-nav-counts"],
    ]) {
      void queryClient.invalidateQueries({ queryKey: key });
    }
    // The org detail page is server-rendered; re-read it.
    router.refresh();
  };

  return (
    <div className="flex flex-wrap gap-2">
      {actions.map((action) => {
        const copy = COPY[action];
        return (
          <ConfirmDialog
            key={action}
            trigger={
              <Button size={size} variant="outline" className="min-h-10">
                {copy.label}
              </Button>
            }
            title={copy.title}
            description={`${org.name}. ${copy.description}`}
            confirmLabel={copy.label}
            tone={copy.destructive ? "destructive" : "default"}
            requireReason={{
              label:
                action === "REJECT"
                  ? "What the owner needs to fix"
                  : "Reason (kept in the organisation's activity log)",
            }}
            requireTyped={action === "DEACTIVATE" ? org.slug : undefined}
            onConfirm={({ reason }) => run(action, reason)}
          />
        );
      })}
    </div>
  );
}
