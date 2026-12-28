"use client";

/**
 * A member's own way out. The leave route refuses a sole owner, open payments
 * and sessions still to give; a refusal lists what is open, with a link to each.
 */
import { useRouter } from "next/navigation";
import { useState } from "react";
import { z } from "zod";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { Blocked } from "@/components/dashboard/form/parts";
import { Button } from "@/components/ui/button";
import { fetchWithIdentity } from "@/lib/auth/identity-header";
import {
  REMOVAL_OBLIGATION_KEYS,
  describeRemovalObligations,
  refusedSessions,
} from "@/lib/enterprise/removal-obligations";
import { useViewerZone } from "@/lib/time/use-viewer-zone";
import { formatForViewer } from "@/lib/time/viewer-zone";
import { humanizeEnum } from "@/lib/ui/tone";
import { cn } from "@/utils/tailwind";

const refusal = z
  .object({
    error: z.string().optional(),
    code: z.string().optional(),
    counts: z
      .partialRecord(z.enum(REMOVAL_OBLIGATION_KEYS), z.number())
      .optional(),
  })
  .catch({});

interface Blocker {
  title: string;
  detail: string;
  href: string;
  link: string;
  linkLabel?: string;
}

const RETRY =
  "You haven’t left yet. Refresh the page and try again, or write to support.";

export function LeaveOrganization({
  orgId,
  name,
  /** What the person loses, in the dialog. */
  effect = "You lose access today. You would need a new invitation to come back.",
  note = `You can leave ${name} at any time.`,
  disabled,
  className,
}: Readonly<{
  orgId: string;
  name: string;
  effect?: string;
  note?: string;
  /** Leaving can't work yet; `note` says why. */
  disabled?: boolean;
  className?: string;
}>) {
  const viewer = useViewerZone();
  const router = useRouter();
  const [asking, setAsking] = useState(false);
  const [blockers, setBlockers] = useState<Blocker[] | null>(null);
  const base = `/dashboard/organization/${orgId}`;

  const leave = async () => {
    const res = await fetchWithIdentity(
      `/api/organizations/${orgId}/members/leave`,
      { method: "POST" },
    );
    if (res.ok) {
      router.replace("/dashboard");
      router.refresh();
      return;
    }
    const body: unknown = await res.json().catch(() => null);
    const { error, counts } = refusal.parse(body);
    const open: Blocker[] = [
      ...refusedSessions(body).map((s) => ({
        title: s.title,
        detail: `${humanizeEnum(s.kind)} · ${
          s.startsAt
            ? formatForViewer(s.startsAt, viewer, "EEE d MMM yyyy, h:mm a")
            : "No time booked yet"
        }`,
        href: `${base}/appointments/${s.appointmentId}`,
        link: "Open",
        linkLabel: `Open ${s.title}`,
      })),
      ...describeRemovalObligations(counts ?? {}).map((item) => {
        const pays = item.key === "overageInflight";
        return {
          title: item.label,
          detail: pays
            ? "Pay it, or wait for the payment to finish."
            : "It needs to be finished before you leave.",
          href: pays ? "/dashboard/overage" : `${base}/appointments`,
          link: pays ? "Pay" : "Open",
          linkLabel: `${pays ? "Pay" : "Open"}: ${item.label}`,
        };
      }),
    ];
    // Nothing to link: the server's own sentence stays in the dialog.
    if (open.length === 0) throw new Error(error ?? RETRY);
    setAsking(false);
    setBlockers(open);
  };

  return (
    <div
      className={cn(
        "flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4",
        className,
      )}
    >
      <p className="text-sm text-muted-foreground">{note}</p>
      <Button
        variant="outline"
        className="min-h-10"
        disabled={disabled}
        onClick={() => setAsking(true)}
      >
        Leave {name}
      </Button>
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title={`Leave ${name}?`}
        description={effect}
        confirmLabel="Leave"
        cancelLabel="Stay"
        tone="destructive"
        onConfirm={leave}
      />
      {blockers && (
        <Blocked
          title="You can’t leave yet"
          description="Some things are still open here. Once they’re done you can leave."
          blockers={blockers}
          onClose={() => setBlockers(null)}
        />
      )}
    </div>
  );
}
