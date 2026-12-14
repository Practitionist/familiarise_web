"use client";

import { useState } from "react";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { Button } from "@/components/ui/button";

type OwnerChange = "claim" | "release";

const COPY: Record<OwnerChange, { title: string; confirm: string }> = {
  claim: { title: "Take this dispute", confirm: "Assign to me" },
  release: { title: "Remove the owner", confirm: "Unassign" },
};

/**
 * Who answers the gateway for this dispute, shown in the page header. An
 * admin takes it or releases it; either change asks for a reason.
 */
export function DisputeOwner({
  ownerName,
  hasOwner,
  ownedByViewer,
  canChange,
  onAssign,
}: Readonly<{
  ownerName: string | null;
  hasOwner: boolean;
  ownedByViewer: boolean;
  canChange: boolean;
  /** Assigns the viewer (`claim`) or nobody (`release`); throws with the message to show. */
  onAssign: (change: OwnerChange, reason: string) => Promise<void>;
}>) {
  const [change, setChange] = useState<OwnerChange | null>(null);
  return (
    <span className="flex flex-wrap items-center gap-2">
      <span>Owner: {ownerName ?? "Unassigned"}</span>
      {canChange && !ownedByViewer && (
        <Button size="sm" variant="outline" onClick={() => setChange("claim")}>
          Assign to me
        </Button>
      )}
      {canChange && hasOwner && (
        <Button size="sm" variant="ghost" onClick={() => setChange("release")}>
          Unassign
        </Button>
      )}
      {change && (
        <ConfirmDialog
          open
          onOpenChange={(open) => !open && setChange(null)}
          title={COPY[change].title}
          confirmLabel={COPY[change].confirm}
          requireReason={{}}
          onConfirm={({ reason }) => onAssign(change, reason ?? "")}
        />
      )}
    </span>
  );
}
