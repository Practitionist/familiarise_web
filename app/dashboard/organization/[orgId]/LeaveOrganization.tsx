import { Button } from "@/components/ui/button";
import type { LeavePage } from "@/schemas/organizations";

const LEAVE_ERROR_COPY: Record<string, string> = {
  SOLE_OWNER:
    "You are the sole owner of this organization. Transfer ownership before leaving.",
  MEMBER_HAS_OBLIGATIONS:
    "You still have upcoming sessions or money in progress under this organization. Settle or cancel those before leaving.",
  EXPERT_HOSTS_SESSIONS:
    "You still host sessions on this organization's offerings. Cancel those bookings, or let the sessions finish, before leaving.",
  NOT_A_MEMBER: "You are no longer an active member of this organization.",
  ACCESS_DENIED: "Unable to verify organization access for leaving.",
  LEAVE_FAILED:
    "We could not complete your request to leave this organization. Please try again.",
};

/** What leaving ends, for the member each page is for. */
const LEAVE_EFFECT: Record<LeavePage, { note: string; confirm: string }> = {
  "my-program": {
    note: "Exiting releases any active program seats under this organization.",
    confirm:
      "Your membership ends immediately and active program seats are released.",
  },
  compensation: {
    note: "Finish or cancel the sessions you host here first.",
    confirm:
      "Your membership ends immediately and the offerings you deliver for this organization go off sale.",
  },
};

/** The member's own exit. `page` is where a refused request comes back to, with its reason. */
export function LeaveOrganization({
  org,
  page,
  leaveError,
}: Readonly<{
  org: { id: string; name: string; slug: string };
  page: LeavePage;
  leaveError: string | string[] | undefined;
}>) {
  const refusal =
    typeof leaveError === "string" ? LEAVE_ERROR_COPY[leaveError] : undefined;
  return (
    <div className="pt-2 border-t text-xs text-muted-foreground space-y-2">
      {refusal && (
        <p
          role="alert"
          className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          {refusal}
        </p>
      )}
      <div className="flex items-center justify-between gap-4 flex-wrap">
        <span>
          Need to leave {org.name}? {LEAVE_EFFECT[page].note}
        </span>
        <details className="relative">
          <summary className="list-none cursor-pointer inline-flex items-center justify-center rounded-md text-xs font-medium h-8 px-3 border border-destructive/30 text-destructive hover:bg-destructive/10">
            Leave organization
          </summary>
          <div className="mt-2 rounded-lg border border-destructive/30 bg-card p-3 space-y-2 text-foreground max-w-sm">
            <p className="text-xs font-medium">
              Leave {org.name} ({org.slug})?
            </p>
            <p className="text-xs text-muted-foreground">
              {LEAVE_EFFECT[page].confirm} Completed sessions and receipts
              remain on your account.
            </p>
            <form
              action={`/api/organizations/${org.id}/members/leave?from=${page}`}
              method="post"
            >
              <Button
                type="submit"
                size="sm"
                variant="destructive"
                className="h-7 text-xs"
              >
                Confirm leave organization
              </Button>
            </form>
          </div>
        </details>
      </div>
    </div>
  );
}
